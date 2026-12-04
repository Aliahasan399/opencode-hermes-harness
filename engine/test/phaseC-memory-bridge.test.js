// Phase C — learning-to-memory bridge. Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseC-memory-bridge.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, dg, tc, mb;
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    dg = await import("../src/developmentGoal.js");
    tc = await import("../src/taskCompletion.js");
    mb = await import("../src/memoryBridge.js");
  }
  return { core, dg, tc, mb };
}
const uniq = () => `pc-${Date.now()}-${randomUUID().slice(0, 8)}`;

async function mkTask(project, key) {
  return (await dg.recordTask({ project_id: project, task_key: key, title: `task ${key}` })).id;
}
async function mkVerification(project, runId, key, verified = true) {
  return (await core.dbQuery(
    `INSERT INTO workflow_verification (run_id, task_key, project_id, checks, verified, claims, evidence_refs)
     VALUES ($1,$2,$3,$4::jsonb,$5,'[]'::jsonb,'[]'::jsonb) RETURNING id`,
    [runId, key, project, JSON.stringify([{ name: "postcondition", pass: verified }]), verified],
  )).rows[0].id;
}
async function mkLearning(project, { confidence = 0.9, problem = "cache ttl wrong", approach = "set ttl to 600", outcome = "success", verification = "observed" } = {}) {
  const id = randomUUID();
  await core.dbQuery(
    `INSERT INTO learning_record (id, project_id, session_id, signature, category, problem, approach,
       outcome, verification, confidence, evidence, status)
     VALUES ($1,$2,$3,$4,'pattern',$5,$6,$7,$8,$9,$10::jsonb,'active')`,
    [id, project, `sess-${uniq()}`, `sig-${uniq()}`, problem, approach, outcome, verification, confidence,
      JSON.stringify([{ seq: 1, role: "TOOL", tool: "shell", excerpt: "1 passed" }])],
  );
  return (await core.dbQuery(
    `SELECT id, project_id, session_id, signature, category, problem, approach, outcome, verification, confidence, evidence
       FROM learning_record WHERE id=$1`, [id],
  )).rows[0];
}
async function memCount(project) {
  return (await core.dbQuery("SELECT count(*)::int n FROM memory WHERE project_id=$1", [project])).rows[0].n;
}
async function changeCount(project) {
  return (await core.dbQuery("SELECT count(*)::int n FROM learning_change WHERE project_id=$1", [project])).rows[0].n;
}

test("C.1 valid task completion automatically creates an unverified project memory", async () => {
  const { tc } = await load();
  const project = uniq();
  const key = uniq();
  const taskId = await mkTask(project, key);
  const vid = await mkVerification(project, uniq(), key, true);
  const r = await tc.completeTask({ project_id: project, task_id: taskId, task_key: key, evidence_refs: [{ type: "workflow_verification", id: vid }] });
  assert.equal(r.ok, true);
  assert.ok(r.memory, JSON.stringify(r));
  assert.ok(r.memory.processed >= 1, JSON.stringify(r.memory));
  const rows = (await core.dbQuery("SELECT verified, project_id FROM memory WHERE project_id=$1", [project])).rows;
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((m) => m.verified === false), "new memories must be unverified");
  assert.ok(await changeCount(project) >= 1);
});

test("C.2 confidence below 0.85 does not auto-create", async () => {
  const { mb } = await load();
  const project = uniq();
  const rec = await mkLearning(project, { confidence: 0.5 });
  const before = await memCount(project);
  const r = await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  assert.equal(r.ok, true);
  assert.equal(r.results[0].action, "defer");
  assert.equal(await memCount(project), before);
});

test("C.3 duplicate candidate is skipped", async () => {
  const { mb } = await load();
  const project = uniq();
  const content = "cache ttl wrong - set ttl to 600 - success";
  await core.saveMemory({ layer: "project", project_id: project, title: "duplicate target", content, source_kind: "observed", confidence: 0.9, verified: false });
  const rec = await mkLearning(project, { confidence: 0.95 });
  const before = await memCount(project);
  const r = await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  assert.equal(r.results[0].action, "skip_duplicate");
  assert.equal(await memCount(project), before);
});

test("C.4 conflicting candidate requires approval and does not overwrite", async () => {
  const { mb } = await load();
  const project = uniq();
  await core.saveMemory({ layer: "project", project_id: project, title: "redis cache", content: "Never use redis for caching", source_kind: "observed", confidence: 0.9, verified: false });
  const rec = await mkLearning(project, { problem: "caching choice", approach: "Always use redis for caching", outcome: "success" });
  const r = await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  assert.equal(r.results[0].status, "pending_approval");
  assert.equal(r.results[0].approval_required, true);
  const mem = (await core.dbQuery("SELECT content FROM memory WHERE project_id=$1", [project])).rows[0];
  assert.match(mem.content, /Never use redis/);
});

test("C.5 low-risk update preserves verification and versions history", async () => {
  const { mb } = await load();
  const project = uniq();
  const existing = await core.saveMemory({ layer: "project", project_id: project, title: "redis cache", content: "Use redis for caching", source_kind: "observed", confidence: 0.7, verified: false });
  const rec = await mkLearning(project, { problem: "redis cache", approach: "Use redis for caching with TTL 600", outcome: "success", confidence: 0.9 });
  const r = await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  assert.equal(r.results[0].action, "update");
  const mem = await core.getMemory(existing.id);
  assert.match(mem.content, /TTL 600/);
  assert.equal(mem.verified, false);
  assert.ok(mem.version >= 2);
});

test("C.6 material update to verified memory requires approval", async () => {
  const { mb } = await load();
  const project = uniq();
  const existing = await core.saveMemory({ layer: "project", project_id: project, title: "redis cache", content: "Use redis for caching", source_kind: "user", confidence: 0.9, verified: true });
  const rec = await mkLearning(project, { problem: "redis cache", approach: "Use redis for caching with TTL 600", outcome: "success" });
  const r = await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  assert.equal(r.results[0].status, "pending_approval");
  assert.equal(r.results[0].approval_required, true);
  const mem = await core.getMemory(existing.id);
  assert.equal(mem.content, "Use redis for caching");
});

test("C.7 missing evidence creates no event and no memory", async () => {
  const { tc } = await load();
  const project = uniq();
  const taskId = await mkTask(project, uniq());
  const r = await tc.completeTask({ project_id: project, task_id: taskId });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "insufficient_evidence");
  assert.equal(await memCount(project), 0);
});

test("C.8 bridge processing is idempotent", async () => {
  const { mb } = await load();
  const project = uniq();
  const rec = await mkLearning(project, { confidence: 0.95 });
  const a = await mb.proposeMemoryChanges({ project_id: project, task_id: "task-fixed", learning_records: [rec], dry_run: false });
  const before = await memCount(project);
  const b = await mb.proposeMemoryChanges({ project_id: project, task_id: "task-fixed", learning_records: [rec], dry_run: false });
  assert.equal(b.results[0].duplicate, true);
  assert.equal(await memCount(project), before);
});

test("C.9 new memory is retrievable only in its project", async () => {
  const { mb } = await load();
  const projectA = uniq();
  const projectB = uniq();
  const rec = await mkLearning(projectA, { problem: "unique searchable marker " + projectA, approach: "do the unique thing", outcome: "success", confidence: 0.95 });
  await mb.proposeMemoryChanges({ project_id: projectA, task_id: uniq(), learning_records: [rec], dry_run: false });
  const foundA = await core.searchMemory({ query: "unique searchable marker " + projectA, project_id: projectA, limit: 5 });
  const foundB = await core.searchMemory({ query: "unique searchable marker " + projectA, project_id: projectB, limit: 5 });
  assert.ok(foundA.length >= 1);
  assert.equal(foundB.length, 0);
});

test("C.10 secrets are redacted in memory and change ledger", async () => {
  const { mb } = await load();
  const project = uniq();
  const rec = await mkLearning(project, { problem: "DB_PASSWORD=supersecret123", approach: "use env var", outcome: "success", confidence: 0.95 });
  await mb.proposeMemoryChanges({ project_id: project, task_id: uniq(), learning_records: [rec], dry_run: false });
  const mem = (await core.dbQuery("SELECT content FROM memory WHERE project_id=$1", [project])).rows[0];
  const ch = (await core.dbQuery("SELECT evidence::text AS e FROM learning_change WHERE project_id=$1", [project])).rows[0];
  assert.doesNotMatch(mem.content, /supersecret123/);
  assert.doesNotMatch(ch.e, /supersecret123/);
});

test("close pool", async () => {
  const { core } = await load();
  await core.close();
});