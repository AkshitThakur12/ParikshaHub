import crypto from 'node:crypto';
import {
  ClockService,
  QUEUE_NAMES,
  claimProcessedEvent,
  config,
  correlatedFetch,
  createBullConnection,
  downcastResultPublishedToV1,
  logInfo,
  recordAuditLog,
  runWithContext,
  signDepartmentWebhook,
  upcastResultPublished,
  withTransaction,
  writeOutboxEvent,
  type EventEnvelope,
  type ResultPublishedV1,
  type ResultPublishedV2,
} from '@parikshahub/shared';
import { Worker } from 'bullmq';

const SERVICE = 'notify-worker';

export function startNotifyWorker(): Worker {
  const consumerName = 'notify-worker';
  logInfo(SERVICE, 'Starting candidate notification worker');

  return new Worker<EventEnvelope<Record<string, unknown>>>(
    QUEUE_NAMES.NOTIFY_JOBS,
    async (job) => {
      const env = job.data;
      await runWithContext(
        { correlationId: env.correlationId, causationId: env.eventId },
        async () => {
          // Scenario 17: Demonstrate v1 and v2 ResultPublished schema coexistence cleanly
          let eventData = env.payload;
          if (env.eventType === 'ResultPublished') {
            const v2 = upcastResultPublished(
              env as unknown as EventEnvelope<ResultPublishedV1 | ResultPublishedV2>
            );
            const v1Compat = downcastResultPublishedToV1(v2);
            eventData = {
              ...env.payload,
              ...v2.payload,
              _v1Rank: v1Compat.payload.rank,
            };
          }

          const candidateId = String(eventData.candidateId);
          const eventType = String(eventData.eventType || env.eventType);
          const channel =
            eventData.channel === 'WHATSAPP' ? ('WHATSAPP' as const) : ('SMS' as const);
          const message = String(eventData.message || `Notification for ${eventType}`);

          const dispatchInfo = await withTransaction(async (client) => {
            const alreadyProcessed = await client.query(
              `SELECT 1 FROM processed_events WHERE event_id = $1 AND consumer_name = $2`,
              [env.eventId, consumerName]
            );
            if ((alreadyProcessed.rowCount ?? 0) > 0) return null;

            const userRes = await client.query<{ phone: string }>(
              `SELECT phone FROM users WHERE id = $1`,
              [candidateId]
            );
            const phone = userRes.rows[0]?.phone || '+919800000000';
            const deliveryId = `NTF-${crypto.randomUUID().slice(0, 12)}`;
            const now = await ClockService.now();

            // Invariant 9: Unique constraint on (candidate_id, event_type, channel) prevents duplicates
            const ins = await client.query<{ id: string; status: string }>(
              `INSERT INTO notification_deliveries
                 (id, candidate_id, event_type, channel, status, payload, created_at)
               VALUES ($1, $2, $3, $4, 'QUEUED', $5::jsonb, $6)
               ON CONFLICT (candidate_id, event_type, channel) DO NOTHING
               RETURNING id, status`,
              [
                deliveryId,
                candidateId,
                eventType,
                channel,
                JSON.stringify({ message, schemaVersion: env.schemaVersion }),
                now.toISOString(),
              ]
            );

            if ((ins.rowCount ?? 0) > 0) {
              return { deliveryId: ins.rows[0].id, phone, channel, message };
            }

            // If a previous attempt was rate-limited while QUEUED, allow retry on the same row
            const existing = await client.query<{ id: string; status: string }>(
              `SELECT id, status FROM notification_deliveries
               WHERE candidate_id = $1 AND event_type = $2 AND channel = $3 FOR UPDATE`,
              [candidateId, eventType, channel]
            );
            if (existing.rows[0]?.status === 'QUEUED') {
              return { deliveryId: existing.rows[0].id, phone, channel, message };
            }
            return null;
          });

          if (!dispatchInfo) return;

          const endpoint =
            dispatchInfo.channel === 'WHATSAPP'
              ? `${config.urls.simulators}/sim/whatsapp/send`
              : `${config.urls.simulators}/sim/sms/send`;

          const simRes = await correlatedFetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              deliveryId: dispatchInfo.deliveryId,
              to: dispatchInfo.phone,
              message: dispatchInfo.message,
            }),
          });

          if (simRes.status === 429 || !simRes.ok) {
            throw new Error(`Simulator rejected/rate-limited (${simRes.status})`);
          }

          await withTransaction(async (client) => {
            await claimProcessedEvent(client, env.eventId, consumerName);
            const now = await ClockService.now();
            await client.query(
              `UPDATE notification_deliveries
               SET status = 'SENT', sent_at = COALESCE(sent_at, $2)
               WHERE id = $1 AND status = 'QUEUED'`,
              [dispatchInfo.deliveryId, now.toISOString()]
            );
          });
        }
      );
    },
    {
      connection: createBullConnection(),
      concurrency: 10,
    }
  );
}

export function startDeptWebhookWorker(): Worker {
  const consumerName = 'dept-webhook-worker';
  logInfo(SERVICE, 'Starting department webhook worker');

  return new Worker<
    EventEnvelope<{
      departmentId: string;
      revision: number;
      reason: string;
      meritHash: string;
      selectedCandidates: unknown[];
      diffSummary: unknown[];
    }>
  >(
    QUEUE_NAMES.DEPT_WEBHOOK_JOBS,
    async (job) => {
      const env = job.data;
      await runWithContext(
        { correlationId: env.correlationId, causationId: env.eventId },
        async () => {
          const p = env.payload;
          const deptInfo = await withTransaction(async (client) => {
            const deptRes = await client.query<{
              id: string;
              webhook_url: string;
              hmac_secret: string;
            }>(`SELECT id, webhook_url, hmac_secret FROM departments WHERE id = $1`, [
              p.departmentId,
            ]);
            if ((deptRes.rowCount ?? 0) === 0) return null;

            const existing = await client.query<{ status: string }>(
              `SELECT status FROM department_webhook_deliveries
               WHERE department_id = $1 AND event_id = $2`,
              [p.departmentId, env.eventId]
            );
            if (existing.rows[0]?.status === 'DELIVERED') return null;

            const dId = `DWH-${p.departmentId}-${env.eventId.slice(-8)}`;
            await client.query(
              `INSERT INTO department_webhook_deliveries
                 (id, department_id, event_id, revision, status, attempt_count, payload)
               VALUES ($1, $2, $3, $4, 'PENDING', 0, $5::jsonb)
               ON CONFLICT (department_id, event_id) DO NOTHING`,
              [dId, p.departmentId, env.eventId, p.revision, JSON.stringify(p)]
            );
            return deptRes.rows[0];
          });

          if (!deptInfo) return;

          const bodyJson = JSON.stringify({
            eventId: env.eventId,
            eventType: env.eventType,
            revision: p.revision,
            reason: p.reason,
            meritHash: p.meritHash,
            selectedCandidates: p.selectedCandidates,
            diffSummary: p.diffSummary,
          });
          const ts = String(Math.floor(Date.now() / 1000));
          const sig = signDepartmentWebhook(bodyJson, ts, env.eventId, deptInfo.hmac_secret);

          const resp = await correlatedFetch(deptInfo.webhook_url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-signature': sig,
              'x-timestamp': ts,
              'x-event-id': env.eventId,
            },
            body: bodyJson,
          });

          if (!resp.ok) {
            const errText = await resp.text();
            await withTransaction(async (client) => {
              await client.query(
                `UPDATE department_webhook_deliveries
                 SET status = 'RETRYING', attempt_count = attempt_count + 1, last_error = $3
                 WHERE department_id = $1 AND event_id = $2`,
                [p.departmentId, env.eventId, `HTTP ${resp.status}: ${errText}`]
              );
            });
            throw new Error(`Department ${p.departmentId} webhook failed: HTTP ${resp.status}`);
          }

          await withTransaction(async (client) => {
            await claimProcessedEvent(client, env.eventId, `${consumerName}:${p.departmentId}`);
            const now = await ClockService.now();
            await client.query(
              `UPDATE department_webhook_deliveries
               SET status = 'DELIVERED', attempt_count = attempt_count + 1, delivered_at = $3, last_error = NULL
               WHERE department_id = $1 AND event_id = $2`,
              [p.departmentId, env.eventId, now.toISOString()]
            );
            await recordAuditLog(client, {
              action: 'DEPT_WEBHOOK_DELIVERED',
              entityType: 'department',
              entityId: p.departmentId,
              details: { eventId: env.eventId, revision: p.revision },
            });
          });
        }
      );
    },
    {
      connection: createBullConnection(),
      concurrency: 10,
    }
  );
}

export function startNotificationReconciler(): NodeJS.Timeout {
  logInfo(SERVICE, 'Notification reconciliation sweeper started');
  let running = false;

  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const now = await ClockService.now();
      const cutoff = new Date(now.getTime() - 10000).toISOString();

      await withTransaction(async (client) => {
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
           LIMIT 50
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
            },
          });
        }
      });
    } catch {
      // ignore transient errors
    } finally {
      running = false;
    }
  };

  return setInterval(sweep, 3000);
}

