// Phase D2 — skill creation tests. Isolated temp projects + test DB ledger.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseD2-skill-creation.test.js
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, se;
const dirs = [];
async function load() {
  if (!core) { core = await import("../src/core.js"); se = await import("../src/skillEvolution.js"); }
  return { core, se };
}
function mkProject() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "d2-create-")); dirs.push(d); return d; }
const uniq = () => `d2c-${Date.now()}-${randomUUID().slice(0, 8)}`;
async function mkLearning(project, over = {}) {
  const id = randomUUID();
  await core.dbQuery(
    `INSERT INTO learning_record (id, project_id, session_id, signature, category, problem, approach,
       outcome, verification, confidence, evidence, status)
     VALUES ($1,$2,$3,$4,'pattern',$5,$6,'success','observed',$7,$8::jsonb,'active')`,
    [id, project, `sess-${uniq()}`, `sig-${uniq()}`, over.problem || "zephyr calibration procedure",
      over.approach || "how to perform zephyr calibration: 1. align flux 2. verify output",
      over.confidence ?? 0.95, JSON.stringify([{ seq: 1, role: "TOOL", excerpt: "zephyr verified" }])],
  );
  return (await core.dbQuery(`SELECT * FROM learning_record WHERE id=$1`, [id])).rows[0];
}
after(async () => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} try { await core?.close(); } catch {} });

test("D2.C1 valid new candidate creates one project skill", async () => {
  const { se } = await load();
  const project = mkProject();
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, task_id: uniq(), learning_record: rec, dry_run: false });
  assert.equal(p.action, "create", JSON.stringify(p));
  assert.equal(p.status, "proposed");
  const a = await se.applySkillChange(p.change_id);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.status, "validated");
  assert.ok(fs.existsSync(a.skill_path));
  const v = se.validateSkillFile(a.skill_path);
  assert.ok(["valid", "warning"].includes(v.result));
});

test("D2.C2 memory fact never creates a skill", async () => {
  const { se } = await load();
  const project = mkProject();
  const rec = await mkLearning(project, { problem: "redis maxmemory policy is allkeys-lru", approach: "set maxmemory-policy allkeys-lru" });
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  assert.equal(p.status, "skipped");
  assert.equal(p.action, "skip");
});

test("D2.C3 low-confidence candidate creates no skill", async () => {
  const { se } = await load();
  const project = mkProject();
  const rec = await mkLearning(project, { confidence: 0.2 });
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  assert.equal(p.status, "skipped");
});

test("D2.C4 sensitive candidate is blocked before write", async () => {
  const { se } = await load();
  const project = mkProject();
  const rec = await mkLearning(project, { problem: "zephyr procedure", approach: "DB_PASSWORD=supersecret123 then run" });
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  const a = await se.applySkillChange(p.change_id);
  assert.equal(a.ok, false);
  assert.equal(a.reason, "validation_failed");
});

test("D2.C5 user-level match requires approval and writes nothing", async () => {
  const { se } = await load();
  const project = mkProject();
  const rec = await mkLearning(project, { problem: "accessibility audit procedure", approach: "how to audit accessibility: 1. check contrast 2. verify focus states and keyboard navigation and ARIA labels" });
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  assert.equal(p.status, "pending_approval");
  assert.equal(p.approval_required, true);
  const a = await se.applySkillChange(p.change_id);
  assert.equal(a.ok, false);
  assert.equal(a.reason, "user_or_global_scope_blocked");
});