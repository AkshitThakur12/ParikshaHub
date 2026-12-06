# ParikshaHub Operations & Capacity Guide

## 1. Deployment Topology
- Containerized via `docker-compose.yml` (PostgreSQL 16, Redis 7, MinIO, 6 Node.js services, 7 BullMQ worker processes, Nginx static + `/api/*` reverse-proxy frontend).
- The `frontend` Nginx container proxies `/api/core/`, `/api/alloc/`, `/api/exam-ops/`, `/api/read/`, `/api/notify/`, and `/api/sim/` internally to the backend services, so exposing port `3000` behind [Caddyfile](file:///d:/Algohire-Project/Caddyfile) (or Railway/Render) serves both the UI and all APIs from a single public HTTPS origin with zero CORS/localhost configuration.

## 2. Production Scale Math (9 Lakh Candidates / 20 Lakh Lookups per Hour)
- **9,00,000 Admit Card PDFs:**
  - At ~40 PDFs/sec per worker (~25ms CPU/PDF + MinIO upload), 10 `admit-card-bulk-worker` instances generate 400 PDFs/sec -> **~37.5 minutes** total for 9 lakh cards.
  - Priority queue (`admit-card-priority-worker`) remains isolated so photo updates and centre cancellations finish in <2 seconds even during bulk runs.
- **20,00,000 Result Lookups / Hour (~556 req/sec sustained, ~2,000 req/sec burst):**
  - `result-read-svc` serves `read:result:{candidateId}` directly from Redis (~2KB JSON payload -> 9 lakh candidates = ~1.8 GB RAM).
  - First saturation point on cold-cache or uncached fallback is the PostgreSQL read pool (`PG_READ_POOL_MAX`, default 50 in `packages/shared/src/db.ts`); scaling `result-read-svc` replicas behind a load balancer + PgBouncer + Redis read replica absorbs burst traffic.

### Measured Scaled-Down Load Test (`npm run loadtest` — Scenario 12)
Executed `autocannon` (`50` concurrent connections, `15s`) against `http://localhost:4004/read/results/CAND-0001` **while `exam-ops-svc`, `allocation-svc`, and `scoring-worker` were stopped**:
- **Throughput:** **672.87 req/sec** avg (**754 req/sec** p50, **892 req/sec** p97.5; 10k requests in 15.12s, 32.1 MB read)
- **Latency:** p50 = **66 ms**, p97.5 = **141 ms**, p99 = **163 ms**, Avg = **73.87 ms**
- **Errors:** **0** (all requests served cleanly by the isolated read model)
- **Observed bottleneck:** Single-process Node.js event loop + per-request Redis round-trips (`ClockService.now()` + `read:result:{id}`) at 50 connections; adding a short local TTL cache on `ClockService.getOffsetMs()` and scaling `result-read-svc` horizontally removes the single-core ceiling.

## 3. Data & Financial Correctness Checks
- `payment_transactions` enforces unique `idempotency_key` (`EXAM_FEE:{candidateId}`, `OBJECTION_FEE:{id}`, `OBJECTION_REFUND:{id}`).
- `centre_shift_capacities` enforces `CHECK (allocated_count <= total_capacity)` at the database layer.
- `merit_revisions.merit_hash` stores a canonical SHA-256 of the entire ranked merit list; `POST /scoring/merit/rebuild` verifies exact reproducibility.

## 4. Key Alerts & Runbooks
- **Outbox Backlog:** Alert if `SELECT COUNT(*) FROM outbox_events WHERE published_at IS NULL` > 500 for > 30s -> inspect `outbox-relay`.
- **SMS Silent Drops:** `reconcile-worker` sweeps `SENT` SMS past SLA and dispatches WhatsApp fallback automatically.
- **Department Webhook Retries:** Monitor `department_webhook_deliveries WHERE status = 'RETRYING'` and `attempt_count >= 5`.

## 5. Estimated Monthly Cloud Cost (Exam Window)
- Managed PostgreSQL (4 vCPU / 16 GB RAM): ~\$120/mo
- Managed Redis (4 GB): ~\$50/mo
- Object Storage (S3/R2/MinIO 100 GB PDFs + OMR images): ~\$5/mo
- Compute (API + Read Replicas + Autoscale Worker nodes during exam week): ~\$150/mo
- **Total:** ~\$325/month (or <\$80/month outside peak exam days by scaling workers down to 1).

