// Phase E — task-scoped learning reports.
//
// Read-only aggregation of authoritative Phase C/D2 ledgers into JSON + Markdown
// reports, a durable registry, and a concise next-prompt summary. This module
// never creates or modifies memories or skills.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as core from "./core.js";

const REPORT_ROOT = process.env.HARNESS_LEARNING_REPORT_DIR || path.join(core.MEMORY_ROOT, "logs", "learning-reports");
const MAX_SUMMARY = 1200;

const short = (v, n = 500) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const validProject = (p) => typeof p === "string" && p.trim().length > 0 && p.trim() !== "_global";
const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const shaFile = (f) => sha(fs.readFileSync(f));
const safeProject = (p) => sha(p).slice(0, 12);

function atomicWrite(target, content) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  const fd = fs.openSync(temp, "w", 0o600);
  try { fs.writeFileSync(fd, content, "utf8"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temp, target); }
  catch (e) { try { fs.rmSync(temp, { force: true }); } catch {} throw e; }
}

function emptyMemory() {
  return { created: [], updated: [], skipped: [], pending_approval: [], failed: [] };
}
function emptySkills() {
  return { created: [], updated: [], skipped: [], pending_approval: [], failed: [], rolled_back: [] };
}

function aggregateMemory(rows) {
  const out = emptyMemory();
  for (const r of rows) {
    const item = { id: r.subject_id, change_id: r.id, action: r.action, status: r.status,
      reason: short(r.reason, 300), confidence: r.confidence, evidence_count: Array.isArray(r.evidence) ? r.evidence.length : 0 };
    if (r.status === "applied" && r.action === "create") out.created.push(item);
    else if (r.status === "applied" && r.action === "update") out.updated.push(item);
    else if (r.status === "pending_approval") out.pending_approval.push(item);
    else if (["failed", "validation_failed"].includes(r.status)) out.failed.push(item);
    else out.skipped.push(item);
  }
  return out;
}

function aggregateSkills(rows) {
  const out = emptySkills();
  for (const r of rows) {
    const item = { skill_id: r.skill_id, change_id: r.id, action: r.action, status: r.status,
      path: r.skill_path, reason: short(r.reason, 300), before_hash: r.before_hash,
      after_hash: r.after_hash, backup_path: r.backup_path,
      validation: r.validation && typeof r.validation === "object" ? { result: r.validation.result || null } : null };
    if (["validated", "applied"].includes(r.status) && r.action === "create") out.created.push(item);
    else if (["validated", "applied"].includes(r.status) && r.action === "update") out.updated.push(item);
    else if (r.status === "pending_approval") out.pending_approval.push(item);
    else if (r.status === "rolled_back") out.rolled_back.push(item);
    else if (["failed", "validation_failed"].includes(r.status)) out.failed.push(item);
    else out.skipped.push(item);
  }
  return out;
}

function reportStatus(memory, skills, memoryOutcome, skillOutcome) {
  const failed = memory.failed.length || skills.failed.length || memoryOutcome?.ok === false || skillOutcome?.ok === false;
  const pending = memory.pending_approval.length || skills.pending_approval.length;
  if (failed) return "failed";
  if (pending) return "pending";
  return "complete";
}

function summaryCounts(memory, skills) {
  return {
    memory_created: memory.created.length,
    memory_updated: memory.updated.length,
    memory_skipped: memory.skipped.length,
    memory_pending: memory.pending_approval.length,
    memory_failed: memory.failed.length,
    skill_created: skills.created.length,
    skill_updated: skills.updated.length,
    skill_skipped: skills.skipped.length,
    skill_pending: skills.pending_approval.length,
    skill_failed: skills.failed.length,
    skill_rolled_back: skills.rolled_back.length,
  };
}

function summaryText(report) {
  const c = report.summary.counts;
  const parts = [];
  if (c.memory_created) parts.push(`${c.memory_created} project memories created`);
  if (c.memory_updated) parts.push(`${c.memory_updated} existing memory updated`);
  if (c.memory_skipped) parts.push(`${c.memory_skipped} memory items skipped`);
  if (c.memory_pending) parts.push(`${c.memory_pending} memory items awaiting approval`);
  if (c.skill_created) parts.push(`${c.skill_created} project skill created`);
  if (c.skill_updated) parts.push(`${c.skill_updated} existing skill improved`);
  if (c.skill_skipped) parts.push(`${c.skill_skipped} skill changes skipped`);
  if (c.skill_pending) parts.push(`${c.skill_pending} skill changes awaiting approval`);
  if (c.skill_failed || c.memory_failed || c.skill_rolled_back) parts.push("learning failures recorded");
  if (!parts.length) parts.push("no memory or skill changes required");
  return short(`Previous task learning summary: ${parts.join(", ")}. Full report: ${report.report_id}.`, MAX_SUMMARY);
}

/**
 * Build a task report from authoritative ledgers. Does not write files.
 */
export async function buildTaskLearningReport({ project_id, task_id, event_id, report_version = 1, memory_outcome, skill_outcome } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  if (!task_id || !event_id) return { ok: false, reason: "task_id and event_id required" };
  const ev = (await core.dbQuery(
    `SELECT * FROM task_completion_event WHERE id=$1 AND project_id=$2 LIMIT 1`, [event_id, project_id],
  )).rows[0];
  if (!ev) return { ok: false, reason: "event_not_found" };
  if (ev.task_status !== "completed") return { ok: false, reason: "not_successful" };
  const task = (await core.dbQuery(
    `SELECT id, task_key, title, status FROM dev_task WHERE id=$1 AND project_id=$2 LIMIT 1`, [task_id, project_id],
  )).rows[0] || null;

  const memRows = (await core.dbQuery(
    `SELECT * FROM learning_change WHERE project_id=$1 AND task_completion_event_id=$2 ORDER BY created_at ASC`,
    [project_id, event_id],
  )).rows;
  const skillRows = (await core.dbQuery(
    `SELECT * FROM skill_change WHERE project_id=$1 AND task_completion_event_id=$2 ORDER BY created_at ASC`,
    [project_id, event_id],
  )).rows;

  const memory = aggregateMemory(memRows);
  const skills = aggregateSkills(skillRows);
  const counts = summaryCounts(memory, skills);
  const status = reportStatus(memory, skills, memory_outcome, skill_outcome);
  const reportId = crypto.randomUUID();
  const idem = sha([project_id, task_id, report_version].join("|"));

  const learningIds = [...new Set(memRows.map((r) => r.learning_record_id).filter(Boolean))].slice(0, 20);
  const lessons = [];
  for (const id of learningIds) {
    const rec = (await core.dbQuery(
      `SELECT problem, approach, outcome FROM learning_record WHERE id=$1 AND project_id=$2 LIMIT 1`, [id, project_id],
    )).rows[0];
    if (rec) lessons.push({ learning_record_id: id, problem: short(rec.problem, 300),
      approach: short(rec.approach, 300), outcome: short(rec.outcome, 120) });
  }

  const report = {
    schema_version: 1,
    report_id: reportId,
    report_version,
    project_id,
    task: { task_id, task_key: task?.task_key || ev.task_key || null, title: task?.title || null, session_id: ev.session_id || null },
    completion: { event_id, task_status: ev.task_status, completion_source: ev.completion_source,
      completion_timestamp: ev.completion_timestamp ? new Date(ev.completion_timestamp).toISOString() : null,
      evidence_count: Array.isArray(ev.completion_evidence) ? ev.completion_evidence.length : 0 },
    learning: { lessons, not_suitable: memory.skipped.length },
    memory,
    skills,
    future_session_availability: {
      memory_retrieval_available: memory.created.length + memory.updated.length > 0,
      memory_retrieval_verified: false,
      skill_file_validated: skills.created.length + skills.updated.length > 0,
      host_compatibility_verified: false,
      host_live_load_not_verified: true,
    },
    safety: {
      secret_scan_passed: !core.looksSensitive(JSON.stringify({ memory, skills, lessons })),
      project_scope_preserved: true,
      backups_verified: skills.updated.every((s) => !!s.backup_path),
      approvals_pending: counts.memory_pending + counts.skill_pending,
      rolled_back: counts.skill_rolled_back,
    },
    delivery: { status: "eligible", summary: "" },
    status,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    idempotency_key: idem,
  };
  report.summary = { counts, text: "" };
  report.summary.text = summaryText(report);
  report.delivery.summary = report.summary.text;
  return { ok: true, report };
}

/** Render a Markdown report. */
export function renderLearningReportMarkdown(report) {
  const c = report.summary.counts;
  const lines = [];
  lines.push(`# Learning Report — Task ${report.task.task_id}`);
  lines.push("");
  lines.push(`- **Report ID:** ${report.report_id} (v${report.report_version})`);
  lines.push(`- **Project:** ${report.project_id}`);
  lines.push(`- **Task:** ${report.task.task_key || report.task.task_id}`);
  lines.push(`- **Session:** ${report.task.session_id || "n/a"}`);
  lines.push(`- **Status:** **${report.status}**`);
  lines.push("");
  lines.push("## Task summary");
  lines.push(report.learning.lessons.length ? report.learning.lessons.map((l) => `- ${l.problem} → ${l.outcome}`).join("\n") : "No reusable lessons were extracted.");
  lines.push("");
  lines.push("## What OpenCode learned");
  lines.push(report.summary.text);
  lines.push("");
  lines.push("## Memory changes");
  lines.push(`- Created: ${c.memory_created}; updated: ${c.memory_updated}; skipped: ${c.memory_skipped}; pending: ${c.memory_pending}; failed: ${c.memory_failed}`);
  for (const m of report.memory.created) lines.push(`  - created memory ${m.id} (${m.reason})`);
  for (const m of report.memory.updated) lines.push(`  - updated memory ${m.id} (${m.reason})`);
  for (const m of report.memory.pending_approval) lines.push(`  - pending approval: memory ${m.id} (${m.reason})`);
  for (const m of report.memory.failed) lines.push(`  - failed: memory ${m.id} (${m.reason})`);
  lines.push("");
  lines.push("## Skill changes");
  lines.push(`- Created: ${c.skill_created}; updated: ${c.skill_updated}; skipped: ${c.skill_skipped}; pending: ${c.skill_pending}; failed: ${c.skill_failed}; rolled back: ${c.skill_rolled_back}`);
  for (const s of report.skills.created) lines.push(`  - created skill ${s.skill_id} (${s.path})`);
  for (const s of report.skills.updated) lines.push(`  - updated skill ${s.skill_id} (backup ${s.backup_path})`);
  for (const s of report.skills.pending_approval) lines.push(`  - pending approval: skill ${s.skill_id} (${s.reason})`);
  for (const s of report.skills.failed) lines.push(`  - failed: skill ${s.skill_id} (${s.reason})`);
  lines.push("");
  lines.push("## Future-session availability");
  lines.push(`- Memory retrieval available: ${report.future_session_availability.memory_retrieval_available}; verified: ${report.future_session_availability.memory_retrieval_verified}`);
  lines.push(`- Skill file validated: ${report.future_session_availability.skill_file_validated}; host live load verified: ${!report.future_session_availability.host_live_load_not_verified}`);
  lines.push("");
  lines.push("## Safety and validation");
  lines.push(`- Secret scan passed: ${report.safety.secret_scan_passed}; backups verified: ${report.safety.backups_verified}; approvals pending: ${report.safety.approvals_pending}`);
  lines.push("");
  lines.push("## Pending approvals");
  lines.push(report.safety.approvals_pending ? `${report.safety.approvals_pending} item(s) require owner approval.` : "None.");
  lines.push("");
  lines.push("## Failures or limitations");
  lines.push(report.status === "failed" ? "One or more learning operations failed; see above." : "No unresolved failures recorded.");
  lines.push("");
  lines.push("## Final learning status");
  lines.push(`**${report.status}**`);
  lines.push("");
  return lines.join("\n");
}

/** Persist JSON + Markdown and registry entry idempotently. */
export async function persistLearningReport(report) {
  const dir = path.join(REPORT_ROOT, safeProject(report.project_id));
  const jsonPath = path.join(dir, `${report.report_id}.json`);
  const mdPath = path.join(dir, `${report.report_id}.md`);
  const idem = report.idempotency_key;
  const existing = (await core.dbQuery(
    `SELECT * FROM learning_report WHERE project_id=$1 AND idempotency_key=$2 LIMIT 1`,
    [report.project_id, idem],
  )).rows[0];
  if (existing) return { ok: true, duplicate: true, report_id: existing.id, json_path: existing.json_path, md_path: existing.md_path, status: existing.status };

  const json = JSON.stringify(report, null, 2);
  const md = renderLearningReportMarkdown(report);
  atomicWrite(jsonPath, json);
  atomicWrite(mdPath, md);
  const jsonHash = shaFile(jsonPath), mdHash = shaFile(mdPath);
  try {
    await core.dbQuery(
      `INSERT INTO learning_report (id, project_id, task_id, session_id, report_version, status,
         json_path, md_path, json_hash, md_hash, summary, delivery_status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'eligible',$12)
       ON CONFLICT (project_id, idempotency_key) DO NOTHING`,
      [report.report_id, report.project_id, report.task.task_id, report.task.session_id,
        report.report_version, report.status, jsonPath, mdPath, jsonHash, mdHash,
        JSON.stringify(report.summary), idem],
    );
  } catch (e) {
    return { ok: false, reason: "registry_write_failed", detail: short(e?.message || e, 200),
      json_path: jsonPath, md_path: mdPath };
  }
  return { ok: true, report_id: report.report_id, json_path: jsonPath, md_path: mdPath,
    json_hash: jsonHash, md_hash: mdHash, status: report.status };
}

/** Retrieve a report by task or report id, enforcing project scope. */
export async function getLearningReport({ project_id, task_id, report_id } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  const row = report_id
    ? (await core.dbQuery(`SELECT * FROM learning_report WHERE id=$1 AND project_id=$2 LIMIT 1`, [report_id, project_id])).rows[0]
    : (await core.dbQuery(`SELECT * FROM learning_report WHERE task_id=$1 AND project_id=$2 ORDER BY created_at DESC LIMIT 1`, [task_id, project_id])).rows[0];
  if (!row) return { ok: false, reason: "report_not_found" };
  try {
    const jsonHash = shaFile(row.json_path), mdHash = shaFile(row.md_path);
    if (jsonHash !== row.json_hash || mdHash !== row.md_hash) {
      return { ok: false, reason: "report_corrupted", report_id: row.id };
    }
    const report = JSON.parse(fs.readFileSync(row.json_path, "utf8"));
    return { ok: true, report_id: row.id, status: row.status, delivery_status: row.delivery_status,
      json_path: row.json_path, md_path: row.md_path, report };
  } catch (e) {
    return { ok: false, reason: "report_read_failed", detail: short(e?.message || e, 200) };
  }
}

/** Next-prompt summary; does not mark delivery. */
export async function getNextPromptLearningSummary({ project_id } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  const row = (await core.dbQuery(
    `SELECT * FROM learning_report WHERE project_id=$1 AND delivery_status='eligible' ORDER BY created_at DESC LIMIT 1`,
    [project_id],
  )).rows[0];
  if (!row) return { ok: true, report_id: null, summary: "" };
  return { ok: true, report_id: row.id, summary: short(row.summary?.text || "", MAX_SUMMARY) };
}

/** Mark a summary injected only if still eligible. */
export async function markSummaryInjected({ project_id, report_id } = {}) {
  if (!validProject(project_id) || !report_id) return { ok: false, reason: "project_id and report_id required" };
  const r = await core.dbQuery(
    `UPDATE learning_report SET delivery_status='injected', updated_at=now()
      WHERE id=$1 AND project_id=$2 AND delivery_status='eligible' RETURNING id`,
    [report_id, project_id],
  );
  return { ok: r.rowCount > 0, report_id };
}

/** Build + persist in one call. */
export async function buildAndPersistTaskReport({ project_id, task_id, event_id, report_version = 1, memory_outcome, skill_outcome } = {}) {
  const built = await buildTaskLearningReport({ project_id, task_id, event_id, report_version, memory_outcome, skill_outcome });
  if (!built.ok) return built;
  const saved = await persistLearningReport(built.report);
  return { ...saved, report: built.report };
}

export default { buildTaskLearningReport, renderLearningReportMarkdown, persistLearningReport,
  getLearningReport, getNextPromptLearningSummary, markSummaryInjected, buildAndPersistTaskReport };