// Phase D2 — update, backup and rollback tests. Isolated temp projects + test DB.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseD2-skill-update.test.js
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, se;
const dirs = [];
async function load() { if (!core) { core = await import("../src/core.js"); se = await import("../src/skillEvolution.js"); } return { core, se }; }
function mkProject() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "d2-upd-")); dirs.push(d); return d; }
const uniq = () => `d2u-${Date.now()}-${randomUUID().slice(0, 8)}`;
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
function writeSkill(project, id, desc, body) {
  const p = path.join(project, ".opencode", "skills", id, "SKILL.md");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `---\nname: ${id}\ndescription: ${desc}\n---\n${body}`, "utf8");
  return p;
}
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

test("D2.U1 low-risk project skill update creates backup and preserves original", async () => {
  const { se } = await load();
  const project = mkProject();
  const target = writeSkill(project, "zephyr-calibration", "zephyr calibration flux alignment", "Existing steps");
  const originalHash = sha(target);
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  assert.equal(p.action, "update", JSON.stringify(p));
  const a = await se.applySkillChange(p.change_id);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.ok(a.backup_path && fs.existsSync(a.backup_path));
  assert.equal(sha(a.backup_path), originalHash);
  const text = fs.readFileSync(target, "utf8");
  assert.match(text, /# Verified improvement/);
  assert.match(text, /Existing steps/);
});

test("D2.U2 stale proposal cannot overwrite a newer file", async () => {
  const { se } = await load();
  const project = mkProject();
  const target = writeSkill(project, "zephyr-calibration", "zephyr calibration flux alignment", "Existing steps");
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  fs.writeFileSync(target, "---\nname: zephyr-calibration\ndescription: changed\n---\nNewer content", "utf8");
  const a = await se.applySkillChange(p.change_id);
  assert.equal(a.ok, false);
  assert.equal(a.reason, "stale_proposal_file_changed");
});

test("D2.U3 rollback restores exact original hash", async () => {
  const { se } = await load();
  const project = mkProject();
  const target = writeSkill(project, "zephyr-calibration", "zephyr calibration flux alignment", "Existing steps");
  const originalHash = sha(target);
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  await se.applySkillChange(p.change_id);
  const r = await se.rollbackSkill(p.change_id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(sha(target), originalHash);
});

test("D2.U4 rollback refuses when current file changed after apply", async () => {
  const { se } = await load();
  const project = mkProject();
  const target = writeSkill(project, "zephyr-calibration", "zephyr calibration flux alignment", "Existing steps");
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  await se.applySkillChange(p.change_id);
  fs.writeFileSync(target, "---\nname: zephyr-calibration\ndescription: x\n---\nExternal change", "utf8");
  const r = await se.rollbackSkill(p.change_id);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "current_file_changed");
});

test("D2.U5 invalid backup blocks rollback", async () => {
  const { se } = await load();
  const project = mkProject();
  writeSkill(project, "zephyr-calibration", "zephyr calibration flux alignment", "Existing steps");
  const rec = await mkLearning(project);
  const p = await se.proposeSkillChange({ project_id: project, project_dir: project, learning_record: rec, dry_run: false });
  const a = await se.applySkillChange(p.change_id);
  fs.rmSync(a.backup_path, { force: true });
  const r = await se.rollbackSkill(p.change_id);
  assert.equal(r.ok, false);
  assert.ok(["no_backup", "rollback_failed", "backup_hash_mismatch"].includes(r.reason));
});