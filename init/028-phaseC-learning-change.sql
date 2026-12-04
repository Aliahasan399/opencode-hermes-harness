-- Phase C: auditable learning-to-memory change ledger.
-- STRICTLY ADDITIVE: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only.
-- No existing row, table, constraint or index is changed or removed.
-- One row per attempted memory change; applied rows reference the resulting memory.

CREATE TABLE IF NOT EXISTS learning_change (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  task_id text,
  task_completion_event_id uuid,
  learning_record_id uuid,
  subject_type text NOT NULL DEFAULT 'memory',
  subject_id uuid,
  change_type text NOT NULL,
  action text NOT NULL,
  status text NOT NULL,
  reason text NOT NULL DEFAULT '',
  confidence real,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  before_state jsonb,
  after_state jsonb,
  actor text NOT NULL DEFAULT 'system',
  approval_required boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS lc_project_idem_idx
  ON learning_change (project_id, idempotency_key);
CREATE INDEX IF NOT EXISTS lc_project_task_idx
  ON learning_change (project_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS lc_project_status_idx
  ON learning_change (project_id, status, created_at DESC);