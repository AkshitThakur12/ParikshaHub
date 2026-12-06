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
  getRedis,
  logInfo,
  putObject,
  query,
  recordAuditLog,
  requireRoles,
  sha256,
  withTransaction,
  writeOutboxEvent,
} from '@parikshahub/shared';
import { z } from 'zod';
import { buildMeritEntriesFromScores } from './merit';

const SERVICE = 'exam-ops-svc';
const app = createServiceApp(SERVICE);

// --- ADMIT CARDS (Scenario 4, 5, 6) ---

app.post(
  '/admit-cards/bulk',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (_req, res) => {
    const queued = await withTransaction(async (client) => {
      const now = await ClockService.now();
      const missingRes = await client.query<{
        allocation_id: string;
        candidate_id: string;
      }>(
        `SELECT sa.id AS allocation_id, sa.candidate_id
         FROM seat_allocations sa
         WHERE sa.status = 'ACTIVE'
           AND NOT EXISTS (
             SELECT 1 FROM admit_cards ac
             WHERE ac.allocation_id = sa.id
               AND ac.status IN ('QUEUED', 'GENERATING', 'READY')
           )
         ORDER BY sa.candidate_id ASC`
      );

      const createdIds: string[] = [];
      for (const row of missingRes.rows) {
        const maxVer = await client.query<{ max_ver: number }>(
          `SELECT COALESCE(MAX(card_version), 0)::int AS max_ver FROM admit_cards WHERE candidate_id = $1`,
          [row.candidate_id]
        );
        const nextVer = maxVer.rows[0].max_ver + 1;
        const cardId = `AC-${row.candidate_id}-v${nextVer}`;
        const minioKey = `admit-cards/${row.candidate_id}/v${nextVer}.pdf`;

        await client.query(
          `INSERT INTO admit_cards
             (id, candidate_id, allocation_id, card_version, status, priority, minio_key, qr_token, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'QUEUED', FALSE, $5, $6, $7, $7)
           ON CONFLICT (candidate_id, card_version) DO NOTHING`,
          [
            cardId,
            row.candidate_id,
            row.allocation_id,
            nextVer,
            minioKey,
            `PENDING-${cardId}`,
            now.toISOString(),
          ]
        );

        await writeOutboxEvent(client, {
          eventType: 'AdmitCardBulkRequested',
          targetQueue: QUEUE_NAMES.ADMIT_CARD_BULK,
          payload: {
            admitCardId: cardId,
            candidateId: row.candidate_id,
            allocationId: row.allocation_id,
            cardVersion: nextVer,
          },
        });
        createdIds.push(cardId);
      }

      await recordAuditLog(client, {
        action: 'ADMIT_CARD_BULK_QUEUED',
        entityType: 'admit_card_batch',
        entityId: `BULK-${now.getTime()}`,
        details: { count: createdIds.length },
      });

      return createdIds;
    });

    res.json({ queuedCount: queued.length, admitCardIds: queued });
  })
);

app.post(
  '/admit-cards/candidate/:id',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'HELPDESK'),
  asyncHandler(async (req, res) => {
    const candidateId = req.params.id;
    const priority = req.body?.priority !== false;

    const card = await withTransaction(async (client) => {
      const allocRes = await client.query<{ id: string }>(
        `SELECT id FROM seat_allocations WHERE candidate_id = $1 AND status = 'ACTIVE'`,
        [candidateId]
      );
      if ((allocRes.rowCount ?? 0) === 0) {
        throw new AppError(400, 'NO_ACTIVE_ALLOCATION', 'Candidate has no active seat allocation');
      }
      const allocationId = allocRes.rows[0].id;
      const now = await ClockService.now();

      await client.query(
        `UPDATE admit_cards
         SET status = 'SUPERSEDED', updated_at = $2
         WHERE candidate_id = $1 AND status IN ('QUEUED', 'GENERATING', 'READY')`,
        [candidateId, now.toISOString()]
      );

      const maxVer = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(card_version), 0)::int AS max_ver FROM admit_cards WHERE candidate_id = $1`,
        [candidateId]
      );
      const nextVer = maxVer.rows[0].max_ver + 1;
      const cardId = `AC-${candidateId}-v${nextVer}`;
      const minioKey = `admit-cards/${candidateId}/v${nextVer}.pdf`;

      const ins = await client.query(
        `INSERT INTO admit_cards
           (id, candidate_id, allocation_id, card_version, status, priority, minio_key, qr_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, $7, $8, $8)
         RETURNING *`,
        [
          cardId,
          candidateId,
          allocationId,
          nextVer,
          priority,
          minioKey,
          `PENDING-${cardId}`,
          now.toISOString(),
        ]
      );

      await writeOutboxEvent(client, {
        eventType: priority ? 'AdmitCardPriorityRequested' : 'AdmitCardBulkRequested',
        targetQueue: priority ? QUEUE_NAMES.ADMIT_CARD_PRIORITY : QUEUE_NAMES.ADMIT_CARD_BULK,
        payload: {
          admitCardId: cardId,
          candidateId,
          allocationId,
          cardVersion: nextVer,
        },
      });

      return ins.rows[0];
    });

    res.status(201).json({ admitCard: card });
  })
);

app.get(
  '/admit-cards/status',
  authMiddleware,
  asyncHandler(async (_req, res) => {
    const counts = await query<{ status: string; cnt: string }>(
      `SELECT status, COUNT(*)::text AS cnt FROM admit_cards GROUP BY status`
    );
    const byStatus: Record<string, number> = {};
    for (const r of counts.rows) {
      byStatus[r.status] = Number(r.cnt);
    }
    res.json({ byStatus });
  })
);

// --- SCAN HUB INGESTION, CHUNKING & ATTENDANCE (Scenario 7, 8, 15, 16 | Invariant 4) ---

app.post(
  '/scans/attendance',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'SCAN_HUB_OPERATOR'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      records: z.array(
        z.object({
          candidateId: z.string(),
          shiftId: z.string(),
          status: z.enum(['PRESENT', 'ABSENT']),
        })
      ),
    });
    const { records } = schema.parse(req.body);

    const conflicts = await withTransaction(async (client) => {
      const now = await ClockService.now();
      const conflictSheets: string[] = [];

      for (const rec of records) {
        await client.query(
          `INSERT INTO attendance_records (candidate_id, shift_id, status, recorded_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (candidate_id, shift_id) DO UPDATE
           SET status = EXCLUDED.status, recorded_at = EXCLUDED.recorded_at`,
          [rec.candidateId, rec.shiftId, rec.status, now.toISOString()]
        );

        // Scenario 15: Late/out-of-order ABSENT attendance flags any existing sheet as ABSENT_CONFLICT
        if (rec.status === 'ABSENT') {
          const updatedSheet = await client.query<{ id: string }>(
            `UPDATE omr_sheets
             SET status = 'ABSENT_CONFLICT',
                 conflict_reason = 'Late attendance record marked candidate ABSENT',
                 updated_at = $3
             WHERE candidate_id = $1 AND shift_id = $2
               AND status != 'ABSENT_CONFLICT'
             RETURNING id`,
            [rec.candidateId, rec.shiftId, now.toISOString()]
          );
          if ((updatedSheet.rowCount ?? 0) > 0) {
            conflictSheets.push(updatedSheet.rows[0].id);
            await recordAuditLog(client, {
              action: 'ABSENT_ATTENDANCE_CONFLICT_FLAGGED',
              entityType: 'omr_sheet',
              entityId: updatedSheet.rows[0].id,
              details: { candidateId: rec.candidateId, shiftId: rec.shiftId },
            });
          }
        }
      }

      return conflictSheets;
    });

    res.json({ recorded: records.length, flaggedConflicts: conflicts });
  })
);

// Chunked resumable upload (Scenario 7)
app.post(
  '/scans/upload-chunk',
  authMiddleware,
  requireRoles('SCAN_HUB_OPERATOR', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      uploadId: z.string(),
      chunkIndex: z.number().int().min(0),
      totalChunks: z.number().int().min(1),
      dataBase64: z.string(),
    });
    const body = schema.parse(req.body);
    const redis = getRedis();
    const key = `scan:upload:${body.uploadId}:chunks`;
    await redis.hset(key, String(body.chunkIndex), body.dataBase64);
    await redis.expire(key, 3600);
    const received = await redis.hkeys(key);
    res.json({
      uploadId: body.uploadId,
      receivedChunks: received.map(Number).sort((a, b) => a - b),
      complete: received.length >= body.totalChunks,
    });
  })
);

app.post(
  '/scans/upload-commit',
  authMiddleware,
  requireRoles('SCAN_HUB_OPERATOR', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      uploadId: z.string(),
      batchId: z.string(),
      totalChunks: z.number().int().min(1),
    });
    const body = schema.parse(req.body);
    const redis = getRedis();
    const key = `scan:upload:${body.uploadId}:chunks`;
    const chunkMap = await redis.hgetall(key);

    const missing: number[] = [];
    const parts: Buffer[] = [];
    for (let i = 0; i < body.totalChunks; i++) {
      const c = chunkMap[String(i)];
      if (!c) {
        missing.push(i);
      } else {
        parts.push(Buffer.from(c, 'base64'));
      }
    }
    if (missing.length > 0) {
      throw new AppError(409, 'INCOMPLETE_UPLOAD', 'Missing chunks; resume upload', {
        missingChunks: missing,
      });
    }

    const assembled = Buffer.concat(parts);
    const parsed = JSON.parse(assembled.toString('utf8')) as {
      sheets: Array<{
        candidateId: string;
        shiftId: string;
        imageBase64: string;
        responses?: Record<string, string | null>;
        confidence?: number;
        corrupt?: boolean;
      }>;
    };

    const batchId = body.batchId;
    await withTransaction(async (client) => {
      for (const sheet of parsed.sheets) {
        await writeOutboxEvent(client, {
          eventType: 'ScanSheetSubmitted',
          targetQueue: QUEUE_NAMES.SCAN_INGEST,
          payload: { batchId, ...sheet },
        });
      }
    });
    await redis.del(key);

    res.json({ status: 'COMMITTED', batchId, sheetCount: parsed.sheets.length });
  })
);

app.post(
  '/scans/batch',
  authMiddleware,
  requireRoles('SCAN_HUB_OPERATOR', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      batchId: z.string(),
      sheets: z.array(
        z.object({
          candidateId: z.string(),
          shiftId: z.string(),
          imageBase64: z.string(),
          responses: z.record(z.string().nullable()).optional(),
          confidence: z.number().min(0).max(1).optional(),
          corrupt: z.boolean().optional(),
        })
      ),
    });
    const { batchId, sheets } = schema.parse(req.body);

    await withTransaction(async (client) => {
      for (const sheet of sheets) {
        await writeOutboxEvent(client, {
          eventType: 'ScanSheetSubmitted',
          targetQueue: QUEUE_NAMES.SCAN_INGEST,
          payload: { batchId, ...sheet },
        });
      }
      await recordAuditLog(client, {
        action: 'SCAN_BATCH_SUBMITTED',
        entityType: 'scan_batch',
        entityId: batchId,
        details: { count: sheets.length },
      });
    });

    res.status(202).json({ batchId, queuedSheets: sheets.length });
  })
);

app.get(
  '/scans/human-review',
  authMiddleware,
  requireRoles('HUMAN_REVIEWER', 'SCAN_HUB_OPERATOR', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT hrq.*, os.image_hash, os.confidence, os.responses AS raw_responses
       FROM human_review_queue hrq
       JOIN omr_sheets os ON os.id = hrq.sheet_id
       ORDER BY hrq.created_at ASC`
    );
    res.json({ items: rows.rows });
  })
);

app.post(
  '/scans/human-review/:id/resolve',
  authMiddleware,
  requireRoles('HUMAN_REVIEWER', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      responses: z.record(z.string().nullable()),
    });
    const { responses } = schema.parse(req.body);
    const reviewId = String(req.params.id);

    const updated = await withTransaction(async (client) => {
      const hrRes = await client.query<{
        id: string;
        sheet_id: string;
        status: string;
      }>(`SELECT id, sheet_id, status FROM human_review_queue WHERE id = $1 FOR UPDATE`, [
        reviewId,
      ]);
      if ((hrRes.rowCount ?? 0) === 0) {
        throw new AppError(404, 'REVIEW_NOT_FOUND', 'Human review item not found');
      }
      const item = hrRes.rows[0];
      const now = await ClockService.now();

      await client.query(
        `UPDATE human_review_queue
         SET status = 'RESOLVED', resolved_responses = $2::jsonb, resolved_by = $3, resolved_at = $4
         WHERE id = $1`,
        [reviewId, JSON.stringify(responses), req.user!.userId, now.toISOString()]
      );

      const sheetRes = await client.query(
        `UPDATE omr_sheets
         SET responses = $2::jsonb, confidence = 1.0, status = 'UPLOADED', updated_at = $3
         WHERE id = $1 AND status != 'ABSENT_CONFLICT'
         RETURNING *`,
        [item.sheet_id, JSON.stringify(responses), now.toISOString()]
      );

      await recordAuditLog(client, {
        action: 'HUMAN_REVIEW_RESOLVED',
        entityType: 'human_review_queue',
        entityId: reviewId,
        details: { sheetId: item.sheet_id },
      });

      return sheetRes.rows[0];
    });

    res.json({ resolvedSheet: updated });
  })
);

app.get(
  '/scans/quarantine',
  authMiddleware,
  requireRoles('SCAN_HUB_OPERATOR', 'CONTROLLER_OF_EXAMS', 'BOARD_CHAIRMAN'),
  asyncHandler(async (_req, res) => {
    const rows = await query(`SELECT * FROM quarantined_sheets ORDER BY created_at DESC LIMIT 100`);
    res.json({ quarantined: rows.rows });
  })
);

app.get(
  '/scans/sheets/summary',
  authMiddleware,
  asyncHandler(async (_req, res) => {
    const rows = await query<{ status: string; cnt: string }>(
      `SELECT status, COUNT(*)::text AS cnt FROM omr_sheets GROUP BY status`
    );
    const summary: Record<string, number> = {};
    for (const r of rows.rows) summary[r.status] = Number(r.cnt);
    res.json({ summary });
  })
);

// --- SCORING, NORMALIZATION, PUBLICATION, REVISIONS & MERIT REBUILD ---

app.post(
  '/scoring/run',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      answerKeyVersion: z.number().int().min(1).default(1),
      normalisationVersion: z.number().int().min(1).default(1),
      chunkSize: z.number().int().min(1).max(500).default(20),
    });
    const body = schema.parse(req.body ?? {});
    const scoringRunId = `SCORE-${crypto.randomUUID().slice(0, 8)}`;

    const run = await withTransaction(async (client) => {
      const now = await ClockService.now();
      // Exclude ABSENT_CONFLICT & QUARANTINED & HUMAN_REVIEW unresolved?
      // Scenario 8: normal machine-readable sheets score immediately; HUMAN_REVIEW unresolved still block publication!
      const sheetsRes = await client.query<{ id: string }>(
        `SELECT id FROM omr_sheets
         WHERE status IN ('UPLOADED', 'SCORED')
         ORDER BY id ASC`
      );
      const sheetIds = sheetsRes.rows.map((r) => r.id);

      const ins = await client.query(
        `INSERT INTO scoring_runs
           (id, answer_key_version, normalisation_version, status, total_sheets, processed_sheets, created_at)
         VALUES ($1, $2, $3, 'QUEUED', $4, 0, $5)
         RETURNING *`,
        [
          scoringRunId,
          body.answerKeyVersion,
          body.normalisationVersion,
          sheetIds.length,
          now.toISOString(),
        ]
      );

      // Enqueue chunked scoring jobs so worker crashes mid-run resume cleanly (Scenario 11)
      const chunks: string[][] = [];
      for (let i = 0; i < sheetIds.length; i += body.chunkSize) {
        chunks.push(sheetIds.slice(i, i + body.chunkSize));
      }

      for (let idx = 0; idx < chunks.length; idx++) {
        await writeOutboxEvent(client, {
          eventType: 'ScoringChunkRequested',
          targetQueue: QUEUE_NAMES.SCORING_JOBS,
          payload: {
            scoringRunId,
            answerKeyVersion: body.answerKeyVersion,
            normalisationVersion: body.normalisationVersion,
            chunkIndex: idx,
            totalChunks: chunks.length,
            sheetIds: chunks[idx],
          },
        });
      }

      // If 0 sheets, emit finalize job directly
      if (chunks.length === 0) {
        await writeOutboxEvent(client, {
          eventType: 'ScoringFinalizeRequested',
          targetQueue: QUEUE_NAMES.SCORING_JOBS,
          payload: {
            scoringRunId,
            answerKeyVersion: body.answerKeyVersion,
            normalisationVersion: body.normalisationVersion,
          },
        });
      }

      await recordAuditLog(client, {
        action: 'SCORING_RUN_STARTED',
        entityType: 'scoring_run',
        entityId: scoringRunId,
        details: {
          answerKeyVersion: body.answerKeyVersion,
          normalisationVersion: body.normalisationVersion,
          totalSheets: sheetIds.length,
          chunkCount: chunks.length,
        },
      });

      return ins.rows[0];
    });

    res.status(202).json({ scoringRun: run });
  })
);

app.get(
  '/scoring/runs/:runId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const runRes = await query(`SELECT * FROM scoring_runs WHERE id = $1`, [req.params.runId]);
    if ((runRes.rowCount ?? 0) === 0) {
      throw new AppError(404, 'RUN_NOT_FOUND', 'Scoring run not found');
    }
    const stats = await query(`SELECT * FROM shift_stats WHERE scoring_run_id = $1`, [
      req.params.runId,
    ]);
    res.json({ scoringRun: runRes.rows[0], shiftStats: stats.rows });
  })
);

async function publishMeritRevisionInternal(params: {
  scoringRunId: string;
  reason: string;
  actorId: string;
  enforceTimeGate: boolean;
}) {
  const redis = getRedis();

  return withTransaction(async (client) => {
    const now = await ClockService.now();

    // Invariant 6: Check publication gate
    const pendingReview = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM human_review_queue WHERE status = 'PENDING'`
    );
    if (Number(pendingReview.rows[0].cnt) > 0) {
      throw new AppError(
        409,
        'PUBLICATION_BLOCKED_UNRESOLVED_REVIEWS',
        `Cannot publish results: ${pendingReview.rows[0].cnt} sheets still pending human review`
      );
    }

    const unscoredActive = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM omr_sheets os
       WHERE os.status = 'UPLOADED'
         AND NOT EXISTS (
           SELECT 1 FROM candidate_scores cs
           WHERE cs.candidate_id = os.candidate_id
             AND cs.shift_id = os.shift_id
             AND cs.scoring_run_id = $1
         )`,
      [params.scoringRunId]
    );
    if (Number(unscoredActive.rows[0].cnt) > 0) {
      throw new AppError(
        409,
        'PUBLICATION_BLOCKED_UNSCORED_SHEETS',
        `Cannot publish results: ${unscoredActive.rows[0].cnt} active sheets not yet scored in run ${params.scoringRunId}`
      );
    }

    if (params.enforceTimeGate) {
      const pubSetting = await client.query<{ value: { iso: string } }>(
        `SELECT value FROM system_settings WHERE key = 'announced_publication_time'`
      );
      const announcedIso = pubSetting.rows[0]?.value?.iso || '2026-12-25T10:00:00.000Z';
      if (now.getTime() < Date.parse(announcedIso)) {
        throw new AppError(
          409,
          'PUBLICATION_BLOCKED_BEFORE_TIME',
          `Publication time ${announcedIso} not yet reached (virtual clock: ${now.toISOString()})`
        );
      }
    }

    const runRes = await client.query<{
      id: string;
      answer_key_version: number;
      normalisation_version: number;
      status: string;
    }>(`SELECT * FROM scoring_runs WHERE id = $1`, [params.scoringRunId]);
    if ((runRes.rowCount ?? 0) === 0 || runRes.rows[0].status !== 'COMPLETED') {
      throw new AppError(409, 'SCORING_RUN_NOT_COMPLETED', 'Scoring run is not completed yet');
    }
    const run = runRes.rows[0];

    const maxRevRes = await client.query<{ max_rev: number }>(
      `SELECT COALESCE(MAX(revision), 0)::int AS max_rev FROM merit_revisions`
    );
    const prevRevision = maxRevRes.rows[0].max_rev;
    const nextRevision = prevRevision + 1;

    const { rows: built, meritHash } = await buildMeritEntriesFromScores(
      client,
      params.scoringRunId
    );

    // Compute diff against previous revision if any (Scenario 10 & 14)
    const prevMap = new Map<
      string,
      { rank: number; raw_score: string; normalised_score: string; selected_department: string | null }
    >();
    const prevBreakdownMap = new Map<
      string,
      Array<{ questionNo: number; outcome: string; marks: string }>
    >();
    let prevScoringRunId: string | null = null;
    if (prevRevision > 0) {
      const prevRevMeta = await client.query<{ scoring_run_id: string }>(
        `SELECT scoring_run_id FROM merit_revisions WHERE revision = $1`,
        [prevRevision]
      );
      prevScoringRunId = prevRevMeta.rows[0]?.scoring_run_id ?? null;

      const prevRows = await client.query<{
        candidate_id: string;
        rank: number;
        raw_score: string;
        normalised_score: string;
        selected_department: string | null;
      }>(
        `SELECT candidate_id, rank, raw_score::text, normalised_score::text, selected_department
         FROM merit_list WHERE revision = $1`,
        [prevRevision]
      );
      for (const r of prevRows.rows) {
        prevMap.set(r.candidate_id, {
          rank: r.rank,
          raw_score: Number(r.raw_score).toFixed(2),
          normalised_score: Number(r.normalised_score).toFixed(2),
          selected_department: r.selected_department,
        });
      }
      if (prevScoringRunId) {
        const prevScores = await client.query<{
          candidate_id: string;
          breakdown: Array<{ questionNo: number; outcome: string; marks: string }>;
        }>(
          `SELECT candidate_id, breakdown FROM candidate_scores WHERE scoring_run_id = $1`,
          [prevScoringRunId]
        );
        for (const s of prevScores.rows) {
          prevBreakdownMap.set(s.candidate_id, s.breakdown || []);
        }
      }
    }

    const changedEntries: Array<{
      candidateId: string;
      oldRank: number | null;
      newRank: number;
      oldRawScore: string | null;
      newRawScore: string;
      oldNormalisedScore: string | null;
      newNormalisedScore: string;
      oldDepartment: string | null;
      newDepartment: string | null;
    }> = [];

    for (const entry of built) {
      const prev = prevMap.get(entry.candidateId);
      if (
        prev &&
        (prev.rank !== entry.rank ||
          prev.raw_score !== entry.rawScore ||
          prev.normalised_score !== entry.normalisedScore ||
          prev.selected_department !== entry.selectedDepartment)
      ) {
        changedEntries.push({
          candidateId: entry.candidateId,
          oldRank: prev.rank,
          newRank: entry.rank,
          oldRawScore: prev.raw_score,
          newRawScore: entry.rawScore,
          oldNormalisedScore: prev.normalised_score,
          newNormalisedScore: entry.normalisedScore,
          oldDepartment: prev.selected_department,
          newDepartment: entry.selectedDepartment,
        });
      }
    }

    const diffSummary = {
      previousRevision: prevRevision || null,
      totalCandidates: built.length,
      changedCount: changedEntries.length,
      changesSample: changedEntries.slice(0, 25),
    };

    await client.query(
      `INSERT INTO merit_revisions
         (revision, scoring_run_id, answer_key_version, normalisation_version, reason, created_by, merit_hash, diff_summary, is_published, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, TRUE, $9)`,
      [
        nextRevision,
        params.scoringRunId,
        run.answer_key_version,
        run.normalisation_version,
        params.reason,
        params.actorId,
        meritHash,
        JSON.stringify(diffSummary),
        now.toISOString(),
      ]
    );

    const changeByCandidate = new Map(changedEntries.map((c) => [c.candidateId, c]));

    for (const entry of built) {
      await client.query(
        `INSERT INTO merit_list
           (revision, rank, candidate_id, shift_id, raw_score, normalised_score, wrong_count, date_of_birth, selected_department, tie_breaker_meta)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
        [
          nextRevision,
          entry.rank,
          entry.candidateId,
          entry.shiftId,
          entry.rawScore,
          entry.normalisedScore,
          entry.wrongCount,
          entry.dateOfBirth,
          entry.selectedDepartment,
          JSON.stringify({ tieBrokenAtLevel: entry.tieBrokenAtLevel }),
        ]
      );

      // Update isolated Read Model (Scenario 12)
      const scoreDetail = await client.query<{
        sheet_image_hash: string;
        answer_key_version: number;
        normalisation_version: number;
        correct_count: number;
        wrong_count: number;
        blank_count: number;
        dropped_count: number;
        breakdown: Array<{ questionNo: number; outcome: string; marks: string }>;
      }>(
        `SELECT sheet_image_hash, answer_key_version, normalisation_version,
                correct_count, wrong_count, blank_count, dropped_count, breakdown
         FROM candidate_scores
         WHERE candidate_id = $1 AND scoring_run_id = $2`,
        [entry.candidateId, params.scoringRunId]
      );

      const currentBreakdown = scoreDetail.rows[0]?.breakdown || [];
      const oldBreakdown = prevBreakdownMap.get(entry.candidateId) || [];
      const oldQMap = new Map(oldBreakdown.map((q) => [q.questionNo, q]));
      const questionChanges = currentBreakdown
        .map((q) => {
          const prevQ = oldQMap.get(q.questionNo);
          if (!prevQ) return null;
          if (prevQ.outcome !== q.outcome || prevQ.marks !== q.marks) {
            return {
              questionNo: q.questionNo,
              oldOutcome: prevQ.outcome,
              newOutcome: q.outcome,
              oldMarks: prevQ.marks,
              newMarks: q.marks,
            };
          }
          return null;
        })
        .filter(Boolean);

      const baseDiff = changeByCandidate.get(entry.candidateId);
      const readPayload = {
        candidateId: entry.candidateId,
        revision: nextRevision,
        reason: params.reason,
        publishedAt: now.toISOString(),
        rank: entry.rank,
        shiftId: entry.shiftId,
        rawScore: entry.rawScore,
        normalisedScore: entry.normalisedScore,
        selectedDepartment: entry.selectedDepartment,
        tieBrokenAtLevel: entry.tieBrokenAtLevel,
        traceability: scoreDetail.rows[0] ?? null,
        revisionDiff:
          baseDiff || questionChanges.length > 0
            ? {
                ...(baseDiff ?? {
                  candidateId: entry.candidateId,
                  oldRank: entry.rank,
                  newRank: entry.rank,
                  oldRawScore: entry.rawScore,
                  newRawScore: entry.rawScore,
                  oldNormalisedScore: entry.normalisedScore,
                  newNormalisedScore: entry.normalisedScore,
                  oldDepartment: entry.selectedDepartment,
                  newDepartment: entry.selectedDepartment,
                }),
                reason: params.reason,
                questionChanges,
              }
            : null,
      };

      await client.query(
        `INSERT INTO result_read_model (candidate_id, latest_revision, is_published, payload, updated_at)
         VALUES ($1, $2, TRUE, $3::jsonb, $4)
         ON CONFLICT (candidate_id) DO UPDATE
         SET latest_revision = EXCLUDED.latest_revision,
             is_published = TRUE,
             payload = EXCLUDED.payload,
             updated_at = EXCLUDED.updated_at`,
        [entry.candidateId, nextRevision, JSON.stringify(readPayload), now.toISOString()]
      );

      try {
        await redis.set(`read:result:${entry.candidateId}`, JSON.stringify(readPayload));
      } catch {
        // non-fatal
      }

      // Scenario 17: Emit ResultPublished v2 (and v1 compatible payload)
      await writeOutboxEvent(client, {
        eventType: 'ResultPublished',
        schemaVersion: 2,
        targetQueue: QUEUE_NAMES.NOTIFY_JOBS,
        payload: {
          revision: nextRevision,
          candidateId: entry.candidateId,
          shiftId: entry.shiftId,
          rawScore: entry.rawScore,
          normalisedScore: entry.normalisedScore,
          rank: entry.rank,
          selectedDepartment: entry.selectedDepartment,
          eventType: `RESULT_PUBLISHED_R${nextRevision}`,
          message: `ParikshaHub Result (Rev ${nextRevision}): Normalised Score ${entry.normalisedScore}, Rank ${entry.rank}.`,
          tieBreakerMetadata: {
            wrongAnswers: entry.wrongCount,
            dateOfBirth: entry.dateOfBirth,
            tieBrokenAtLevel: entry.tieBrokenAtLevel,
          },
        },
      });
    }

    // Queue signed webhooks to all 40 departments (Scenario 14)
    const depts = await client.query<{ id: string }>(
      `SELECT id FROM departments ORDER BY id ASC`
    );
    for (const d of depts.rows) {
      const deptSelected = built.filter((b) => b.selectedDepartment === d.id);
      await writeOutboxEvent(client, {
        eventType: 'DepartmentMeritUpdated',
        schemaVersion: 1,
        targetQueue: QUEUE_NAMES.DEPT_WEBHOOK_JOBS,
        payload: {
          departmentId: d.id,
          revision: nextRevision,
          reason: params.reason,
          meritHash,
          selectedCandidates: deptSelected,
          diffSummary: changedEntries.filter(
            (c) => c.oldDepartment === d.id || c.newDepartment === d.id
          ),
        },
      });
    }

    await recordAuditLog(client, {
      action: prevRevision === 0 ? 'RESULTS_PUBLISHED' : 'MERIT_REVISION_PUBLISHED',
      entityType: 'merit_revision',
      entityId: String(nextRevision),
      details: {
        scoringRunId: params.scoringRunId,
        reason: params.reason,
        meritHash,
        changedCount: changedEntries.length,
      },
    });

    return {
      revision: nextRevision,
      meritHash,
      totalRanked: built.length,
      diffSummary,
    };
  });
}

app.post(
  '/scoring/publish',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      scoringRunId: z.string(),
      reason: z.string().default('Initial official result publication'),
      enforceTimeGate: z.boolean().default(true),
    });
    const body = schema.parse(req.body);
    const out = await publishMeritRevisionInternal({
      scoringRunId: body.scoringRunId,
      reason: body.reason,
      actorId: req.user!.userId,
      enforceTimeGate: body.enforceTimeGate,
    });
    res.json(out);
  })
);

app.post(
  '/scoring/revisions',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      scoringRunId: z.string(),
      reason: z.string().min(5),
    });
    const body = schema.parse(req.body);
    const out = await publishMeritRevisionInternal({
      scoringRunId: body.scoringRunId,
      reason: body.reason,
      actorId: req.user!.userId,
      enforceTimeGate: false,
    });
    res.json(out);
  })
);

// Scenario 18: Deterministic Merit List Wipe & Rebuild Verification
app.post(
  '/scoring/merit/rebuild',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      revision: z.number().int().min(1).optional(),
    });
    const body = schema.parse(req.body ?? {});

    const out = await withTransaction(async (client) => {
      const revRes = body.revision
        ? await client.query<{
            revision: number;
            scoring_run_id: string;
            merit_hash: string;
          }>(`SELECT revision, scoring_run_id, merit_hash FROM merit_revisions WHERE revision = $1`, [
            body.revision,
          ])
        : await client.query<{
            revision: number;
            scoring_run_id: string;
            merit_hash: string;
          }>(
            `SELECT revision, scoring_run_id, merit_hash
             FROM merit_revisions ORDER BY revision DESC LIMIT 1`
          );

      if ((revRes.rowCount ?? 0) === 0) {
        throw new AppError(404, 'REVISION_NOT_FOUND', 'No merit revision exists to rebuild');
      }

      const rev = revRes.rows[0];
      // Wipe merit_list rows for this revision
      const deleted = await client.query(`DELETE FROM merit_list WHERE revision = $1`, [
        rev.revision,
      ]);

      // Reconstruct deterministically from immutable candidate_scores + users.date_of_birth
      const { rows: rebuilt, meritHash: rebuiltHash } = await buildMeritEntriesFromScores(
        client,
        rev.scoring_run_id
      );

      for (const entry of rebuilt) {
        await client.query(
          `INSERT INTO merit_list
             (revision, rank, candidate_id, shift_id, raw_score, normalised_score, wrong_count, date_of_birth, selected_department, tie_breaker_meta)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
          [
            rev.revision,
            entry.rank,
            entry.candidateId,
            entry.shiftId,
            entry.rawScore,
            entry.normalisedScore,
            entry.wrongCount,
            entry.dateOfBirth,
            entry.selectedDepartment,
            JSON.stringify({ tieBrokenAtLevel: entry.tieBrokenAtLevel }),
          ]
        );
      }

      const hashMatched = rebuiltHash === rev.merit_hash;

      await recordAuditLog(client, {
        action: 'MERIT_LIST_REBUILT',
        entityType: 'merit_revision',
        entityId: String(rev.revision),
        details: {
          wipedRows: deleted.rowCount,
          rebuiltRows: rebuilt.length,
          expectedHash: rev.merit_hash,
          rebuiltHash,
          hashMatched,
        },
      });

      return {
        revision: rev.revision,
        wipedRows: deleted.rowCount ?? 0,
        rebuiltRows: rebuilt.length,
        expectedHash: rev.merit_hash,
        rebuiltHash,
        hashMatched,
      };
    });

    res.json(out);
  })
);

app.get(
  '/scoring/revisions',
  authMiddleware,
  asyncHandler(async (_req, res) => {
    const revs = await query(`SELECT * FROM merit_revisions ORDER BY revision DESC`);
    res.json({ revisions: revs.rows });
  })
);

app.get(
  '/scoring/candidate/:id/breakdown',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.id);
    enforceCandidateOwnership(req, candidateId);

    const scores = await query(
      `SELECT cs.*, sr.created_at AS run_created_at
       FROM candidate_scores cs
       JOIN scoring_runs sr ON sr.id = cs.scoring_run_id
       WHERE cs.candidate_id = $1
       ORDER BY cs.scored_at DESC`,
      [candidateId]
    );
    const readModel = await query(
      `SELECT * FROM result_read_model WHERE candidate_id = $1`,
      [candidateId]
    );
    res.json({
      scores: scores.rows,
      publishedResult: readModel.rows[0]?.payload ?? null,
    });
  })
);

attachErrorHandler(app, SERVICE);

app.listen(config.ports.examOpsSvc, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.examOpsSvc}`);
});

