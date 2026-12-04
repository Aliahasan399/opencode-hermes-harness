-- Phase D2: durable skill-evolution change ledger.
-- STRICTLY ADDITIVE: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only.
-- No existing row, table, constraint or index is changed or removed.

CREATE TABLE IF NOT EXISTS skill_change (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  task_id text,
  task_completion_event_id uuid,
  learning_record_id uuid,
  skill_id text NOT NULL DEFAULT '',
  skill_name text NOT NULL DEFAULT '',
  scope text NOT NULL DEFAULT 'project',
  action text NOT NULL,
  status text NOT NULL,
  skill_path text,
  before_hash text,
  after_hash text,
  backup_path text,
  validation jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL DEFAULT '',
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  approval_required boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS sc_project_idem_idx
  ON skill_change (project_id, idempotency_key);
CREATE INDEX IF NOT EXISTS sc_project_task_idx
  ON skill_change (project_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sc_project_status_idx
  ON skill_change (project_id, status, created_at DESC);