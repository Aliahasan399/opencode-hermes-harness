// Phase E — learning report generation, accuracy, idempotency, delivery, isolation.
// Isolated temp report dir + test DB registry.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseE-learning-report.test.js
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "phaseE-reports-"));
process.env.HARNESS_LEARNING_REPORT_DIR = reportDir;

let core, dg, tc, lr;
const dirs = [];
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    dg = await import("../src/developmentGoal.js");
    tc = await import("../src/taskCompletion.js");
    lr = await import("../src/learningReport.js");
  }
  return { core, dg, tc, lr };
}
function mkProject() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "phaseE-proj-")); dirs.push(d); return d; }
const uniq = () => `pe-${Date.now()}-${randomUUID().slice(0, 8)}`;
async function mkTask(project, key) { return (await dg.recordTask({ project_id: project, task_key: key, title: "task" })).id; }
async function mkVerification(project, key) {
  return (await core.dbQuery(
    `INSERT INTO workflow_verification (run_id, task_key, project_id, checks, verified, claims, evidence_refs)
     VALUES ($1,$2,$3,$4::jsonb,true,'[]'::jsonb,'[]'::jsonb) RETURNING id`,
    [uniq(), key, project, JSON.stringify([{ name: "postcondition", pass: true }])],
  )).rows[0].id;
}
async function mkEvent(project, taskId, status = "completed") {
  const id = randomUUID();
  await core.dbQuery(
    `INSERT INTO task_completion_event (id, task_id, project_id, task_status, completion_evidence, completion_source, idempotency_key)
     VALUES ($1,$2,$3,$4,'[]'::jsonb,'workflow_verification',$5)`,
    [id, taskId, project, status, `evt-${uniq()}`],
  );
  return id;
}
async function mkLearningChange(project, taskId, eventId, action, status, reason) {
  const recordId = randomUUID();
  await core.dbQuery(
    `INSERT INTO learning_record (id, project_id, session_id, signature, category, problem, approach, outcome, verification, confidence, evidence, status)
     VALUES ($1,$2,$3,$4,'pattern','p','a','success','observed',0.9,'[]'::jsonb,'active')`,
    [recordId, project, `s-${uniq()}`, `sig-${uniq()}`],
  );
  await core.dbQuery(
    `INSERT INTO learning_change (id, project_id, task_id, task_completion_event_id, learning_record_id,
       subject_type, subject_id, change_type, action, status, reason, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,'memory',$6,'memory',$7,$8,$9,$10)`,
    [randomUUID(), project, taskId, eventId, recordId, randomUUID(), action, status, reason, `lc-${uniq()}`],
  );
}
async function mkSkillChange(project, taskId, eventId, action, status, reason) {
  await core.dbQuery(
    `INSERT INTO skill_change (id, project_id, task_id, task_completion_event_id, skill_id, scope, action, status, reason, idempotency_key)
     VALUES ($1,$2,$3,$4,'demo-skill','project',$5,$6,$7,$8)`,
    [randomUUID(), project, taskId, eventId, action, status, reason, `sc-${uniq()}`],
  );
}
after(async () => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch {} try { await core?.close(); } catch {} });

test("E.1 valid completion produces files, registry and JSON/Markdown", async () => {
  const { tc, lr } = await load();
  const project = mkProject();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, key);
  const done = await tc.completeTask({ project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(done.report?.ok, JSON.stringify(done.report));
  const got = await lr.getLearningReport({ project_id: project, task_id: taskId });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.ok(fs.existsSync(got.json_path) && fs.existsSync(got.md_path));
  assert.ok(got.report.schema_version === 1);
});

test("E.2 no-change task reports complete with no changes", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  const built = await lr.buildTaskLearningReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  assert.equal(built.ok, true);
  assert.equal(built.report.status, "complete");
  assert.equal(built.report.summary.counts.memory_created, 0);
  assert.equal(built.report.summary.counts.skill_created, 0);
});

test("E.3 memory and skill outcomes are independently represented", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  await mkLearningChange(project, taskId, eventId, "create", "applied", "new memory");
  await mkLearningChange(project, taskId, eventId, "update", "pending_approval", "conflict");
  await mkSkillChange(project, taskId, eventId, "create", "failed", "write failed");
  const built = await lr.buildTaskLearningReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: false } });
  assert.equal(built.report.memory.created.length, 1);
  assert.equal(built.report.memory.pending_approval.length, 1);
  assert.equal(built.report.skills.failed.length, 1);
  assert.equal(built.report.status, "failed");
});

test("E.4 report persistence is idempotent", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  const a = await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  const b = await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  assert.equal(a.ok, true);
  assert.equal(b.duplicate, true);
  const n = (await core.dbQuery("SELECT count(*)::int n FROM learning_report WHERE project_id=$1", [project])).rows[0].n;
  assert.equal(n, 1);
});

test("E.5 next-prompt summary is delivered once and scoped", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  const s1 = await lr.getNextPromptLearningSummary({ project_id: project });
  assert.ok(s1.summary.length > 0);
  assert.ok(s1.report_id);
  const ack = await lr.markSummaryInjected({ project_id: project, report_id: s1.report_id });
  assert.equal(ack.ok, true);
  const s2 = await lr.getNextPromptLearningSummary({ project_id: project });
  assert.equal(s2.report_id, null);
  const other = await lr.getNextPromptLearningSummary({ project_id: mkProject() });
  assert.equal(other.report_id, null);
});

test("E.6 cross-project report access is denied", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  const r = await lr.getLearningReport({ project_id: mkProject(), task_id: taskId });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "report_not_found");
});

test("E.7 CLI retrieval works", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  const r = spawnSync(process.execPath, [path.resolve("src/cli.js"), "learning-report", "--project", project, "--task", taskId, "--json"], {
    cwd: process.cwd(), env: { ...process.env }, encoding: "utf8", timeout: 120000,
  });
  const json = JSON.parse(String(r.stdout).trim().split("\n").pop() || "{}");
  assert.equal(json.ok, true, r.stderr);
  assert.ok(json.report.report_id);
});

test("E.8 corrupted report is detected", async () => {
  const { lr } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = await mkEvent(project, taskId);
  const saved = await lr.buildAndPersistTaskReport({ project_id: project, task_id: taskId, event_id: eventId, memory_outcome: { ok: true }, skill_outcome: { ok: true } });
  fs.appendFileSync(saved.json_path, " ");
  const r = await lr.getLearningReport({ project_id: project, report_id: saved.report_id });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "report_corrupted");
});