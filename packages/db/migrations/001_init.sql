CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '+919900000000',
  date_of_birth DATE NOT NULL DEFAULT '1999-05-15',
  category TEXT NOT NULL DEFAULT 'GENERAL',
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  district_pref_1 INT NOT NULL DEFAULT 1,
  district_pref_2 INT NOT NULL DEFAULT 2,
  district_pref_3 INT NOT NULL DEFAULT 3,
  photo_key TEXT,
  photo_version INT NOT NULL DEFAULT 1,
  department_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  candidate_id TEXT UNIQUE NOT NULL REFERENCES users(id),
  applied_at TIMESTAMPTZ NOT NULL,
  fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  status TEXT NOT NULL DEFAULT 'SUBMITTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  objection_id TEXT,
  kind TEXT NOT NULL,
  amount_paise INT NOT NULL,
  status TEXT NOT NULL,
  gateway_ref TEXT,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS centres (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  district_id INT NOT NULL,
  district_name TEXT NOT NULL,
  total_capacity INT NOT NULL,
  ground_floor_capacity INT NOT NULL,
  scribe_capacity INT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY,
  shift_code TEXT UNIQUE NOT NULL,
  exam_date DATE NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS centre_shift_capacities (
  centre_id TEXT NOT NULL REFERENCES centres(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  total_capacity INT NOT NULL,
  ground_floor_capacity INT NOT NULL,
  scribe_capacity INT NOT NULL,
  allocated_count INT NOT NULL DEFAULT 0,
  allocated_ground_floor INT NOT NULL DEFAULT 0,
  allocated_scribe INT NOT NULL DEFAULT 0,
  PRIMARY KEY (centre_id, shift_id),
  CONSTRAINT chk_total_cap CHECK (allocated_count >= 0 AND allocated_count <= total_capacity),
  CONSTRAINT chk_gf_cap CHECK (allocated_ground_floor >= 0 AND allocated_ground_floor <= ground_floor_capacity),
  CONSTRAINT chk_scribe_cap CHECK (allocated_scribe >= 0 AND allocated_scribe <= scribe_capacity)
);

CREATE TABLE IF NOT EXISTS seat_allocations (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  centre_id TEXT NOT NULL REFERENCES centres(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  seat_number INT NOT NULL,
  is_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  is_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL,
  allocation_run_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_candidate_allocation
  ON seat_allocations (candidate_id)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_seat_alloc_centre_shift
  ON seat_allocations (centre_id, shift_id, status);

CREATE TABLE IF NOT EXISTS admit_cards (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  allocation_id TEXT NOT NULL REFERENCES seat_allocations(id),
  card_version INT NOT NULL,
  status TEXT NOT NULL,
  priority BOOLEAN NOT NULL DEFAULT FALSE,
  minio_key TEXT NOT NULL,
  qr_token TEXT NOT NULL,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, card_version)
);

CREATE TABLE IF NOT EXISTS attendance_records (
  candidate_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  status TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS omr_sheets (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  batch_id TEXT NOT NULL,
  image_hash TEXT NOT NULL,
  minio_key TEXT NOT NULL,
  status TEXT NOT NULL,
  responses JSONB NOT NULL DEFAULT '{}',
  confidence NUMERIC(5,4) NOT NULL DEFAULT 1.0000,
  conflict_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS human_review_queue (
  id TEXT PRIMARY KEY,
  sheet_id TEXT UNIQUE NOT NULL REFERENCES omr_sheets(id),
  candidate_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  resolved_responses JSONB,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quarantined_sheets (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  candidate_id TEXT,
  shift_id TEXT,
  raw_payload JSONB NOT NULL,
  error_message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answer_keys (
  version INT NOT NULL,
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  status TEXT NOT NULL,
  questions JSONB NOT NULL,
  published_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (version, shift_id)
);

CREATE TABLE IF NOT EXISTS objections (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  question_no INT NOT NULL,
  claimed_answer TEXT,
  reason TEXT NOT NULL,
  fee_status TEXT NOT NULL DEFAULT 'PENDING',
  status TEXT NOT NULL DEFAULT 'SUBMITTED',
  refund_status TEXT NOT NULL DEFAULT 'NONE',
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scoring_runs (
  id TEXT PRIMARY KEY,
  answer_key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  status TEXT NOT NULL,
  total_sheets INT NOT NULL DEFAULT 0,
  processed_sheets INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS candidate_scores (
  candidate_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  scoring_run_id TEXT NOT NULL,
  sheet_image_hash TEXT NOT NULL,
  answer_key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  raw_score NUMERIC(8,2) NOT NULL,
  normalised_score NUMERIC(8,2) NOT NULL,
  correct_count INT NOT NULL,
  wrong_count INT NOT NULL,
  blank_count INT NOT NULL,
  dropped_count INT NOT NULL,
  breakdown JSONB NOT NULL,
  scored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, shift_id, scoring_run_id)
);

CREATE TABLE IF NOT EXISTS shift_stats (
  scoring_run_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  normalisation_version INT NOT NULL,
  shift_mean NUMERIC(12,6) NOT NULL,
  shift_stddev NUMERIC(12,6) NOT NULL,
  overall_mean NUMERIC(12,6) NOT NULL,
  overall_stddev NUMERIC(12,6) NOT NULL,
  candidate_count INT NOT NULL,
  PRIMARY KEY (scoring_run_id, shift_id)
);

CREATE TABLE IF NOT EXISTS merit_revisions (
  revision INT PRIMARY KEY,
  scoring_run_id TEXT NOT NULL,
  answer_key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  merit_hash TEXT NOT NULL,
  diff_summary JSONB NOT NULL DEFAULT '{}',
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS merit_list (
  revision INT NOT NULL REFERENCES merit_revisions(revision) ON DELETE CASCADE,
  rank INT NOT NULL,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT NOT NULL,
  raw_score NUMERIC(8,2) NOT NULL,
  normalised_score NUMERIC(8,2) NOT NULL,
  wrong_count INT NOT NULL,
  date_of_birth DATE NOT NULL,
  selected_department TEXT,
  tie_breaker_meta JSONB NOT NULL DEFAULT '{}',
  PRIMARY KEY (revision, candidate_id)
);

CREATE INDEX IF NOT EXISTS idx_merit_list_rank ON merit_list (revision, rank);

CREATE TABLE IF NOT EXISTS result_read_model (
  candidate_id TEXT PRIMARY KEY,
  latest_revision INT NOT NULL,
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_msg_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}',
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, event_type, channel)
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  hmac_secret TEXT NOT NULL,
  vacancy_count INT NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS department_webhook_deliveries (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL REFERENCES departments(id),
  event_id TEXT NOT NULL,
  revision INT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  payload JSONB NOT NULL,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (department_id, event_id)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT UNIQUE NOT NULL,
  event_type TEXT NOT NULL,
  schema_version INT NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  target_queue TEXT NOT NULL,
  payload JSONB NOT NULL,
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events (id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_correlation ON audit_logs (correlation_id);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

