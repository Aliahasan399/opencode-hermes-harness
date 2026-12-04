-- Phase B: durable, project-scoped task-completion events.
-- STRICTLY ADDITIVE: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only.
-- No existing row, table, constraint or index is changed or removed.
-- A successful completion event is inserted in the same transaction as the
-- canonical dev_task status transition (developmentGoal.setTaskStatus).

CREATE TABLE IF NOT EXISTS task_completion_event (
  id uuid PRIMARY KEY,
  task_id text NOT NULL,
  task_key text NOT NULL DEFAULT '',
  session_id text,
  project_id text NOT NULL,
  goal_id text,
  plan_id text,
  task_status text NOT NULL,
  completion_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  completion_source text NOT NULL,
  completion_timestamp timestamptz NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS tce_project_idem_idx
  ON task_completion_event (project_id, idempotency_key);
CREATE INDEX IF NOT EXISTS tce_project_task_idx
  ON task_completion_event (project_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tce_session_idx
  ON task_completion_event (session_id);