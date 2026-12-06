import crypto from 'node:crypto';
import {
  AppError,
  ClockService,
  QUEUE_NAMES,
  asyncHandler,
  attachErrorHandler,
  authMiddleware,
  config,
  correlatedFetch,
  createServiceApp,
  enforceCandidateOwnership,
  getQueue,
  logInfo,
  putObject,
  query,
  recordAuditLog,
  requireRoles,
  sha256,
  signAuthToken,
  withTransaction,
  writeOutboxEvent,
  type Role,
} from '@parikshahub/shared';
import { z } from 'zod';

const SERVICE = 'core-api';
const app = createServiceApp(SERVICE);

const TERMINAL_PAYMENT_STATES = new Set(['CAPTURED', 'REFUNDED', 'WAIVED']);

// --- AUTH & DEMO LOGINS ---

app.get(
  '/auth/demo-users',
  asyncHandler(async (_req, res) => {
    const result = await query<{
      id: string;
      email: string;
      name: string;
      role: Role;
      department_id: string | null;
    }>(
      `SELECT id, email, name, role, department_id
       FROM users
       WHERE role != 'CANDIDATE' OR id IN ('CAND-0001', 'CAND-0002', 'CAND-0007', 'CAND-0010', 'CAND-0015')
       ORDER BY role, id`
    );
    res.json({ users: result.rows });
  })
);

app.post(
  '/auth/login',
  asyncHandler(async (req, res) => {
    const schema = z.object({
      email: z.string().email(),
      password: z.string().optional(),
      demo: z.boolean().optional(),
    });
    const parsed = schema.parse(req.body);
    const result = await query<{
      id: string;
      email: string;
      name: string;
      role: Role;
      password_hash: string;
      department_id: string | null;
    }>(
      `SELECT id, email, name, role, password_hash, department_id
       FROM users WHERE email = $1`,
      [parsed.email]
    );

    const user = result.rows[0];
    if (!user) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    if (!parsed.demo) {
      if (!parsed.password || sha256(parsed.password) !== user.password_hash) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
    }

    const token = signAuthToken({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      departmentId: user.department_id,
    });

    res.json({
      token,
      user: {
        userId: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        departmentId: user.department_id,
      },
    });
  })
);

app.get(
  '/auth/me',
  authMiddleware,
  asyncHandler(async (req, res) => {
    res.json({ user: req.user });
  })
);

// --- CANDIDATES & APPLICATIONS (Invariant 10 Privacy) ---

app.get(
  '/candidates/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.id);
    enforceCandidateOwnership(req, candidateId);

    const userRes = await query(
      `SELECT u.id, u.email, u.name, u.phone, u.date_of_birth, u.category,
              u.needs_ground_floor, u.needs_scribe, u.district_pref_1, u.district_pref_2,
              u.district_pref_3, u.photo_key, u.photo_version,
              a.id AS application_id, a.applied_at, a.fee_waived, a.payment_status, a.status AS application_status
       FROM users u
       LEFT JOIN applications a ON a.candidate_id = u.id
       WHERE u.id = $1 AND u.role = 'CANDIDATE'`,
      [candidateId]
    );
    if ((userRes.rowCount ?? 0) === 0) {
      throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
    }
    const payments = await query(
      `SELECT id, idempotency_key, kind, amount_paise, status, gateway_ref, created_at, updated_at
       FROM payment_transactions WHERE candidate_id = $1 ORDER BY created_at DESC`,
      [candidateId]
    );
    const allocation = await query(
      `SELECT sa.*, c.name AS centre_name, c.district_name, s.shift_code, s.exam_date, s.start_time, s.end_time
       FROM seat_allocations sa
       JOIN centres c ON c.id = sa.centre_id
       JOIN shifts s ON s.id = sa.shift_id
       WHERE sa.candidate_id = $1 AND sa.status = 'ACTIVE'`,
      [candidateId]
    );
    const admitCards = await query(
      `SELECT id, card_version, status, priority, minio_key, qr_token, created_at, updated_at
       FROM admit_cards WHERE candidate_id = $1 ORDER BY card_version DESC`,
      [candidateId]
    );

    res.json({
      candidate: userRes.rows[0],
      payments: payments.rows,
      activeAllocation: allocation.rows[0] ?? null,
      admitCards: admitCards.rows,
    });
  })
);

app.post(
  '/applications',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      candidateId: z.string().optional(),
      name: z.string().min(2).optional(),
      dateOfBirth: z.string().optional(),
      needsGroundFloor: z.boolean().optional(),
      needsScribe: z.boolean().optional(),
      districtPref1: z.number().int().min(1).max(30).optional(),
      districtPref2: z.number().int().min(1).max(30).optional(),
      districtPref3: z.number().int().min(1).max(30).optional(),
      feeWaived: z.boolean().optional(),
    });
    const body = schema.parse(req.body);
    const candidateId = body.candidateId || req.user!.userId;
    enforceCandidateOwnership(req, candidateId, ['BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'HELPDESK']);

    const out = await withTransaction(async (client) => {
      const now = await ClockService.now();
      await client.query(
        `UPDATE users
         SET name = COALESCE($2, name),
             date_of_birth = COALESCE($3::date, date_of_birth),
             needs_ground_floor = COALESCE($4, needs_ground_floor),
             needs_scribe = COALESCE($5, needs_scribe),
             district_pref_1 = COALESCE($6, district_pref_1),
             district_pref_2 = COALESCE($7, district_pref_2),
             district_pref_3 = COALESCE($8, district_pref_3)
         WHERE id = $1`,
        [
          candidateId,
          body.name ?? null,
          body.dateOfBirth ?? null,
          body.needsGroundFloor ?? null,
          body.needsScribe ?? null,
          body.districtPref1 ?? null,
          body.districtPref2 ?? null,
          body.districtPref3 ?? null,
        ]
      );

      const waived = body.feeWaived ?? false;
      const appRes = await client.query(
        `INSERT INTO applications (id, candidate_id, applied_at, fee_waived, payment_status, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', $3)
         ON CONFLICT (candidate_id) DO UPDATE
         SET fee_waived = COALESCE($4, applications.fee_waived),
             payment_status = CASE
               WHEN applications.payment_status IN ('CAPTURED', 'WAIVED') THEN applications.payment_status
               WHEN $4 = TRUE THEN 'WAIVED'
               ELSE applications.payment_status
             END,
             updated_at = $3
         RETURNING *`,
        [
          `APP-${candidateId}`,
          candidateId,
          now.toISOString(),
          waived,
          waived ? 'WAIVED' : 'PENDING',
        ]
      );

      if (waived) {
        await client.query(
          `INSERT INTO payment_transactions
             (id, idempotency_key, candidate_id, kind, amount_paise, status, gateway_ref, created_at, updated_at)
           VALUES ($1, $2, $3, 'EXAM_FEE', 0, 'WAIVED', 'WAIVER_RULE', $4, $4)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [`PAY-WAIVE-${candidateId}`, `EXAM_FEE:${candidateId}`, candidateId, now.toISOString()]
        );
      }

      await recordAuditLog(client, {
        action: 'APPLICATION_UPSERTED',
        entityType: 'application',
        entityId: `APP-${candidateId}`,
        details: { candidateId, feeWaived: waived },
      });

      return appRes.rows[0];
    });

    res.json({ application: out });
  })
);

// Scenario 5: Photo update triggers priority admit card generation & supersedes old card
app.post(
  '/candidates/:id/photo',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.id);
    enforceCandidateOwnership(req, candidateId, ['BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'HELPDESK']);

    const schema = z.object({
      photoBase64: z.string().min(4),
    });
    const { photoBase64 } = schema.parse(req.body);
    const buf = Buffer.from(photoBase64, 'base64');

    const result = await withTransaction(async (client) => {
      const userRes = await client.query<{ photo_version: number }>(
        `SELECT photo_version FROM users WHERE id = $1 FOR UPDATE`,
        [candidateId]
      );
      if ((userRes.rowCount ?? 0) === 0) {
        throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found');
      }
      const nextPhotoVersion = userRes.rows[0].photo_version + 1;
      const photoKey = `photos/${candidateId}/v${nextPhotoVersion}.png`;

      try {
        await putObject(photoKey, buf, 'image/png');
      } catch (err) {
        logInfo(SERVICE, 'MinIO upload skipped or failed gracefully', { err: String(err) });
      }

      await client.query(
        `UPDATE users SET photo_key = $2, photo_version = $3 WHERE id = $1`,
        [candidateId, photoKey, nextPhotoVersion]
      );

      // Check active seat allocation
      const allocRes = await client.query<{ id: string }>(
        `SELECT id FROM seat_allocations WHERE candidate_id = $1 AND status = 'ACTIVE'`,
        [candidateId]
      );

      let newCard = null;
      if ((allocRes.rowCount ?? 0) > 0) {
        const allocationId = allocRes.rows[0].id;
        // Supersede existing non-revoked cards
        await client.query(
          `UPDATE admit_cards
           SET status = 'SUPERSEDED', updated_at = NOW()
           WHERE candidate_id = $1 AND status IN ('QUEUED', 'GENERATING', 'READY')`,
          [candidateId]
        );

        const maxVerRes = await client.query<{ max_ver: number }>(
          `SELECT COALESCE(MAX(card_version), 0)::int AS max_ver FROM admit_cards WHERE candidate_id = $1`,
          [candidateId]
        );
        const nextCardVersion = maxVerRes.rows[0].max_ver + 1;
        const cardId = `AC-${candidateId}-v${nextCardVersion}`;
        const minioKey = `admit-cards/${candidateId}/v${nextCardVersion}.pdf`;

        const insertCard = await client.query(
          `INSERT INTO admit_cards
             (id, candidate_id, allocation_id, card_version, status, priority, minio_key, qr_token)
           VALUES ($1, $2, $3, $4, 'QUEUED', TRUE, $5, $6)
           RETURNING *`,
          [cardId, candidateId, allocationId, nextCardVersion, minioKey, `PENDING-${cardId}`]
        );
        newCard = insertCard.rows[0];

        await writeOutboxEvent(client, {
          eventType: 'AdmitCardPriorityRequested',
          targetQueue: QUEUE_NAMES.ADMIT_CARD_PRIORITY,
          payload: {
            admitCardId: cardId,
            candidateId,
            allocationId,
            cardVersion: nextCardVersion,
            reason: 'PHOTO_UPDATED',
          },
        });
      }

      await recordAuditLog(client, {
        action: 'CANDIDATE_PHOTO_UPDATED',
        entityType: 'user',
        entityId: candidateId,
        details: { photoKey, photoVersion: nextPhotoVersion, priorityCardId: newCard?.id ?? null },
      });

      return { photoKey, photoVersion: nextPhotoVersion, priorityAdmitCard: newCard };
    });

    res.json(result);
  })
);

// --- PAYMENTS, GATEWAY WEBHOOKS & OBJECTION REFUNDS (Scenario 1, 9 | Invariant 1) ---

app.post(
  '/payments/exam-fee',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      candidateId: z.string().optional(),
      amountPaise: z.number().int().positive().default(50000),
      simulateOutcome: z.enum(['CAPTURED', 'FAILED', 'TIMEOUT']).optional(),
    });
    const body = schema.parse(req.body);
    const candidateId = body.candidateId || req.user!.userId;
    enforceCandidateOwnership(req, candidateId, ['FINANCE_OFFICER', 'BOARD_CHAIRMAN', 'HELPDESK']);

    const idempotencyKey = `EXAM_FEE:${candidateId}`;

    // Check existing terminal or active transaction idempotently
    const tx = await withTransaction(async (client) => {
      const existing = await client.query(
        `SELECT * FROM payment_transactions WHERE idempotency_key = $1 FOR UPDATE`,
        [idempotencyKey]
      );
      if ((existing.rowCount ?? 0) > 0) {
        const row = existing.rows[0];
        if (TERMINAL_PAYMENT_STATES.has(row.status)) {
          return { transaction: row, alreadyTerminal: true };
        }
        return { transaction: row, alreadyTerminal: false };
      }

      const txId = `PAY-${crypto.randomUUID().slice(0, 12)}`;
      const now = await ClockService.now();
      const inserted = await client.query(
        `INSERT INTO payment_transactions
           (id, idempotency_key, candidate_id, kind, amount_paise, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'EXAM_FEE', $4, 'INITIATED', $5, $5)
         RETURNING *`,
        [txId, idempotencyKey, candidateId, body.amountPaise, now.toISOString()]
      );
      return { transaction: inserted.rows[0], alreadyTerminal: false };
    });

    if (tx.alreadyTerminal) {
      res.json({ transaction: tx.transaction, idempotentReplay: true });
      return;
    }

    // Call Payment Gateway Simulator
    try {
      const gwRes = await correlatedFetch(`${config.urls.simulators}/sim/payments/charge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          txId: tx.transaction.id,
          idempotencyKey,
          candidateId,
          amountPaise: body.amountPaise,
          forceOutcome: body.simulateOutcome,
        }),
      });
      const gwJson = (await gwRes.json()) as {
        status?: 'CAPTURED' | 'FAILED' | 'PENDING';
        gatewayRef?: string;
      };

      if (!gwRes.ok || gwJson.status === 'PENDING' || !gwJson.status) {
        const pending = await applyPaymentTransition(
          tx.transaction.id,
          'PENDING',
          gwJson.gatewayRef || `GW-PENDING-${tx.transaction.id}`,
          'GATEWAY_TIMEOUT'
        );
        res.status(202).json({
          transaction: pending,
          warning: 'Payment gateway timed out; reconciliation pending',
        });
        return;
      }

      const updated = await applyPaymentTransition(
        tx.transaction.id,
        gwJson.status,
        gwJson.gatewayRef || `GW-${tx.transaction.id}`,
        'GATEWAY_SYNC_RESPONSE'
      );
      res.json({ transaction: updated, idempotentReplay: false });
    } catch (err) {
      // Timeout or network failure leaves status PENDING for webhook/reconciliation
      const pending = await applyPaymentTransition(
        tx.transaction.id,
        'PENDING',
        `GW-PENDING-${tx.transaction.id}`,
        'GATEWAY_TIMEOUT'
      );
      res.status(202).json({
        transaction: pending,
        warning: 'Payment gateway timed out; reconciliation pending',
        detail: (err as Error).message,
      });
    }
  })
);

async function applyPaymentTransition(
  txId: string,
  targetStatus: 'PENDING' | 'CAPTURED' | 'FAILED' | 'REFUNDED' | 'WAIVED',
  gatewayRef: string,
  source: string
) {
  return withTransaction(async (client) => {
    const res = await client.query<{
      id: string;
      candidate_id: string;
      objection_id: string | null;
      kind: string;
      status: string;
    }>(`SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE`, [txId]);

    if ((res.rowCount ?? 0) === 0) {
      throw new AppError(404, 'TX_NOT_FOUND', `Transaction ${txId} not found`);
    }
    const row = res.rows[0];

    // Invariant 1: Terminal states (CAPTURED, REFUNDED, WAIVED) CANNOT be overwritten
    if (TERMINAL_PAYMENT_STATES.has(row.status)) {
      await recordAuditLog(client, {
        action: 'PAYMENT_TERMINAL_IGNORED',
        entityType: 'payment_transaction',
        entityId: txId,
        details: { currentStatus: row.status, attemptedStatus: targetStatus, source },
      });
      return row;
    }

    const now = await ClockService.now();
    const updated = await client.query(
      `UPDATE payment_transactions
       SET status = $2, gateway_ref = COALESCE($3, gateway_ref), updated_at = $4
       WHERE id = $1
       RETURNING *`,
      [txId, targetStatus, gatewayRef, now.toISOString()]
    );

    if (row.kind === 'EXAM_FEE' && targetStatus === 'CAPTURED') {
      await client.query(
        `UPDATE applications SET payment_status = 'CAPTURED', updated_at = $2 WHERE candidate_id = $1`,
        [row.candidate_id, now.toISOString()]
      );
      await writeOutboxEvent(client, {
        eventType: 'ExamFeeCaptured',
        targetQueue: QUEUE_NAMES.DOMAIN_EVENTS,
        payload: { txId, candidateId: row.candidate_id, status: 'CAPTURED' },
      });
    }

    if (row.kind === 'OBJECTION_FEE' && targetStatus === 'CAPTURED' && row.objection_id) {
      await client.query(
        `UPDATE objections SET fee_status = 'CAPTURED', updated_at = $2 WHERE id = $1`,
        [row.objection_id, now.toISOString()]
      );
    }

    await recordAuditLog(client, {
      action: 'PAYMENT_STATE_UPDATED',
      entityType: 'payment_transaction',
      entityId: txId,
      details: { from: row.status, to: targetStatus, source, gatewayRef },
    });

    return updated.rows[0];
  });
}

// Payment webhook endpoint (handles duplicate & 1-hour-late webhooks safely!)
app.post(
  '/payments/webhook',
  asyncHandler(async (req, res) => {
    const schema = z.object({
      txId: z.string(),
      status: z.enum(['CAPTURED', 'FAILED', 'REFUNDED']),
      gatewayRef: z.string().optional(),
      webhookId: z.string().optional(),
    });
    const body = schema.parse(req.body);
    const updated = await applyPaymentTransition(
      body.txId,
      body.status,
      body.gatewayRef || `GW-WH-${body.txId}`,
      `WEBHOOK:${body.webhookId || 'no-id'}`
    );
    res.json({ status: 'ok', transaction: updated });
  })
);

// Status poll reconciler (handles conflicting poll responses safely!)
app.post(
  '/payments/reconcile/:txId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const txId = String(req.params.txId);
    const txRes = await query(`SELECT * FROM payment_transactions WHERE id = $1`, [txId]);
    if ((txRes.rowCount ?? 0) === 0) {
      throw new AppError(404, 'TX_NOT_FOUND', 'Transaction not found');
    }
    const current = txRes.rows[0];
    if (TERMINAL_PAYMENT_STATES.has(current.status)) {
      res.json({ transaction: current, note: 'Already in terminal state; poll skipped' });
      return;
    }

    const pollRes = await correlatedFetch(
      `${config.urls.simulators}/sim/payments/status/${txId}`
    );
    const pollJson = (await pollRes.json()) as {
      status: 'CAPTURED' | 'FAILED' | 'PENDING';
      gatewayRef: string;
    };

    if (pollJson.status === 'PENDING') {
      res.json({ transaction: current, note: 'Still pending at gateway' });
      return;
    }

    const updated = await applyPaymentTransition(
      txId,
      pollJson.status,
      pollJson.gatewayRef,
      'STATUS_POLL_RECONCILE'
    );
    res.json({ transaction: updated });
  })
);

// --- OBJECTIONS & REFUNDS (Scenario 9) ---

app.post(
  '/objections',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      candidateId: z.string().optional(),
      shiftId: z.string(),
      questionNo: z.number().int().min(1),
      claimedAnswer: z.string().optional(),
      reason: z.string().min(3),
    });
    const body = schema.parse(req.body);
    const candidateId = body.candidateId || req.user!.userId;
    enforceCandidateOwnership(req, candidateId, ['BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS']);

    const objId = `OBJ-${crypto.randomUUID().slice(0, 10)}`;
    const txId = `PAY-${objId}`;

    const created = await withTransaction(async (client) => {
      const now = await ClockService.now();
      const objRes = await client.query(
        `INSERT INTO objections
           (id, candidate_id, shift_id, question_no, claimed_answer, reason, fee_status, status, refund_status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'CAPTURED', 'SUBMITTED', 'NONE', $7, $7)
         RETURNING *`,
        [
          objId,
          candidateId,
          body.shiftId,
          body.questionNo,
          body.claimedAnswer ?? null,
          body.reason,
          now.toISOString(),
        ]
      );

      await client.query(
        `INSERT INTO payment_transactions
           (id, idempotency_key, candidate_id, objection_id, kind, amount_paise, status, gateway_ref, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'OBJECTION_FEE', 10000, 'CAPTURED', $5, $6, $6)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [txId, `OBJECTION_FEE:${objId}`, candidateId, objId, `GW-${objId}`, now.toISOString()]
      );

      await recordAuditLog(client, {
        action: 'OBJECTION_SUBMITTED',
        entityType: 'objection',
        entityId: objId,
        details: { candidateId, shiftId: body.shiftId, questionNo: body.questionNo },
      });

      return objRes.rows[0];
    });

    res.status(201).json({ objection: created });
  })
);

app.get(
  '/objections',
  authMiddleware,
  asyncHandler(async (req, res) => {
    if (req.user!.role === 'CANDIDATE') {
      const rows = await query(
        `SELECT * FROM objections WHERE candidate_id = $1 ORDER BY created_at DESC`,
        [req.user!.userId]
      );
      res.json({ objections: rows.rows });
      return;
    }
    const rows = await query(`SELECT * FROM objections ORDER BY created_at DESC LIMIT 200`);
    res.json({ objections: rows.rows });
  })
);

app.post(
  '/objections/:id/resolve',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'FINANCE_OFFICER'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      decision: z.enum(['ACCEPTED', 'REJECTED']),
    });
    const { decision } = schema.parse(req.body);
    const objId = String(req.params.id);

    const result = await withTransaction(async (client) => {
      const objRes = await client.query<{
        id: string;
        candidate_id: string;
        status: string;
        refund_status: string;
      }>(`SELECT * FROM objections WHERE id = $1 FOR UPDATE`, [objId]);

      if ((objRes.rowCount ?? 0) === 0) {
        throw new AppError(404, 'OBJECTION_NOT_FOUND', 'Objection not found');
      }
      const obj = objRes.rows[0];
      if (obj.status !== 'SUBMITTED') {
        return { objection: obj, idempotentReplay: true };
      }

      const now = await ClockService.now();
      const refundStatus = decision === 'ACCEPTED' ? 'REFUNDED' : 'NONE';
      const updatedObj = await client.query(
        `UPDATE objections
         SET status = $2, refund_status = $3, resolved_by = $4, updated_at = $5
         WHERE id = $1
         RETURNING *`,
        [objId, decision, refundStatus, req.user!.userId, now.toISOString()]
      );

      let refundTx = null;
      if (decision === 'ACCEPTED') {
        const refundIdempotency = `OBJECTION_REFUND:${objId}`;
        const refundRes = await client.query(
          `INSERT INTO payment_transactions
             (id, idempotency_key, candidate_id, objection_id, kind, amount_paise, status, gateway_ref, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'OBJECTION_REFUND', 10000, 'REFUNDED', $5, $6, $6)
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [
            `REF-${objId}`,
            refundIdempotency,
            obj.candidate_id,
            objId,
            `GW-REF-${objId}`,
            now.toISOString(),
          ]
        );
        refundTx = refundRes.rows[0] ?? null;
      }

      await recordAuditLog(client, {
        action: 'OBJECTION_RESOLVED',
        entityType: 'objection',
        entityId: objId,
        details: { decision, refundStatus },
      });

      return { objection: updatedObj.rows[0], refundTransaction: refundTx, idempotentReplay: false };
    });

    res.json(result);
  })
);

// --- ANSWER KEYS & ADMIN / BOARD CONTROLS ---

app.get(
  '/admin/answer-keys',
  authMiddleware,
  asyncHandler(async (_req, res) => {
    const keys = await query(
      `SELECT * FROM answer_keys ORDER BY version DESC, shift_id ASC`
    );
    res.json({ answerKeys: keys.rows });
  })
);

app.post(
  '/admin/answer-keys',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      shiftId: z.string(),
      status: z.enum(['PROVISIONAL', 'FINAL']).default('FINAL'),
      questions: z.array(
        z.object({
          questionNo: z.number().int().min(1),
          type: z.enum(['SINGLE', 'MULTI', 'DROPPED']),
          validOptions: z.array(z.string()),
        })
      ),
    });
    const body = schema.parse(req.body);

    const created = await withTransaction(async (client) => {
      const maxRes = await client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(version), 0)::int AS max_ver FROM answer_keys WHERE shift_id = $1`,
        [body.shiftId]
      );
      const nextVersion = maxRes.rows[0].max_ver + 1;
      const now = await ClockService.now();

      const inserted = await client.query(
        `INSERT INTO answer_keys (version, shift_id, status, questions, published_by, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         RETURNING *`,
        [
          nextVersion,
          body.shiftId,
          body.status,
          JSON.stringify(body.questions),
          req.user!.userId,
          now.toISOString(),
        ]
      );

      await client.query(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES ('current_answer_key_version', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
        [JSON.stringify({ version: nextVersion })]
      );

      await recordAuditLog(client, {
        action: 'ANSWER_KEY_PUBLISHED',
        entityType: 'answer_key',
        entityId: `${body.shiftId}:v${nextVersion}`,
        details: { version: nextVersion, status: body.status },
      });

      return inserted.rows[0];
    });

    res.status(201).json({ answerKey: created });
  })
);

// --- SIMULATED CLOCK CONTROL ---

app.get(
  '/admin/clock',
  asyncHandler(async (_req, res) => {
    const now = await ClockService.now();
    const offsetMs = await ClockService.getOffsetMs();
    res.json({ now: now.toISOString(), offsetMs });
  })
);

app.post(
  '/admin/clock',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      action: z.enum(['SET_TIME', 'ADVANCE_MS', 'RESET']),
      targetIso: z.string().optional(),
      deltaMs: z.number().optional(),
    });
    const body = schema.parse(req.body);
    let now: Date;
    if (body.action === 'SET_TIME') {
      if (!body.targetIso) throw new AppError(400, 'BAD_REQUEST', 'targetIso required');
      now = await ClockService.setVirtualTime(body.targetIso);
    } else if (body.action === 'ADVANCE_MS') {
      now = await ClockService.advanceBy(body.deltaMs ?? 0);
    } else {
      now = await ClockService.reset();
    }
    const offsetMs = await ClockService.getOffsetMs();
    res.json({ now: now.toISOString(), offsetMs });
  })
);

// --- PUBLICATION GATE SETTINGS ---

app.get(
  '/admin/publication',
  asyncHandler(async (_req, res) => {
    const setting = await query<{ value: { iso: string } }>(
      `SELECT value FROM system_settings WHERE key = 'announced_publication_time'`
    );
    const now = await ClockService.now();
    const announcedIso = setting.rows[0]?.value?.iso || '2026-12-25T10:00:00.000Z';
    const unresolvedReview = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM human_review_queue WHERE status = 'PENDING'`
    );
    const activeUnscored = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM omr_sheets WHERE status IN ('UPLOADED', 'HUMAN_REVIEW')`
    );

    res.json({
      now: now.toISOString(),
      announcedPublicationTime: announcedIso,
      timeReached: now.getTime() >= Date.parse(announcedIso),
      pendingHumanReviewCount: Number(unresolvedReview.rows[0]?.cnt ?? 0),
      unscoredActiveSheetsCount: Number(activeUnscored.rows[0]?.cnt ?? 0),
    });
  })
);

app.post(
  '/admin/publication',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const schema = z.object({ announcedIso: z.string() });
    const { announcedIso } = schema.parse(req.body);
    await query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ('announced_publication_time', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
      [JSON.stringify({ iso: announcedIso })]
    );
    res.json({ announcedPublicationTime: announcedIso });
  })
);

// --- CORRELATION TRACE & QUEUE DEPTHS ---

app.get(
  '/admin/trace/:correlationId',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'HELPDESK', 'SCAN_HUB_OPERATOR'),
  asyncHandler(async (req, res) => {
    const { correlationId } = req.params;
    const [audits, outbox] = await Promise.all([
      query(
        `SELECT * FROM audit_logs WHERE correlation_id = $1 ORDER BY id ASC`,
        [correlationId]
      ),
      query(
        `SELECT event_id, event_type, schema_version, correlation_id, causation_id, occurred_at, target_queue, published_at, payload
         FROM outbox_events WHERE correlation_id = $1 ORDER BY id ASC`,
        [correlationId]
      ),
    ]);
    res.json({
      correlationId,
      auditLogs: audits.rows,
      outboxEvents: outbox.rows,
    });
  })
);

app.get(
  '/admin/audit-logs',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'FINANCE_OFFICER', 'HELPDESK'),
  asyncHandler(async (_req, res) => {
    const rows = await query(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100`);
    res.json({ auditLogs: rows.rows });
  })
);

app.get(
  '/admin/queues',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'SCAN_HUB_OPERATOR'),
  asyncHandler(async (_req, res) => {
    const counts = await Promise.all(
      Object.values(QUEUE_NAMES).map(async (name) => {
        const q = getQueue(name);
        const c = await q.getJobCounts('wait', 'active', 'completed', 'failed', 'delayed');
        return { queue: name, counts: c };
      })
    );
    const outboxPending = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM outbox_events WHERE published_at IS NULL`
    );
    res.json({
      queues: counts,
      outboxPending: Number(outboxPending.rows[0]?.cnt ?? 0),
    });
  })
);

attachErrorHandler(app, SERVICE);

app.listen(config.ports.coreApi, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.coreApi}`);
});

