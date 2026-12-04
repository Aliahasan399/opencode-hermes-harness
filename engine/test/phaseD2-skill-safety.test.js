// Phase D2 — safety and task-integration tests. Isolated temp projects + test DB.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseD2-skill-safety.test.js
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, dg, tc, se;
const dirs = [];
async function load() { if (!core) { core = await import("../src/core.js"); dg = await import("../src/developmentGoal.js"); tc = await import("../src/taskCompletion.js"); se = await import("../src/skillEvolution.js"); } return { core, dg, tc, se }; }
function mkProject() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "d2-safe-")); dirs.push(d); return d; }
const uniq = () => `d2s-${Date.now()}-${randomUUID().slice(0, 8)}`;
async function mkTask(project, key) { return (await dg.recordTask({ project_id: project, task_key: key, title: "task" })).id; }
async function mkVerification(project, key) {
  return (await core.dbQuery(
    `INSERT INTO workflow_verification (run_id, task_key, project_id, checks, verified, claims, evidence_refs)
     VALUES ($1,$2,$3,$4::jsonb,true,'[]'::jsonb,'[]'::jsonb) RETURNING id`,
    [uniq(), key, project, JSON.stringify([{ name: "postcondition", pass: true }])],
  )).rows[0].id;
}
async function mkProcedure(project) {
  const id = randomUUID();
  await core.dbQuery(
    `INSERT INTO learning_record (id, project_id, session_id, signature, category, problem, approach,
       outcome, verification, confidence, evidence, status)
     VALUES ($1,$2,$3,$4,'pattern','zephyr calibration procedure','how to perform zephyr calibration: 1. align flux 2. verify output',
       'success','observed',0.95,$5::jsonb,'active')`,
    [id, project, `sess-${uniq()}`, `sig-${uniq()}`, JSON.stringify([{ seq: 1, role: "TOOL", excerpt: "zephyr verified" }])],
  );
  return id;
}
async function linkLearning(project, taskId, eventId, recordId) {
  await core.dbQuery(
    `INSERT INTO learning_change (id, project_id, task_id, task_completion_event_id, learning_record_id,
       subject_type, change_type, action, status, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,'memory','create','create','applied',$6)`,
    [randomUUID(), project, taskId, eventId, recordId, `link-${uniq()}`],
  );
}
after(async () => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} try { await core?.close(); } catch {} });

test("D2.S1 successful event + Phase C record triggers one skill creation", async () => {
  const { tc, se } = await load();
  const project = mkProject();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, key);
  const done = await tc.completeTask({ project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  assert.equal(done.ok, true);
  const recordId = await mkProcedure(project);
  await linkLearning(project, taskId, done.event_id, recordId);
  const r = await se.runTaskSkillEvolution({ event_id: done.event_id, project_id: project, project_dir: project });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.created >= 1, JSON.stringify(r));
  const again = await se.runTaskSkillEvolution({ event_id: done.event_id, project_id: project, project_dir: project });
  assert.equal(again.created, 0, JSON.stringify(again));
});

test("D2.S2 failed event cannot trigger skill creation", async () => {
  const { core, se } = await load();
  const project = mkProject();
  const taskId = await mkTask(project, uniq());
  const eventId = randomUUID();
  await core.dbQuery(
    `INSERT INTO task_completion_event (id, task_id, project_id, task_status, completion_evidence, completion_source, idempotency_key)
     VALUES ($1,$2,$3,'failed','[]'::jsonb,'workflow_verification',$4)`,
    [eventId, taskId, project, `failed-${uniq()}`],
  );
  const r = await se.runTaskSkillEvolution({ event_id: eventId, project_id: project, project_dir: project });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not_successful");
});

test("D2.S3 path traversal target is rejected", async () => {
  const { core, se } = await load();
  const project = mkProject();
  const rec = await mkProcedure(project);
  const id = randomUUID();
  await core.dbQuery(
    `INSERT INTO skill_change (id, project_id, learning_record_id, skill_id, scope, action, status, skill_path, idempotency_key)
     VALUES ($1,$2,$3,'escape','project','create','proposed',$4,$5)`,
    [id, project, rec, path.join(os.tmpdir(), "outside", "SKILL.md"), `trav-${uniq()}`],
  );
  const r = await se.applySkillChange(id);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid_skill_path");
});

test("D2.S4 real user skill root is not modified", async () => {
  const root = path.join(os.homedir(), ".config", "opencode", "skills");
  const before = (fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).length);
  const project = mkProject();
  const rec = await mkProcedure(project);
  await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  const after = (fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).length);
  assert.equal(after, before);
});