# ParikshaHub — Architecture & Solution Design

## 1. System Architecture

```mermaid
flowchart LR
  UI["React + Vite Console (:3000)"] --> CORE["core-api (:4001)"]
  UI --> ALLOC["allocation-svc (:4002)"]
  UI --> OPS["exam-ops-svc (:4003)"]
  UI --> READ["result-read-svc (:4004)"]
  UI --> NOTIFY["notify-svc (:4005)"]
  UI --> SIM["simulators (:4006)"]

  CORE --> PG[(PostgreSQL + Outbox)]
  ALLOC --> PG
  OPS --> PG
  PG --> RELAY["outbox-relay worker"]
  RELAY --> REDIS[(Redis + BullMQ)]

  REDIS --> W1["admit-card-bulk / priority workers"]
  REDIS --> W2["scan-worker"]
  REDIS --> W3["scoring-worker"]
  REDIS --> W4["notify-worker / dept-webhook"]

  W1 --> MINIO[(MinIO Object Storage)]
  W2 --> MINIO
  W3 --> REDIS
  READ --> REDIS
  READ --> PG
```

## 2. Service & Worker Boundaries
- `core-api`: Auth/RBAC, candidate applications, photo updates, payment ledger & webhooks, objections/refunds, virtual `ClockService`, answer keys, correlation tracing.
- `allocation-svc`: Deterministic seat allocation and single-centre cancellation re-allocation with row locks (`FOR UPDATE OF csc`) and DB `CHECK` constraints.
- `exam-ops-svc`: Admit card queuing, chunked scan ingestion, human review resolution, scoring orchestration, shift normalization, publication gate, auditable revisions, and merit list rebuild verification.
- `result-read-svc`: Isolated read path backed by Redis (`read:result:{candidateId}`) + `result_read_model`, serving QR verification, admit card downloads, and result lookups even when write services/workers are stopped.
- `notify-svc` & `workers`: Outbox relay, admit card PDF generation, scan quarantine/deduplication, chunked scoring, SMS/WhatsApp fallback reconciliation, and HMAC-SHA256 department webhook delivery.

## 3. Architecture Decision Records (ADRs)
1. **Redis + BullMQ paired with PostgreSQL Transactional Outbox:** Gives native priority queues (`admit-card-priority` vs `admit-card-bulk`), exponential backoff retries, rate-limit handling, and independent worker scaling while guaranteeing zero lost events across DB/broker boundaries.
2. **High-Precision Decimal Math (`decimal.js`):** Prevents IEEE-754 floating-point drift in negative marking (`-0.25`) and shift normalization rounding.
3. **Database-Backed Invariants:** Terminal payment states, `(candidate_id, shift_id)` OMR uniqueness, `(candidate_id, event_type, channel)` notification uniqueness, and `allocated_count <= total_capacity` `CHECK` constraints ensure safety even under concurrent retries.

## 4. Scenario Matrix (1–18)
| # | Scenario | Status | Verification |
|---|---|---|---|
| 1 | Duplicate / 1h-late payment webhooks & polls | Implemented | Property test + `run-scenarios.ts` |
| 2 | Deterministic seat allocation & accessibility priority | Implemented | Property test + `run-scenarios.ts` |
| 3 | Centre cancellation & scoped reallocation | Implemented | `allocation-svc` + `run-scenarios.ts` |
| 4 | Bulk admit cards & mid-run worker crash recovery | Implemented | Deterministic MinIO keys + atomic status |
| 5 | Photo update -> priority queue & supersede old card | Implemented | `core-api` + `run-scenarios.ts` |
| 6 | Live admit card status & QR validity | Implemented | `result-read-svc` + `run-scenarios.ts` |
| 7 | Chunked resumable OMR upload & dedup | Implemented | `exam-ops-svc` + `scan-worker` |
| 8 | Unreadable sheets -> human review blocks publish | Implemented | `run-scenarios.ts` |
| 9 | Objections, revised keys, auto-refunds | Implemented | `core-api` + `run-scenarios.ts` |
| 10 | Score traceability & mark-change breakdown | Implemented | `candidate_scores.breakdown` + `result_read_model` |
| 11 | Chunked scoring worker crash resilience | Implemented | `scoring-worker` + advisory lock finalize |
| 12 | Isolated read model under core/scoring downtime | Implemented | `result-read-svc` + `tests/load` |
| 13 | SMS 100/s limit, 2% silent drop -> WhatsApp fallback | Implemented | `simulators` + `reconcile-worker` |
| 14 | Post-pub revision audit + 40 HMAC dept webhooks | Implemented | `exam-ops-svc` + `notify-worker` |
| 15 | Late/out-of-order ABSENT attendance conflict | Implemented | `exam-ops-svc` + `run-scenarios.ts` |
| 16 | Corrupt OMR image -> quarantine without queue stall | Implemented | `scan-worker` + `run-scenarios.ts` |
| 17 | Event schema evolution (`ResultPublished` v1 & v2) | Implemented | Unit tests + `notify-worker` upcaster |
| 18 | Merit list wipe & deterministic hash-verified rebuild | Implemented | `exam-ops-svc` + `run-scenarios.ts` |

## 5. Known Limitations & Transparency
- Seed defaults to 60 candidates for fast local/CI iteration (configurable via `SEED_CANDIDATES` env var); capacity math for 9 lakh candidates is documented in `docs/operations.md`.
- AI assistance was used to accelerate scaffolding, TypeScript boilerplate, and test generation; all math formulas, SQL constraints, unit/property tests, and TypeScript builds were verified directly via `vitest` and `tsc`.

