// Phase B — evidence-gated task completion.
//
// Canonical gate: developmentGoal.setTaskStatus (which requires
// canMarkComplete(evidence)). This module never marks a task completed
// directly. It resolves caller-supplied evidence REFERENCES against trusted,
// harness-written records, verifies their project/task association, and only
// then calls the canonical gate. The task status transition and the durable
// task_completion_event row are committed in one transaction.
//
// Supported trusted evidence source (Phase 24):
//   workflow_verification — written only by workflowValidation.validateTask,
//   with verified=true only when every post-condition passed and the evidence
//   class was runtime/agent. Callers cannot fabricate a row through this API.
//
// Model claims, bare result text, tool completion and session closure are never
// accepted as evidence.

import crypto from "node:crypto";
import * as core from "./core.js";
import { setTaskStatus } from "./developmentGoal.js";

const VALID_STATUS = new Set(["completed", "failed", "abandoned", "in_progress"]);
const STATUS_ALIAS = Object.freeze({ cancelled: "abandoned", canceled: "abandoned" });
const MAX_REFS = 20;

const short = (v, n = 300) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const validProject = (p) => typeof p === "string" && p.trim().length > 0 && p.trim() !== "_global";

function digestEvidence(evidence) {
  return crypto.createHash("sha256")
    .update(JSON.stringify(evidence.map((e) => [e.source, e.ref, e.run_id || "", e.task_key || ""])))
    .digest("hex");
}

/**
 * Resolve trusted evidence references for a task.
 * Returns { ok, evidence } or { ok:false, reason }.
 */
export async function resolveCompletionEvidence({ project_id, task, evidence_refs, query } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  if (!task || typeof task !== "object") return { ok: false, reason: "task required" };
  const q = typeof query === "function" ? query : core.dbQuery;
  const refs = Array.isArray(evidence_refs) ? evidence_refs.slice(0, MAX_REFS) : [];
  if (!refs.length) return { ok: false, reason: "no_evidence_refs" };

  const evidence = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
      return { ok: false, reason: "invalid_evidence_ref" };
    }
    if (ref.type !== "workflow_verification") {
      return { ok: false, reason: "unsupported_evidence_type" };
    }

    let row = null;
    if (ref.id !== undefined && ref.id !== null && ref.id !== "") {
      const id = Number(ref.id);
      if (!Number.isInteger(id) || id <= 0) return { ok: false, reason: "invalid_evidence_id" };
      const r = await q(
        `SELECT id, run_id, task_key, project_id, verified
           FROM workflow_verification
          WHERE project_id=$1 AND id=$2 LIMIT 1`,
        [project_id, id],
      );
      row = r.rows?.[0] || null;
    } else if (ref.run_id && ref.task_key) {
      const r = await q(
        `SELECT id, run_id, task_key, project_id, verified
           FROM workflow_verification
          WHERE project_id=$1 AND run_id=$2 AND task_key=$3 AND verified=true
          ORDER BY created_at DESC LIMIT 1`,
        [project_id, short(ref.run_id, 200), short(ref.task_key, 200)],
      );
      row = r.rows?.[0] || null;
    } else {
      return { ok: false, reason: "insufficient_evidence_ref" };
    }

    if (!row) return { ok: false, reason: "evidence_not_found" };
    if (row.verified !== true) return { ok: false, reason: "evidence_not_verified" };
    if (task.task_key && row.task_key && row.task_key !== task.task_key) {
      return { ok: false, reason: "evidence_task_mismatch" };
    }

    evidence.push({
      kind: "verification_result",
      result: "pass",
      source: "workflow_verification",
      ref: row.id,
      run_id: row.run_id || null,
      task_key: row.task_key || null,
    });
  }
  return { ok: true, evidence };
}

/**
 * Canonical task completion / status transition.
 *
 * For status='completed' this:
 *   1. resolves trusted evidence references,
 *   2. calls developmentGoal.setTaskStatus (the only gate to 'completed'),
 *   3. inserts exactly one task_completion_event,
 *   4. optionally marks a running agent_execution done,
 * all in one transaction.
 *
 * For non-completed statuses it delegates to setTaskStatus and writes no
 * successful-completion event.
 */
export async function completeTask({
  project_id, task_id, task_key, session_id, plan_id, goal_id,
  status = "completed", evidence_refs, idempotency_key,
  actor = "system", execution_id, result = {}, query,
} = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  if (!task_id || typeof task_id !== "string") return { ok: false, reason: "task_id required" };
  const effectiveStatus = STATUS_ALIAS[status] || status;
  if (!VALID_STATUS.has(effectiveStatus)) return { ok: false, reason: "invalid_task_status" };
  const q = typeof query === "function" ? query : core.dbQuery;

  // Non-success terminal states keep their existing semantics and never create
  // a successful completion event. `cancelled`/`canceled` map to the existing
  // `abandoned` status; no new status vocabulary is introduced.
  if (effectiveStatus !== "completed") {
    return setTaskStatus({ id: task_id, project_id, task_key, status: effectiveStatus, evidence: [], actor });
  }

  const taskRes = await q(
    `SELECT id, project_id, task_key, goal_id, plan_id, status
       FROM dev_task WHERE id=$1 AND project_id=$2 LIMIT 1`,
    [task_id, project_id],
  );
  const task = taskRes.rows?.[0] || null;
  if (!task) return { ok: false, reason: "task not found in project" };
  if (task_key && task.task_key !== task_key) {
    return { ok: false, reason: "task_key mismatch" };
  }

  const resolved = await resolveCompletionEvidence({ project_id, task, evidence_refs, query: q });
  if (!resolved.ok) {
    return { ok: false, reason: "insufficient_evidence", detail: resolved.reason };
  }

  const idem = idempotency_key && String(idempotency_key).trim()
    ? short(idempotency_key, 200)
    : crypto.createHash("sha256")
      .update(`${project_id}|${task.id}|completed|${digestEvidence(resolved.evidence)}`)
      .digest("hex");

  try {
    const completion = await core.withTx(async (c) => {
      const dup = await c.query(
      `SELECT id FROM task_completion_event WHERE project_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [project_id, idem],
    );
    if (dup.rowCount) {
      return { ok: true, duplicate: true, event_id: dup.rows[0].id, task_status: "completed", idempotency_key: idem };
    }

    const setRes = await setTaskStatus({
      id: task.id, project_id, task_key: task.task_key, status: "completed",
      evidence: resolved.evidence, actor, _client: c,
    });
    if (!setRes.ok) {
      return { ok: false, reason: setRes.reason || "status_transition_failed", detail: "canonical gate rejected completion" };
    }

    const eventId = crypto.randomUUID();
    await c.query(
      `INSERT INTO task_completion_event
         (id, task_id, task_key, session_id, project_id, goal_id, plan_id,
          task_status, completion_evidence, completion_source, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'completed',$8::jsonb,'workflow_verification',$9)`,
      [eventId, task.id, task.task_key, session_id || task.source_session || null, project_id,
        goal_id || task.goal_id || null, plan_id || task.plan_id || null,
        JSON.stringify(resolved.evidence), idem],
    );

    if (execution_id !== undefined && execution_id !== null) {
      const upd = await c.query(
        `UPDATE agent_execution SET status='done', result=$2::jsonb, finished_at=now()
          WHERE id=$1 AND project_id=$3 AND status='running'`,
        [Number(execution_id), JSON.stringify(result || {}), project_id],
      );
      if (!upd.rowCount) throw new Error("execution not running");
    }

    try {
      await core.audit("task.completion", project_id, {
        event_id: eventId, task_id: task.id, task_key: task.task_key,
        evidence_count: resolved.evidence.length, execution_id: execution_id ?? null,
      });
    } catch { /* best effort */ }

      return { ok: true, duplicate: false, event_id: eventId, task_status: "completed", idempotency_key: idem };
    });
    if (completion.ok && !completion.duplicate) {
      try {
        const bridge = await import("./memoryBridge.js");
        completion.memory = await bridge.runTaskMemoryLearning({
          event_id: completion.event_id, project_id, dry_run: false, actor,
        });
      } catch (e) {
        completion.memory = { ok: false, reason: "memory_bridge_error",
          detail: short(e?.message || e, 200) };
      }
      try {
        const skills = await import("./skillEvolution.js");
        completion.skill = await skills.runTaskSkillEvolution({
          event_id: completion.event_id, project_id, dry_run: false,
        });
      } catch (e) {
        completion.skill = { ok: false, reason: "skill_evolution_error",
          detail: short(e?.message || e, 200) };
      }
      try {
        const reports = await import("./learningReport.js");
        completion.report = await reports.buildAndPersistTaskReport({
          project_id, task_id, event_id: completion.event_id,
          memory_outcome: completion.memory, skill_outcome: completion.skill,
        });
      } catch (e) {
        completion.report = { ok: false, reason: "report_error",
          detail: short(e?.message || e, 200) };
      }
    }
    return completion;
  } catch (e) {
    // A concurrent caller may win the unique idempotency race. Treat that as a
    // legitimate duplicate rather than surfacing a database error.
    if (e?.code === "23505") {
      const dup = await core.dbQuery(
        `SELECT id FROM task_completion_event WHERE project_id=$1 AND idempotency_key=$2 LIMIT 1`,
        [project_id, idem],
      );
      if (dup.rowCount) {
        return { ok: true, duplicate: true, event_id: dup.rows[0].id,
          task_status: "completed", idempotency_key: idem };
      }
    }
    throw e;
  }
}

export default { resolveCompletionEvidence, completeTask };