import crypto from 'node:crypto';
import {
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
  requireRoles,
  withTransaction,
  writeOutboxEvent,
} from '@parikshahub/shared';

const SERVICE = 'notify-svc';
const app = createServiceApp(SERVICE);

// Candidate notification history (Invariant 10 privacy)
app.get(
  '/notifications/candidate/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const candidateId = String(req.params.id);
    enforceCandidateOwnership(req, candidateId);
    const rows = await query(
      `SELECT * FROM notification_deliveries
       WHERE candidate_id = $1
       ORDER BY created_at DESC`,
      [candidateId]
    );
    res.json({ deliveries: rows.rows });
  })
);

// WhatsApp Delivery Receipt Callback from Simulator
app.post(
  '/notifications/whatsapp/receipt',
  asyncHandler(async (req, res) => {
    const { deliveryId, status } = req.body as {
      deliveryId: string;
      status: 'DELIVERED' | 'FAILED';
    };
    const now = await ClockService.now();
    await query(
      `UPDATE notification_deliveries
       SET status = $2, delivered_at = CASE WHEN $2 = 'DELIVERED' THEN $3 ELSE delivered_at END
       WHERE id = $1`,
      [deliveryId, status, now.toISOString()]
    );
    res.json({ ok: true });
  })
);

// SMS Delivery Receipt Callback from Simulator
app.post(
  '/notifications/sms/receipt',
  asyncHandler(async (req, res) => {
    const { deliveryId, status } = req.body as {
      deliveryId: string;
      status: 'DELIVERED' | 'FAILED';
    };
    const now = await ClockService.now();
    await query(
      `UPDATE notification_deliveries
       SET status = $2, delivered_at = CASE WHEN $2 = 'DELIVERED' THEN $3 ELSE delivered_at END
       WHERE id = $1`,
      [deliveryId, status, now.toISOString()]
    );
    res.json({ ok: true });
  })
);

// Reconciliation Sweeper Trigger (Scenario 13: catch silent SMS drops -> WhatsApp fallback)
app.post(
  '/notifications/reconcile',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS'),
  asyncHandler(async (req, res) => {
    const slaMs = Number(req.body?.slaMs ?? 30000);
    const now = await ClockService.now();
    const cutoff = new Date(now.getTime() - slaMs).toISOString();

    const fallbacks = await withTransaction(async (client) => {
      const staleSms = await client.query<{
        id: string;
        candidate_id: string;
        event_type: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, candidate_id, event_type, payload
         FROM notification_deliveries
         WHERE channel = 'SMS'
           AND status = 'SENT'
           AND sent_at <= $1
           AND NOT EXISTS (
             SELECT 1 FROM notification_deliveries w
             WHERE w.candidate_id = notification_deliveries.candidate_id
               AND w.event_type = notification_deliveries.event_type
               AND w.channel = 'WHATSAPP'
           )
         FOR UPDATE`,
        [cutoff]
      );

      for (const row of staleSms.rows) {
        await client.query(
          `UPDATE notification_deliveries SET status = 'FALLBACK_TRIGGERED' WHERE id = $1`,
          [row.id]
        );
        await writeOutboxEvent(client, {
          eventType: 'WhatsAppFallbackRequested',
          targetQueue: QUEUE_NAMES.NOTIFY_JOBS,
          payload: {
            candidateId: row.candidate_id,
            eventType: row.event_type,
            channel: 'WHATSAPP',
            message:
              (row.payload?.message as string) ||
              `Fallback notification for ${row.event_type}`,
            fallbackFromSmsId: row.id,
          },
        });
      }

      return staleSms.rows.map((r) => ({
        smsDeliveryId: r.id,
        candidateId: r.candidate_id,
        eventType: r.event_type,
      }));
    });

    res.json({ triggeredFallbacks: fallbacks.length, items: fallbacks });
  })
);

app.get(
  '/notifications/summary',
  authMiddleware,
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT channel, status, COUNT(*)::int AS count
       FROM notification_deliveries
       GROUP BY channel, status
       ORDER BY channel, status`
    );
    res.json({ summary: rows.rows });
  })
);

app.get(
  '/notifications/departments',
  authMiddleware,
  requireRoles('BOARD_CHAIRMAN', 'CONTROLLER_OF_EXAMS', 'RECRUITING_DEPARTMENT'),
  asyncHandler(async (req, res) => {
    if (req.user!.role === 'RECRUITING_DEPARTMENT' && req.user!.departmentId) {
      const rows = await query(
        `SELECT * FROM department_webhook_deliveries
         WHERE department_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [req.user!.departmentId]
      );
      res.json({ deliveries: rows.rows });
      return;
    }
    const rows = await query(
      `SELECT * FROM department_webhook_deliveries ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ deliveries: rows.rows });
  })
);

// Helper to ensure unused crypto import is clean if needed
void crypto;

attachErrorHandler(app, SERVICE);

app.listen(config.ports.notifySvc, () => {
  logInfo(SERVICE, `Listening on port ${config.ports.notifySvc}`);
});

