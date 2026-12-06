import {
  QUEUE_NAMES,
  getQueue,
  logError,
  logInfo,
  query,
  runWithContext,
  type QueueName,
} from '@parikshahub/shared';

const SERVICE = 'outbox-relay';

export async function relayBatch(): Promise<number> {
  const rows = await query<{
    id: number;
    event_id: string;
    event_type: string;
    schema_version: number;
    correlation_id: string;
    causation_id: string | null;
    occurred_at: string;
    target_queue: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT id, event_id, event_type, schema_version, correlation_id, causation_id,
            occurred_at, target_queue, payload
     FROM outbox_events
     WHERE published_at IS NULL
     ORDER BY id ASC
     LIMIT 100`
  );

  if ((rows.rowCount ?? 0) === 0) return 0;

  let published = 0;
  for (const row of rows.rows) {
    await runWithContext(
      {
        correlationId: row.correlation_id,
        causationId: row.causation_id ?? undefined,
      },
      async () => {
        const qName = (Object.values(QUEUE_NAMES).includes(row.target_queue as QueueName)
          ? row.target_queue
          : QUEUE_NAMES.DOMAIN_EVENTS) as QueueName;

        const q = getQueue(qName);
        await q.add(
          row.event_type,
          {
            eventId: row.event_id,
            eventType: row.event_type,
            schemaVersion: row.schema_version,
            correlationId: row.correlation_id,
            causationId: row.causation_id ?? undefined,
            occurredAt: new Date(row.occurred_at).toISOString(),
            payload: row.payload,
          },
          {
            jobId: row.event_id,
          }
        );

        await query(
          `UPDATE outbox_events SET published_at = NOW() WHERE id = $1`,
          [row.id]
        );
        published += 1;
      }
    );
  }

  return published;
}

export function startOutboxRelay(): NodeJS.Timeout {
  logInfo(SERVICE, 'Outbox relay loop started');
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const count = await relayBatch();
      if (count > 0) {
        logInfo(SERVICE, `Relayed ${count} outbox events`);
      }
    } catch (err) {
      logError(SERVICE, 'Outbox relay error', err);
    } finally {
      running = false;
    }
  };

  void tick();
  return setInterval(tick, 300);
}

