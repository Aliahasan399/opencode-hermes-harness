// Phase C — learning-to-memory bridge.
//
// Trigger: a valid, successful task_completion_event (Phase B). The event's
// trusted workflow_verification evidence is revalidated, task-scoped learning
// is extracted through the existing Phase 21 implementation, and validated
// candidates are applied to project memory under the owner-approved policy:
//   - new project memory: confidence >= 0.85, no duplicate, no conflict
//   - new memories are always verified=false
//   - low-risk updates preserve verification/provenance/history
//   - conflicts, supersession, verified changes and global promotion require approval
//
// Every attempted change is recorded in learning_change in the same transaction
// as the memory operation. No skill or report functionality is implemented here.

import crypto from "node:crypto";
import * as core from "./core.js";
import { extractExperiences, recordLearningExperience } from "./learningExperience.js";
import { resolveCompletionEvidence } from "./taskCompletion.js";

const THRESHOLD = 0.85;
const MAX_CONTENT = 4000;
const POS = /\b(always|use|prefer|keep|enabled|must|chose|selected)\b/i;
const NEG = /\b(never|avoid|remove|disable|do not|don't|rejected|stopped)\b/i;

const short = (v, n = 500) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const validProject = (p) => typeof p === "string" && p.trim().length > 0 && p.trim() !== "_global";
const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
};

function hasConflict(a, b) {
  const x = String(a || ""), y = String(b || "");
  return (POS.test(x) && NEG.test(y)) || (NEG.test(x) && POS.test(y));
}

function candidateFrom(record, project_id, taskId, eventId) {
  const problem = short(record.problem, 800);
  const approach = short(record.approach, 800);
  const outcome = short(record.outcome, 400);
  const content = short([problem, approach, outcome && outcome !== "uncertain" ? outcome : ""]
    .filter(Boolean).join(" - "), MAX_CONTENT);
  return {
    title: short(record.signature || problem || "learned project knowledge", 160),
    content,
    category: short(record.category || "pattern", 80),
    confidence: clamp01(record.confidence),
    learning_record_id: record.id,
    project_id,
    task_id: taskId,
    event_id: eventId,
    source_session: record.session_id || null,
    evidence: Array.isArray(record.evidence) ? record.evidence.slice(0, 20) : [],
  };
}

function idemKey(project_id, taskId, learningRecordId, changeType) {
  return crypto.createHash("sha256")
    .update([project_id, taskId || "", learningRecordId || "", changeType].join("|"))
    .digest("hex");
}

async function insertChange(c, change) {
  const id = crypto.randomUUID();
  await c.query(
    `INSERT INTO learning_change
       (id, project_id, task_id, task_completion_event_id, learning_record_id,
        subject_type, subject_id, change_type, action, status, reason, confidence,
        evidence, before_state, after_state, actor, approval_required, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,'memory',$6,$7,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14,$15,$16)`,
    [id, change.project_id, change.task_id || null, change.event_id || null,
      change.learning_record_id || null, change.subject_id || null,
      change.change_type, change.status, short(change.reason, 1000),
      change.confidence ?? null, JSON.stringify(change.evidence || []),
      change.before_state ? JSON.stringify(change.before_state) : null,
      change.after_state ? JSON.stringify(change.after_state) : null,
      short(change.actor || "system", 80), change.approval_required === true,
      change.idempotency_key],
  );
  return id;
}

async function processRecord(record, ctx, { dry_run = false, actor = "system" } = {}) {
  const candidate = candidateFrom(record, ctx.project_id, ctx.task_id, ctx.event_id);
  const changeType = candidate.confidence >= THRESHOLD ? "create" : "defer";
  const base = {
    project_id: ctx.project_id, task_id: ctx.task_id, event_id: ctx.event_id,
    learning_record_id: record.id, confidence: candidate.confidence,
    evidence: candidate.evidence, actor,
    idempotency_key: idemKey(ctx.project_id, ctx.task_id, record.id, changeType),
  };

  const dup = candidate.content
    ? (await core.dbQuery(
      `SELECT id, title, content, similarity(content,$1) AS sim
         FROM memory
        WHERE project_id=$2 AND (valid_until IS NULL OR valid_until>now())
          AND similarity(content,$1) > 0.3
        ORDER BY sim DESC LIMIT 1`,
      [candidate.content, ctx.project_id],
    )).rows[0] || null
    : null;

  let action = changeType;
  let status = "applied";
  let reason = "";
  let approvalRequired = false;
  let subjectId = null;
  let beforeState = null;
  let afterState = null;

  if (dup) {
    const existing = await core.getMemory(dup.id);
    if (!existing) {
      action = "reject"; status = "rejected"; reason = "duplicate_not_found";
    } else {
      beforeState = { id: existing.id, content: short(existing.content, 1000), verified: existing.verified,
        confidence: Number(existing.confidence) || 0 };
    }
    if (existing && existing.verified === true) {
      action = "update"; status = "pending_approval"; approvalRequired = true;
      reason = "material_update_to_verified_memory_requires_approval";
      subjectId = existing.id;
    } else if (existing && hasConflict(candidate.content, existing.content)) {
      action = "propose_conflict"; status = "pending_approval"; approvalRequired = true;
      reason = "candidate_conflicts_with_existing_memory";
      subjectId = existing.id;
    } else if (existing && String(existing.content || "").toLowerCase().includes(candidate.content.toLowerCase())) {
      action = "skip_duplicate"; status = "skipped"; reason = "equivalent_memory_exists";
      subjectId = existing.id;
    } else if (existing) {
      action = "update"; status = "applied";
      reason = "low_risk_additive_update";
      subjectId = existing.id;
    }
  } else if (candidate.confidence < THRESHOLD) {
    action = "defer"; status = "skipped"; reason = "confidence_below_threshold";
  } else if (!candidate.content) {
    action = "reject"; status = "rejected"; reason = "empty_candidate";
  }

  if (dry_run) {
    return { ...base, action, status, reason, approval_required: approvalRequired,
      subject_id: subjectId, dry_run: true };
  }

  return core.withTx(async (c) => {
    const existingChange = await c.query(
      `SELECT id, status FROM learning_change WHERE project_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [ctx.project_id, base.idempotency_key],
    );
    if (existingChange.rowCount) {
      return { ...base, duplicate: true, change_id: existingChange.rows[0].id,
        status: existingChange.rows[0].status };
    }

    if (action === "create") {
      const mem = await core.saveMemory({
        layer: "project", project_id: ctx.project_id,
        title: candidate.title, content: candidate.content,
        category: candidate.category, tags: [],
        source_session: candidate.source_session, source_kind: "observed",
        confidence: candidate.confidence, importance: 0.6,
        verified: false, provenance: "unknown",
        metadata: {
          source_task: ctx.task_id, learning_id: record.id,
          completion_event_id: ctx.event_id,
          evidence: candidate.evidence.slice(0, 10),
        },
      }, c);
      subjectId = mem.id;
      afterState = { id: mem.id, content: short(mem.content, 1000), verified: mem.verified };
    } else if (action === "update" && status === "applied" && subjectId) {
      const merged = short(`${beforeState.content}\n${candidate.content}`, MAX_CONTENT);
      const mem = await core.updateMemory(subjectId, {
        content: merged,
        confidence: Math.max(Number(beforeState.confidence) || 0, candidate.confidence),
      }, `phaseC: ${reason}`, c);
      afterState = { id: mem.id, content: short(mem.content, 1000), verified: mem.verified };
    }

    const change = {
      ...base, subject_id: subjectId, change_type: action, action, status,
      reason, approval_required: approvalRequired,
      before_state: beforeState, after_state: afterState,
    };
    const changeId = await insertChange(c, change);
    return { ...base, change_id: changeId, action, status, reason,
      approval_required: approvalRequired, subject_id: subjectId };
  });
}

/**
 * Run the Phase C memory bridge for one successful task-completion event.
 * Revalidates the event and its trusted evidence, extracts task-scoped learning
 * through Phase 21, and applies the memory policy.
 */
export async function runTaskMemoryLearning({ event_id, project_id, dry_run = false, actor = "system" } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  if (!event_id) return { ok: false, reason: "event_id required" };

  const ev = (await core.dbQuery(
    `SELECT * FROM task_completion_event WHERE id=$1 AND project_id=$2 LIMIT 1`,
    [event_id, project_id],
  )).rows[0];
  if (!ev) return { ok: false, reason: "event_not_found" };
  if (ev.task_status !== "completed") return { ok: false, reason: "not_successful" };

  const task = (await core.dbQuery(
    `SELECT id, project_id, task_key, goal_id, plan_id, status
       FROM dev_task WHERE id=$1 AND project_id=$2 LIMIT 1`,
    [ev.task_id, project_id],
  )).rows[0];
  if (!task) return { ok: false, reason: "task_not_found" };

  const refs = (Array.isArray(ev.completion_evidence) ? ev.completion_evidence : [])
    .map((e) => (e && e.ref !== undefined ? { type: "workflow_verification", id: e.ref } : null))
    .filter(Boolean);
  const resolved = await resolveCompletionEvidence({ project_id, task, evidence_refs: refs });
  if (!resolved.ok) {
    return { ok: false, reason: "insufficient_evidence", detail: resolved.reason };
  }

  // Task-scoped evidence only: the trusted verification checks, not the whole
  // session transcript. This prevents multi-task cross-attribution.
  const lines = resolved.evidence.map((e, i) => ({
    seq: i + 1, role: "TOOL", tool: "shell",
    text: e.result === "pass" ? `1 passed (${e.kind})` : `error (${e.kind})`,
    metadata: { exit: e.result === "pass" ? 0 : 1 },
  }));
  const extracted = await extractExperiences({
    session_id: ev.session_id || `task-${ev.task_id}`,
    project_id, lines, understanding: null,
  });
  const experiences = Array.isArray(extracted?.experiences) ? extracted.experiences : [];

  const results = [];
  for (const ex of experiences.slice(0, 12)) {
    const rec = await recordLearningExperience({
      project_id, session_id: ev.session_id || `task-${ev.task_id}`,
      signature: ex.signature, category: ex.category, problem: ex.problem,
      approach: ex.approach, outcome: ex.outcome, verification: ex.verification,
      confidence: ex.confidence_hint, evidence: ex.evidence || [],
      reusability: ex.reusability || "project",
    });
    if (!rec?.id) continue;
    const record = (await core.dbQuery(
      `SELECT id, project_id, session_id, signature, category, problem, approach,
              outcome, verification, confidence, evidence
         FROM learning_record WHERE id=$1 AND project_id=$2 LIMIT 1`,
      [rec.id, project_id],
    )).rows[0];
    if (!record) continue;
    results.push(await processRecord(record, {
      project_id, task_id: ev.task_id, event_id: ev.id,
    }, { dry_run, actor }));
  }

  return {
    ok: true, event_id: ev.id, task_id: ev.task_id,
    extracted: experiences.length, processed: results.length,
    applied: results.filter((r) => r.status === "applied").length,
    pending_approval: results.filter((r) => r.status === "pending_approval").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    results,
  };
}

/** Propose/apply memory changes for explicit learning records (testing/reuse). */
export async function proposeMemoryChanges({ project_id, task_id, learning_records, dry_run = true, actor = "system" } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  const records = Array.isArray(learning_records) ? learning_records.slice(0, 50) : [];
  const results = [];
  for (const record of records) {
    results.push(await processRecord(record, { project_id, task_id, event_id: null },
      { dry_run: dry_run !== false, actor }));
  }
  return { ok: true, processed: results.length, results };
}

export default { runTaskMemoryLearning, proposeMemoryChanges };