# ParikshaHub — High-Reliability Exam Lifecycle Platform

Full-stack distributed examination lifecycle platform covering application & idempotent fee payments, deterministic seat allocation, priority/bulk admit cards with signed QR verification, chunked OMR scan ingestion with quarantine & human review, exact Decimal scoring & shift normalization, gated simultaneous result publication, auditable post-publication revisions, deterministic merit list rebuilds, multi-channel SMS/WhatsApp reconciliation, and HMAC-signed department webhooks.

> **Walkthrough Video:** _Add your Loom / Google Drive link here (`<= 3 min`, "Anyone with the link can view") before final submission._

---

## 1. Quick Start (One-Command Local Setup)

### Linux / macOS / Git Bash
```bash
./scripts/up.sh
# or
make up
```

### Windows (PowerShell)
```powershell
docker compose up -d --build
```

This automatically starts PostgreSQL 16, Redis 7, MinIO (`pgsty/minio`), runs migrations + deterministic seed data (30 districts, 450 centres, 3 shifts, 40 recruiting departments, 60 demo candidates, and all 8 RBAC roles), and boots all 6 backend services, 7 workers, and the React console.

### Service URLs
| Component | URL | Notes |
|---|---|---|
| **Frontend Console** | http://localhost:3000 | Nginx reverse proxy (`/api/*` -> services) |
| **Core API** | http://localhost:4001 | Auth, Payments, Objections, Clock, Tracing |
| **Allocation Service** | http://localhost:4002 | Deterministic Seat Allocation & Centre Cancel |
| **Exam Ops Service** | http://localhost:4003 | Admit Cards, Scan Ingest, Scoring, Merit Rebuild |
| **Result Read Service** | http://localhost:4004 | Isolated Redis-backed Read Model & QR Verify |
| **Notification Service** | http://localhost:4005 | SMS/WhatsApp Reconciliation & Dept Webhooks |
| **Simulators & Chaos** | http://localhost:4006 | Gateway timeouts, SMS drops, 40 Dept receivers |
| **MinIO Console** | http://localhost:9001 | Login: `minioadmin` / `minioadmin` (bucket `parikshahub`) |
| **PostgreSQL** | `localhost:5432` | DB `parikshahub` (`pariksha` / `pariksha_secret`) |

---

## 2. Architecture & Bounded Services

- **6 Backend Services (`services/`):** `core-api`, `allocation-svc`, `exam-ops-svc`, `result-read-svc`, `notify-svc`, `simulators`.
- **7 Independent Workers (`workers/runner/`):** `outbox-relay`, `admit-card-bulk-worker`, `admit-card-priority-worker`, `scan-worker`, `scoring-worker`, `notify-worker`, `reconcile-worker`.
- **Core Reliability Patterns:**
  - **PostgreSQL Transactional Outbox** (`outbox_events`) + **Idempotent Consumers** (`processed_events`)
  - **Correlation & Causation IDs** (`X-Correlation-Id` propagated across HTTP, DB audit logs, outbox, BullMQ jobs, and simulator webhooks)
  - **Simulated Virtual Clock** (`ClockService` stored in Redis/DB for instant time-gate testing)
  - **Exact Decimal Arithmetic** (`decimal.js`) for `-0.25` negative marking and shift normalization
  - **Versioned Event Envelope** (`ResultPublished` v1 <-> v2 upcaster/downcaster coexistence)

---

## 3. Scaling & Crash-Resilience Commands

Scale workers independently:
```bash
docker compose up -d --scale scoring-worker=3 --scale admit-card-bulk-worker=2
```

Simulate mid-run worker crash (Bash):
```bash
docker kill $(docker compose ps -q scoring-worker | head -n1)
```

Simulate mid-run worker crash (PowerShell):
```powershell
docker compose up -d --scale scoring-worker=2
$w = (docker compose ps -q scoring-worker | Select-Object -First 1)
docker kill $w
npm run scenarios -- --scenario=11
docker compose up -d --scale scoring-worker=1
```

---

## 4. Tests, Scenario Runner & Load Test

```bash
# 1. Build all workspaces & frontend
npm run build

# 2. Unit tests (Decimal scoring, normalization, tie-breakers, crypto, event upcasting)
npm run test:unit

# 3. Property-based tests (fast-check verification of Invariants 1-4)
npm run test:property

# 4. Live end-to-end scenario suite (Scenarios 1-18 & Invariants 1-10 against Docker)
npm run scenarios
npm run scenarios -- --scenario=11

# 5. Result lookup load test (Scenario 12 — runs even while scoring/core services are stopped)
npm run loadtest
```

Measured local load test (`autocannon`, 50 connections, 15s against `result-read-svc` with `exam-ops-svc`, `allocation-svc`, and `scoring-worker` stopped): **672.87 req/sec** avg (**754 req/sec** p50), **66 ms** p50 / **163 ms** p99 latency, **0 errors**.

---

## 5. Demo Logins

Use the one-click **Role Switcher** in the top-right header at http://localhost:3000, or `POST /auth/login` with password **`demo1234`**:

- `chairman@pariksha.gov.in` (`BOARD_CHAIRMAN`)
- `controller@pariksha.gov.in` (`CONTROLLER_OF_EXAMS`)
- `finance@pariksha.gov.in` (`FINANCE_OFFICER`)
- `scanhub@pariksha.gov.in` (`SCAN_HUB_OPERATOR`)
- `reviewer@pariksha.gov.in` (`HUMAN_REVIEWER`)
- `dept1@gov.in` (`RECRUITING_DEPARTMENT`)
- `helpdesk@pariksha.gov.in` (`HELPDESK`)
- `candidate1@pariksha.gov.in` (`CANDIDATE`)

---

## 6. Repository Structure & Documentation Index

```text
/packages/shared   # Cross-cutting primitives (correlation, clock, outbox, decimal, crypto, auth)
/packages/db       # PostgreSQL SQL migrations & deterministic seed (450 centres, 40 depts)
/services/*        # 6 modular Express/TypeScript services
/workers/runner    # 7 independently scalable BullMQ / outbox worker modes
/frontend          # React + Vite operational console + Nginx reverse proxy
/tests             # Unit, fast-check property tests, 18-scenario runner, autocannon load test
/docs              # Architecture, OpenAPI 3.0, Events, and Operations docs
```

- [Architecture, ADRs & Scenario Matrix](docs/solution.md)
- [OpenAPI 3.0 Specification](docs/openapi.yaml)
- [Event & Queue Catalogue](docs/events.md)
- [Operations, Capacity Math & Load Metrics](docs/operations.md)
