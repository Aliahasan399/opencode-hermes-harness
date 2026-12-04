-- Phase E: durable learning-report registry.
-- STRICTLY ADDITIVE: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only.
-- No existing row, table, constraint or index is changed or removed.

CREATE TABLE IF NOT EXISTS learning_report (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  task_id text NOT NULL,
  session_id text,
  report_version integer NOT NULL DEFAULT 1,
  status text NOT NULL,
  json_path text NOT NULL,
  md_path text NOT NULL,
  json_hash text,
  md_hash text,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivery_status text NOT NULL DEFAULT 'eligible',
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS lr_project_idem_idx
  ON learning_report (project_id, idempotency_key);
CREATE INDEX IF NOT EXISTS lr_project_task_idx
  ON learning_report (project_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS lr_delivery_idx
  ON learning_report (project_id, delivery_status, created_at DESC);