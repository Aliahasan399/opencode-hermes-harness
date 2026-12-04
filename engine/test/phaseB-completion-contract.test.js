// Phase B — evidence-gated task completion contract. Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseB-completion-contract.test.js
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
const uniq = () => `pb-${Date.now()}-${randomUUID().slice(0, 8)}`;

async function mkTask(project, taskKey, status = "not_started") {
  const { dg } = await load();
  const r = await dg.recordTask({ project_id: project, task_key: taskKey, title: `task ${taskKey}`, status });
  assert.equal(r.ok, true);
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

test("B.1 valid trusted evidence permits completion", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskKey = uniq();
  const taskId = await mkTask(project, taskKey);
  const vid = await mkVerification(project, uniq(), taskKey, true);
  const r = await tc.completeTask({
    project_id: project, task_id: taskId, task_key: taskKey,
    evidence_refs: [{ type: "workflow_verification", id: vid }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.task_status, "completed");
  assert.ok(r.event_id);
});

test("B.2 missing evidence rejects completion and preserves state", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await tc.completeTask({ project_id: project, task_id: taskId });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
  const row = (await core.dbQuery("SELECT status FROM dev_task WHERE id=$1", [taskId])).rows[0];
  assert.equal(row.status, "not_started");
});

test("B.3 malformed evidence reference rejects", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await tc.completeTask({ project_id: project, task_id: taskId, evidence_refs: ["nope"] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.4 model claim alone rejects", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await tc.completeTask({
    project_id: project, task_id: taskId,
    evidence_refs: [{ type: "model_claim", result: "All tests passed." }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.5 bare result text / unverified verification rejects", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskKey = uniq();
  const taskId = await mkTask(project, taskKey);
  const vid = await mkVerification(project, uniq(), taskKey, false);
  const r = await tc.completeTask({
    project_id: project, task_id: taskId,
    evidence_refs: [{ type: "workflow_verification", id: vid }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.6 caller-fabricated evidence object rejects", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await tc.completeTask({
    project_id: project, task_id: taskId,
    evidence_refs: [{ type: "workflow_verification", id: 999999999 }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.7 evidence from another project rejects", async () => {
  const { tc } = await load();
  const projectA = uniq();
  const projectB = uniq();
  const taskKey = uniq();
  const taskId = await mkTask(projectA, taskKey);
  const vid = await mkVerification(projectB, uniq(), taskKey, true);
  const r = await tc.completeTask({
    project_id: projectA, task_id: taskId,
    evidence_refs: [{ type: "workflow_verification", id: vid }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.8 evidence belonging to a different task rejects", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const vid = await mkVerification(project, uniq(), uniq(), true);
  const r = await tc.completeTask({
    project_id: project, task_id: taskId,
    evidence_refs: [{ type: "workflow_verification", id: vid }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("B.9 non-completed statuses transition without a success event", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  for (const status of ["failed", "abandoned", "in_progress"]) {
    const r = await tc.completeTask({ project_id: project, task_id: taskId, status });
    assert.equal(r.ok, true);
  }
  const row = (await core.dbQuery("SELECT status FROM dev_task WHERE id=$1", [taskId])).rows[0];
  assert.equal(row.status, "in_progress");
  const n = (await core.dbQuery("SELECT count(*)::int n FROM task_completion_event WHERE project_id=$1", [project])).rows[0].n;
  assert.equal(n, 0);
});

test("B.10 canonical gate still rejects completion without evidence", async () => {
  const { dg } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await dg.setTaskStatus({ id: taskId, project_id: project, status: "completed", evidence: [] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
});

test("close pool", async () => {
  const { core } = await load();
  await core.close();
});