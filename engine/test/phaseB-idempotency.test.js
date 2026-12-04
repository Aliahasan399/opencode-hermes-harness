// Phase B — idempotency, atomicity and agentCoordination integration.
// Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseB-idempotency.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, dg, tc, ac;
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    dg = await import("../src/developmentGoal.js");
    tc = await import("../src/taskCompletion.js");
    ac = await import("../src/agentCoordination.js");
  }
  return { core, dg, tc, ac };
}
const uniq = () => `pbi-${Date.now()}-${randomUUID().slice(0, 8)}`;

async function mkTask(project, taskKey) {
  const { dg } = await load();
  return (await dg.recordTask({ project_id: project, task_key: taskKey, title: `task ${taskKey}` })).id;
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
async function mkPlanTask(project, taskKey) {
  const { core } = await load();
  const planId = `plan-${uniq()}`;
  await core.dbQuery(
    `INSERT INTO agent_plan (id, project_id, request, status) VALUES ($1,$2,'fixture','planned')`,
    [planId, project],
  );
  const taskId = randomUUID();
  await core.dbQuery(
    `INSERT INTO dev_task (id, project_id, plan_id, task_key, title, status)
     VALUES ($1,$2,$3,$4,'fixture task','not_started')`,
    [taskId, project, planId, taskKey],
  );
  return { planId, taskId };
}
async function statusOf(taskId) {
  return (await core.dbQuery("SELECT status FROM dev_task WHERE id=$1", [taskId])).rows[0].status;
}
async function eventCount(project) {
  return (await core.dbQuery("SELECT count(*)::int n FROM task_completion_event WHERE project_id=$1", [project])).rows[0].n;
}

test("B.I1 explicit idempotency key creates one event", async () => {
  const { tc } = await load();
  const project = uniq();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, uniq(), key, true);
  const args = { project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }], idempotency_key: `idem-${uniq()}` };
  const a = await tc.completeTask(args);
  const b = await tc.completeTask(args);
  assert.equal(a.ok, true);
  assert.equal(b.duplicate, true);
  assert.equal(await eventCount(project), 1);
});

test("B.I2 derived idempotency key deduplicates identical evidence", async () => {
  const { tc } = await load();
  const project = uniq();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, uniq(), key, true);
  const args = { project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }] };
  await tc.completeTask(args);
  const b = await tc.completeTask(args);
  assert.equal(b.duplicate, true);
  assert.equal(await eventCount(project), 1);
});

test("B.I3 concurrent completion yields one event", async () => {
  const { tc } = await load();
  const project = uniq();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, uniq(), key, true);
  const args = { project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }] };
  const [a, b] = await Promise.all([tc.completeTask(args), tc.completeTask(args)]);
  const oks = [a, b].filter((r) => r.ok);
  assert.equal(oks.length, 2);
  assert.equal([a, b].filter((r) => r.duplicate).length, 1);
  assert.equal(await eventCount(project), 1);
});

test("B.I4 event metadata is associated with task, project and session", async () => {
  const { tc } = await load();
  const project = uniq();
  const session = uniq();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, uniq(), key, true);
  const r = await tc.completeTask({ project_id: project, task_id: taskId, task_key: key, session_id: session, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  const row = (await core.dbQuery(
    "SELECT task_id, project_id, session_id, task_status, completion_source FROM task_completion_event WHERE id=$1",
    [r.event_id],
  )).rows[0];
  assert.equal(row.task_id, taskId);
  assert.equal(row.project_id, project);
  assert.equal(row.session_id, session);
  assert.equal(row.task_status, "completed");
  assert.equal(row.completion_source, "workflow_verification");
});

test("B.A1 agentCoordination.completeTask cannot bypass the gate", async () => {
  const { ac } = await load();
  const project = uniq();
  const key = uniq();
  const { planId, taskId } = await mkPlanTask(project, key);
  const claim = await ac.claimTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a" });
  assert.equal(claim.ok, true);
  const r = await ac.completeTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a", result: { summary: "done" } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
  assert.equal(await statusOf(taskId), "in_progress");
  assert.equal(await eventCount(project), 0);
});

test("B.A2 agentCoordination.completeTask succeeds only with trusted evidence", async () => {
  const { ac } = await load();
  const project = uniq();
  const key = uniq();
  const { planId, taskId } = await mkPlanTask(project, key);
  await ac.claimTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a" });
  const vid = await mkVerification(project, uniq(), key, true);
  const r = await ac.completeTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a", result: { summary: "done" }, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  assert.equal(r.ok, true);
  assert.ok(r.event_id);
  assert.equal(await statusOf(taskId), "completed");
  assert.equal(await eventCount(project), 1);
});

test("B.A3 agent execution is marked done in the same transaction", async () => {
  const { ac } = await load();
  const project = uniq();
  const key = uniq();
  const { planId, taskId } = await mkPlanTask(project, key);
  const claim = await ac.claimTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a" });
  const vid = await mkVerification(project, uniq(), key, true);
  await ac.completeTask({ project_id: project, plan_id: planId, task_id: taskId, agent: "agent-a", result: { summary: "done" }, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  const ex = (await core.dbQuery("SELECT status FROM agent_execution WHERE id=$1", [claim.execution_id])).rows[0];
  assert.equal(ex.status, "done");
});

test("close pool", async () => {
  const { core } = await load();
  await core.close();
});