// Phase B — multi-task session behavior. Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseB-multi-task.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, dg, tc;
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    dg = await import("../src/developmentGoal.js");
    tc = await import("../src/taskCompletion.js");
  }
  return { core, dg, tc };
}
const uniq = () => `pbm-${Date.now()}-${randomUUID().slice(0, 8)}`;

async function mkTask(project, taskKey) {
  const { dg } = await load();
  const r = await dg.recordTask({ project_id: project, task_key: taskKey, title: `task ${taskKey}` });
  return r.id;
}
async function mkVerification(project, runId, taskKey, verified = true) {
  const { core } = await load();
  const r = await core.dbQuery(
    `INSERT INTO workflow_verification (run_id, task_key, project_id, checks, verified, claims, evidence_refs)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7::jsonb) RETURNING id`,
    [runId, taskKey, project, JSON.stringify([{ name: "postcondition", pass: verified }]), verified, "[]", "[]"],
  );
  return r.rows[0].id;
}
async function statusOf(taskId) {
  return (await core.dbQuery("SELECT status FROM dev_task WHERE id=$1", [taskId])).rows[0].status;
}

test("B.M1 two tasks in one session complete independently", async () => {
  const { tc } = await load();
  const project = uniq();
  const session = uniq();
  const keyA = uniq(), keyB = uniq();
  const idA = await mkTask(project, keyA);
  const idB = await mkTask(project, keyB);
  const vA = await mkVerification(project, uniq(), keyA, true);
  const vB = await mkVerification(project, uniq(), keyB, true);
  const a = await tc.completeTask({ project_id: project, task_id: idA, task_key: keyA, session_id: session, evidence_refs: [{ type: "workflow_verification", id: vA }] });
  const b = await tc.completeTask({ project_id: project, task_id: idB, task_key: keyB, session_id: session, evidence_refs: [{ type: "workflow_verification", id: vB }] });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(await statusOf(idA), "completed");
  assert.equal(await statusOf(idB), "completed");
  const n = (await core.dbQuery("SELECT count(*)::int n FROM task_completion_event WHERE session_id=$1", [session])).rows[0].n;
  assert.equal(n, 2);
});

test("B.M2 evidence from Task A cannot complete Task B", async () => {
  const { tc } = await load();
  const project = uniq();
  const keyA = uniq(), keyB = uniq();
  const idA = await mkTask(project, keyA);
  const idB = await mkTask(project, keyB);
  const vA = await mkVerification(project, uniq(), keyA, true);
  const r = await tc.completeTask({ project_id: project, task_id: idB, task_key: keyB, evidence_refs: [{ type: "workflow_verification", id: vA }] });
  assert.equal(r.ok, false);
  assert.equal(await statusOf(idB), "not_started");
});

test("B.M3 cross-project task reference rejects", async () => {
  const { tc } = await load();
  const projectA = uniq(), projectB = uniq();
  const key = uniq();
  const idA = await mkTask(projectA, key);
  const vB = await mkVerification(projectB, uniq(), key, true);
  const r = await tc.completeTask({ project_id: projectA, task_id: idA, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vB }] });
  assert.equal(r.ok, false);
  assert.equal(await statusOf(idA), "not_started");
});

test("B.M4 one completed task does not complete a sibling", async () => {
  const { tc } = await load();
  const project = uniq();
  const keyA = uniq(), keyB = uniq();
  const idA = await mkTask(project, keyA);
  const idB = await mkTask(project, keyB);
  const vA = await mkVerification(project, uniq(), keyA, true);
  await tc.completeTask({ project_id: project, task_id: idA, task_key: keyA, evidence_refs: [{ type: "workflow_verification", id: vA }] });
  assert.equal(await statusOf(idA), "completed");
  assert.equal(await statusOf(idB), "not_started");
});

test("B.M5 session closure without an explicit event creates no success", async () => {
  const { core } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  // No completion call is made; a session ending is not a completion signal.
  const n = (await core.dbQuery("SELECT count(*)::int n FROM task_completion_event WHERE project_id=$1", [project])).rows[0].n;
  assert.equal(n, 0);
  const row = (await core.dbQuery("SELECT status FROM dev_task WHERE id=$1", [taskId])).rows[0];
  assert.equal(row.status, "not_started");
});

test("close pool", async () => {
  const { core } = await load();
  await core.close();
});