# ParikshaHub Event & Queue Catalogue

## 1. Standard Versioned Event Envelope
Every domain event persisted to `outbox_events` and relayed to BullMQ conforms to:
```json
{
  "eventId": "evt-uuid",
  "eventType": "ResultPublished",
  "schemaVersion": 2,
  "correlationId": "corr-uuid",
  "causationId": "evt-parent-uuid",
  "occurredAt": "2026-12-25T10:00:00.000Z",
  "payload": {}
}
```

## 2. Queues & Policies
| Queue | Producer | Consumer | Retry / DLQ Policy |
|---|---|---|---|
| `admit-card-bulk` | `exam-ops-svc` | `admit-card-bulk-worker` | 5 attempts, exp backoff (1s), failed retained for inspection |
| `admit-card-priority` | `core-api`, `allocation-svc`, `exam-ops-svc` | `admit-card-priority-worker` | Dedicated queue ahead of bulk; 5 attempts |
| `scan-ingest` | `exam-ops-svc` | `scan-worker` | Corrupt images quarantined to `quarantined_sheets` without blocking queue |
| `scoring-jobs` | `exam-ops-svc` | `scoring-worker` | Chunked by `scoringRunId`; idempotent upserts + advisory lock finalize |
| `notify-jobs` | `allocation-svc`, `exam-ops-svc`, `reconcile-worker` | `notify-worker` | 5 attempts; 429 rate limits retried; `(candidate_id, event_type, channel)` unique |
| `dept-webhook-jobs` | `exam-ops-svc` | `notify-worker` | 5+ attempts exp backoff; 503 retried until dept endpoint recovers |

## 3. Event Schema Evolution (`ResultPublished` v1 <-> v2)
- **v1:** `{ revision, candidateId, shiftId, rawScore, normalisedScore, rank, selectedDepartment }`
- **v2:** Adds `tieBreakerMetadata: { wrongAnswers, dateOfBirth, tieBrokenAtLevel }`.
- `upcastResultPublished` and `downcastResultPublishedToV1` in `packages/shared/src/events.ts` allow v1 and v2 consumers to coexist side-by-side.

## 4. Department HMAC-SHA256 Webhook Verification
Departments receive:
- Headers: `X-Signature`, `X-Timestamp`, `X-Event-Id`, `X-Correlation-Id`
- Signature computation: `HMAC_SHA256(secret, "${timestamp}.${eventId}.${rawBodyJson}")`
- Verify in constant time (`crypto.timingSafeEqual`) before trusting the payload.

