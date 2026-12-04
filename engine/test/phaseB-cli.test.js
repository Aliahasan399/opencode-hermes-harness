// Phase B — task-complete CLI contract. Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseB-cli.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, dg;
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    dg = await import("../src/developmentGoal.js");
  }
  return { core, dg };
}
const uniq = () => `pbcli-${Date.now()}-${randomUUID().slice(0, 8)}`;

function runCli(args) {
  const cli = path.resolve("src/cli.js");
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd: process.cwd(),
    env: { ...process.env },
    encoding: "utf8",
    timeout: 120000,
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "").trim().split("\n").pop() || "{}"); } catch { /* keep null */ }
  return { status: r.status, json, stderr: r.stderr };
}

test("B.CLI1 valid evidence completes through the CLI", async () => {
  const { core, dg } = await load();
  const project = uniq();
  const key = uniq();
  const taskId = (await dg.recordTask({ project_id: project, task_key: key, title: "cli task" })).id;
  const vid = (await core.dbQuery(
    `INSERT INTO workflow_verification (run_id, task_key, project_id, checks, verified, claims, evidence_refs)
     VALUES ($1,$2,$3,$4::jsonb,true,'[]'::jsonb,'[]'::jsonb) RETURNING id`,
    [uniq(), key, project, JSON.stringify([{ name: "postcondition", pass: true }])],
  )).rows[0].id;
  const idem = `idem-${uniq()}`;
  const args = ["task-complete", "--project", project, "--task", taskId, "--task-key", key,
    "--evidence-refs", JSON.stringify([{ type: "workflow_verification", id: vid }]),
    "--idempotency-key", idem];
  const a = runCli(args);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.json.ok, true, JSON.stringify(a.json));
  assert.ok(a.json.event_id);
  const b = runCli(args);
  assert.equal(b.json.duplicate, true, JSON.stringify(b.json));
  const n = (await core.dbQuery("SELECT count(*)::int n FROM task_completion_event WHERE project_id=$1", [project])).rows[0].n;
  assert.equal(n, 1);
});

test("B.CLI2 missing evidence is rejected by the CLI", async () => {
  const { dg } = await load();
  const project = uniq();
  const taskId = (await dg.recordTask({ project_id: project, task_key: uniq(), title: "cli task" })).id;
  const r = runCli(["task-complete", "--project", project, "--task", taskId]);
  assert.equal(r.json.ok, false, JSON.stringify(r.json));
  assert.equal(r.json.reason, "insufficient_evidence");
});

test("close pool", async () => {
  const { core } = await load();
  await core.close();
});