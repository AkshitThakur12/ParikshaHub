import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { ClockService } from './clock';
import { getContext } from './correlation';
import type { EventEnvelope, ResultPublishedV1, ResultPublishedV2, Role } from './types';

export interface OutboxInput<T = Record<string, unknown>> {
  eventType: string;
  schemaVersion?: number;
  payload: T;
  eventId?: string;
  targetQueue?: string;
}

export async function writeOutboxEvent<T = Record<string, unknown>>(
  client: PoolClient,
  input: OutboxInput<T>
): Promise<EventEnvelope<T>> {
  const ctx = getContext();
  const eventId = input.eventId || `evt-${crypto.randomUUID()}`;
  const schemaVersion = input.schemaVersion ?? 1;
  const now = await ClockService.now();
  const occurredAt = now.toISOString();

  const envelope: EventEnvelope<T> = {
    eventId,
    eventType: input.eventType,
    schemaVersion,
    correlationId: ctx.correlationId,
    causationId: ctx.causationId,
    occurredAt,
    payload: input.payload,
  };

  await client.query(
    `INSERT INTO outbox_events
       (event_id, event_type, schema_version, correlation_id, causation_id, occurred_at, target_queue, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      envelope.eventId,
      envelope.eventType,
      envelope.schemaVersion,
      envelope.correlationId,
      envelope.causationId ?? null,
      envelope.occurredAt,
      input.targetQueue ?? 'domain-events',
      JSON.stringify(envelope.payload),
    ]
  );

  return envelope;
}

export async function claimProcessedEvent(
  client: PoolClient,
  eventId: string,
  consumerName: string
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO processed_events (event_id, consumer_name, processed_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (event_id, consumer_name) DO NOTHING
     RETURNING event_id`,
    [eventId, consumerName]
  );
  return (res.rowCount ?? 0) > 0;
}

export async function recordAuditLog(
  client: PoolClient,
  entry: {
    action: string;
    entityType: string;
    entityId: string;
    actorId?: string;
    actorRole?: Role | 'SYSTEM';
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const ctx = getContext();
  const now = await ClockService.now();
  await client.query(
    `INSERT INTO audit_logs
       (correlation_id, actor_id, actor_role, action, entity_type, entity_id, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [
      ctx.correlationId,
      entry.actorId ?? ctx.actorId ?? 'system',
      entry.actorRole ?? ctx.actorRole ?? 'SYSTEM',
      entry.action,
      entry.entityType,
      entry.entityId,
      JSON.stringify(entry.details ?? {}),
      now.toISOString(),
    ]
  );
}

/**
 * Event schema evolution upcaster/adapter (Scenario 17):
 * Allows v1 and v2 ResultPublished events & consumers to coexist without errors.
 */
export function upcastResultPublished(
  envelope: EventEnvelope<ResultPublishedV1 | ResultPublishedV2>
): EventEnvelope<ResultPublishedV2> {
  if (envelope.eventType !== 'ResultPublished') {
    throw new Error(`Unsupported eventType for upcastResultPublished: ${envelope.eventType}`);
  }
  if (envelope.schemaVersion >= 2) {
    return envelope as EventEnvelope<ResultPublishedV2>;
  }
  const v1 = envelope.payload as ResultPublishedV1;
  return {
    ...envelope,
    schemaVersion: 2,
    payload: {
      ...v1,
      tieBreakerMetadata: {
        wrongAnswers: 0,
        dateOfBirth: '1999-01-01',
        tieBrokenAtLevel: 'SCORE',
      },
    },
  };
}

export function downcastResultPublishedToV1(
  envelope: EventEnvelope<ResultPublishedV1 | ResultPublishedV2>
): EventEnvelope<ResultPublishedV1> {
  if (envelope.schemaVersion === 1) {
    return envelope as EventEnvelope<ResultPublishedV1>;
  }
  const v2 = envelope.payload as ResultPublishedV2;
  return {
    ...envelope,
    schemaVersion: 1,
    payload: {
      revision: v2.revision,
      candidateId: v2.candidateId,
      shiftId: v2.shiftId,
      rawScore: v2.rawScore,
      normalisedScore: v2.normalisedScore,
      rank: v2.rank,
      selectedDepartment: v2.selectedDepartment ?? null,
    },
  };
}

