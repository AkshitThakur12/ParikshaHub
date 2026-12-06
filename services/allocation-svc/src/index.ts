import crypto from 'node:crypto';
import {
  AppError,
  ClockService,
  QUEUE_NAMES,
  asyncHandler,
  attachErrorHandler,
  authMiddleware,
  config,
  createServiceApp,
  enforceCandidateOwnership,
  logInfo,
  query,
  recordAuditLog,
  requireRoles,
  withTransaction,
  writeOutboxEvent,
} from '@parikshahub/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';

const SERVICE = 'allocation-svc';
const app = createServiceApp(SERVICE);

interface CandidateRow {
  id: string;
  applied_at: string;
  needs_ground_floor: boolean;
  needs_scribe: boolean;
  district_pref_1: number;
  district_pref_2: number;
  district_pref_3: number;
}

interface CapacitySlot {
  centre_id: string;
  shift_id: string;
  district_id: number;
  total_capacity: number;
  ground_floor_capacity: number;
  scribe_capacity: number;
  allocated_count: number;
  allocated_ground_floor: number;
  allocated_scribe: number;
}

function findMatchingSlot(
  cand: CandidateRow,
  slots: CapacitySlot[]
): CapacitySlot | null {
  const prefDistricts = [
    cand.district_pref_1,
    cand.district_pref_2,
    cand.district_pref_3,
  ];

  const canFit = (s: CapacitySlot) => {
    if (s.allocated_count >= s.total_capacity) return false;
    if (cand.needs_ground_floor && s.allocated_ground_floor >= s.ground_floor_capacity) {
      return false;
    }
    if (cand.needs_scribe && s.allocated_scribe >= s.scribe_capacity) {
      return false;
    }
    return true;
  };

  // Search District Pref 1 -> Pref 2 -> Pref 3
  for (const dId of prefDistricts) {
    for (const s of slots) {
      if (s.district_id === dId && canFit(s)) {
        return s;
      }
    }
  }

  // Fallback pool across all active centres (already sorted deterministically)
  for (const s of slots) {
    if (canFit(s)) {
      return s;
    }
  }

  return null;
}

async function allocateCandidateList(
  client: PoolClient,
  candidates: CandidateRow[],
  runId: string,
  priorityAdmitCard: boolean,
  reason: string
) {
  // Lock active capacity slots in deterministic order to guarantee capacity invariant & prevent deadlocks
  const capRes = await client.query<CapacitySlot>(
    `SELECT csc.centre_id, csc.shift_id, c.district_id,
            csc.total_capacity, csc.ground_floor_capacity, csc.scribe_capacity,
            csc.allocated_count, csc.allocated_ground_floor, csc.allocated_scribe
     FROM centre_shift_capacities csc
     JOIN centres c ON c.id = csc.centre_id
     WHERE c.is_active = TRUE
     ORDER BY csc.shift_id ASC, c.district_id ASC, csc.centre_id ASC
     FOR UPDATE OF csc`
  );
  const slots = capRes.rows;

  // Accessibility candidates (ground floor / scribe) first, each bucket sorted by (applied_at ASC, id ASC)
  const accessibilityFirst = candidates.filter(
    (c) => c.needs_ground_floor || c.needs_scribe
  );
  const general = candidates.filter((c) => !c.needs_ground_floor && !c.needs_scribe);

  const cmpCand = (a: CandidateRow, b: CandidateRow) => {
    const tA = new Date(a.applied_at).getTime();
    const tB = new Date(b.applied_at).getTime();
    if (tA !== tB) return tA - tB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  accessibilityFirst.sort(cmpCand);
  general.sort(cmpCand);

  const ordered = [...accessibilityFirst, ...general];
  const now = await ClockService.now();
  const allocated: Array<{
    candidateId: string;
    allocationId: string;
    centreId: string;
    shiftId: string;
    seatNumber: number;
  }> = [];
  const unallocated: string[] = [];

  for (const cand of ordered) {
    const slot = findMatchingSlot(cand, slots);
    if (!slot) {
      unallocated.push(cand.id);
      continue;
    }

    slot.allocated_count += 1;
    if (cand.needs_ground_floor) slot.allocated_ground_floor += 1;
    if (cand.needs_scribe) slot.allocated_scribe += 1;

    await client.query(
      `UPDATE centre_shift_capacities
       SET allocated_count = allocated_count + 1,
           allocated_ground_floor = allocated_ground_floor + $3,
           allocated_scribe = allocated_scribe + $4
       WHERE centre_id = $1 AND shift_id = $2`,
      [
        slot.centre_id,
        slot.shift_id,
        cand.needs_ground_floor ? 1 : 0,
        cand.needs_scribe ? 1 : 0,
      ]
    );

    const allocationId = `ALLOC-${cand.id}-${runId.slice(-6)}`;
    const seatNumber = slot.allocated_count;

    await client.query(
      `INSERT INTO seat_allocations
         (id, candidate_id, centre_id, shift_id, seat_number, is_ground_floor, is_scribe, status, allocation_run_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, $9)`,
      [
        allocationId,
        cand.id,
        slot.centre_id,
        slot.shift_id,
        seatNumber,
        cand.needs_ground_floor,
        cand.needs_scribe,
        runId,
        now.toISOString(),
      ]
    );

    if (priorityAdmitCard) {
      const maxVer = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(card_version), 0)::int AS max_ver FROM admit_cards WHERE candidate_id = $1`,
        [cand.id]
      );
      const nextVer = maxVer.rows[0].max_ver + 1;
      const cardId = `AC-${cand.id}-v${nextVer}`;
      const minioKey = `admit-cards/${cand.id}/v${nextVer}.pdf`;

      await client.query(
        `INSERT INTO admit_cards
           (id, candidate_id, allocation_id, card_version, status, priority, minio_key, qr_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'QUEUED', TRUE, $5, $6, $7, $7)`,
        [cardId, cand.id, allocationId, nextVer, minioKey, `PENDING-${cardId}`, now.toISOString()]
      );

      await writeOutboxEvent(client, {
        eventType: 'AdmitCardPriorityRequested',
        targetQueue: QUEUE_NAMES.ADMIT_CARD_PRIORITY,
        payload: {
          admitCardId: cardId,
          candidateId: cand.id,
          allocationId,
          cardVersion: nextVer,
          reason,
        },
      });
    }

    allocated.push({
      candidateId: cand.id,
      allocationId,
      centreId: slot.centre_id,
      shiftId: slot.shift_id,
      seatNumber,
    });
  }

  return { allocated, unallocated };
}

// Scenario 2: Deterministic Seat Allocation Run
app.post(
  '/allocations/run',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      candidateIds: z.array(z.string()).optional(),
    });
    const body = schema.parse(req.body ?? {});
    const runId = `RUN-${crypto.randomUUID().slice(0, 8)}`;

    const result = await withTransaction(async (client) => {
      const filterClause =
        body.candidateIds && body.candidateIds.length > 0
          ? `AND u.id = ANY($1::text[])`
          : '';
      const params = body.candidateIds && body.candidateIds.length > 0 ? [body.candidateIds] : [];

      const candRes = await client.query<CandidateRow>(
        `SELECT u.id, a.applied_at, u.needs_ground_floor, u.needs_scribe,
                u.district_pref_1, u.district_pref_2, u.district_pref_3
         FROM users u
         JOIN applications a ON a.candidate_id = u.id
         WHERE u.role = 'CANDIDATE'
           AND a.payment_status IN ('CAPTURED', 'WAIVED')
           AND NOT EXISTS (
             SELECT 1 FROM seat_allocations sa
             WHERE sa.candidate_id = u.id AND sa.status = 'ACTIVE'
           )
           ${filterClause}
         ORDER BY a.applied_at ASC, u.id ASC`,
        params
      );

      const summary = await allocateCandidateList(
        client,
        candRes.rows,
        runId,
        false,
        'INITIAL_ALLOCATION'
      );

      await recordAuditLog(client, {
        action: 'SEAT_ALLOCATION_RUN',
        entityType: 'allocation_run',
        entityId: runId,
        details: {
          eligibleCount: candRes.rows.length,
          allocatedCount: summary.allocated.length,
          unallocatedCount: summary.unallocated.length,
        },
      });

      return { runId, ...summary };
    });

    res.json(result);
  })
);

// Scenario 3: Centre Cancellation & Re-allocation strictly for affected candidates
app.post(
  '/allocations/centre-cancel',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      centreId: z.string(),
      reason: z.string().default('Centre cancelled due to operational emergency'),
    });
    const { centreId, reason } = schema.parse(req.body);
    const runId = `CANCEL-${crypto.randomUUID().slice(0, 8)}`;

    const result = await withTransaction(async (client) => {
      const centreRes = await client.query<{ id: string; is_active: boolean }>(
        `SELECT id, is_active FROM centres WHERE id = $1 FOR UPDATE`,
        [centreId]
      );
      if ((centreRes.rowCount ?? 0) === 0) {
        throw new AppError(404, 'CENTRE_NOT_FOUND', `Centre ${centreId} not found`);
      }

      const now = await ClockService.now();

      await client.query(`UPDATE centres SET is_active = FALSE WHERE id = $1`, [centreId]);

      // Fetch ONLY active seat allocations at this cancelled centre
      const affectedRes = await client.query<{
        id: string;
        candidate_id: string;
        shift_id: string;
        is_ground_floor: boolean;
        is_scribe: boolean;
      }>(
        `SELECT id, candidate_id, shift_id, is_ground_floor, is_scribe
         FROM seat_allocations
         WHERE centre_id = $1 AND status = 'ACTIVE'
         ORDER BY candidate_id ASC
         FOR UPDATE`,
        [centreId]
      );

      const affectedIds = affectedRes.rows.map((r) => r.candidate_id);

      if (affectedIds.length > 0) {
        // Cancel only affected seat allocations
        await client.query(
          `UPDATE seat_allocations
           SET status = 'CANCELLED', cancelled_at = $2
           WHERE centre_id = $1 AND status = 'ACTIVE'`,
          [centreId, now.toISOString()]
        );

        // Zero out counters on cancelled centre
        await client.query(
          `UPDATE centre_shift_capacities
           SET allocated_count = 0, allocated_ground_floor = 0, allocated_scribe = 0
           WHERE centre_id = $1`,
          [centreId]
        );

        // Revoke old admit cards for displaced candidates ONLY
        await client.query(
          `UPDATE admit_cards
           SET status = 'REVOKED', updated_at = $2
           WHERE candidate_id = ANY($1::text[]) AND status IN ('QUEUED', 'GENERATING', 'READY')`,
          [affectedIds, now.toISOString()]
        );
      }

      // Load candidate profiles for displaced candidates
      const candRes =
        affectedIds.length > 0
          ? await client.query<CandidateRow>(
              `SELECT u.id, a.applied_at, u.needs_ground_floor, u.needs_scribe,
                      u.district_pref_1, u.district_pref_2, u.district_pref_3
               FROM users u
               JOIN applications a ON a.candidate_id = u.id
               WHERE u.id = ANY($1::text[])
               ORDER BY a.applied_at ASC, u.id ASC`,
              [affectedIds]
            )
          : { rows: [] as CandidateRow[] };

      const realloc = await allocateCandidateList(
        client,
        candRes.rows,
        runId,
        true,
        `CENTRE_CANCELLED:${centreId}`
      );

      // Emit exactly 1 notification per displaced candidate
      for (const item of realloc.allocated) {
        await writeOutboxEvent(client, {
          eventType: 'CentreReallocated',
          targetQueue: QUEUE_NAMES.NOTIFY_JOBS,
          payload: {
            candidateId: item.candidateId,
            eventType: `CENTRE_REALLOCATED:${centreId}`,
            message: `Your exam centre ${centreId} was cancelled. New centre: ${item.centreId}, shift: ${item.shiftId}, seat: ${item.seatNumber}.`,
            centreId: item.centreId,
            shiftId: item.shiftId,
          },
        });
      }

      await recordAuditLog(client, {
        action: 'CENTRE_CANCELLED_REALLOCATED',
        entityType: 'centre',
        entityId: centreId,
        details: {
          reason,
          displacedCount: affectedIds.length,
          reallocatedCount: realloc.allocated.length,
          unallocatedCount: realloc.unallocated.length,
        },
      });

      return {
        centreId,
        runId,
        displacedCount: affectedIds.length,
        reallocated: realloc.allocated,
        unallocated: realloc.unallocated,
      };
    });

    res.json(result);
  })
);

app.get(
  '/allocations/centres',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit || 50), 450);
    const activeOnly = req.query.activeOnly === 'true';
    const rows = await query(
      `SELECT c.*,
              COALESCE(SUM(csc.allocated_count), 0)::int AS total_allocated
       FROM centres c
       LEFT JOIN centre_shift_capacities csc ON csc.centre_id = c.id
       ${activeOnly ? 'WHERE c.is_active = TRUE' : ''}
       GROUP BY c.id
       ORDER BY c.id ASC
       LIMIT $1`,
      [limit]
    );
    res.json({ centres: rows.rows });
  })
);

app.get(
  '/allocations/candidate/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.id);
    enforceCandidateOwnership(req, candidateId);
    const rows = await query(
      `SELECT sa.*, c.name AS centre_name, c.district_name, c.is_active AS centre_active,
              s.shift_code, s.exam_date, s.start_time, s.end_time
       FROM seat_allocations sa
       JOIN centres c ON c.id = sa.centre_id
       JOIN shifts s ON s.id = sa.shift_id
       WHERE sa.candidate_id = $1
       ORDER BY sa.created_at DESC`,
      [candidateId]
    );
    res.json({ allocations: rows.rows });
  })
);

attachErrorHandler(app, SERVICE);

app.listen(config.ports.allocationSvc, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.allocationSvc}`);
});

