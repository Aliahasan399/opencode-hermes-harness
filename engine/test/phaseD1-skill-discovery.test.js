// Phase D1 — read-only skill discovery tests. Isolated temp fixtures only.
// Run: node --test test/phaseD1-skill-discovery.test.js
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSkills } from "../src/skillEvolution.js";

const dirs = [];
function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "d1-disc-"));
  dirs.push(d);
  return d;
}
function write(root, rel, text) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
  return p;
}
after(() => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} });

test("D1.D1 project .opencode/skills root and directory skills", () => {
  const project = mkTmp();
  write(project, ".opencode/skills/review.md", "---\nname: Review\ndescription: Review code\n---\nBody");
  write(project, ".opencode/skills/git-release/SKILL.md", "---\nname: Git Release\ndescription: Release steps\n---\nBody");
  const r = discoverSkills({ project_dir: project, include_user: false });
  assert.equal(r.ok, true);
  const ids = r.skills.map((s) => s.id).sort();
  assert.deepEqual(ids, ["git-release", "review"]);
  assert.ok(r.skills.every((s) => s.scope === "project"));
  assert.ok(r.skills.every((s) => s.host_compatible));
});

test("D1.D2 compatibility location scope", () => {
  const project = mkTmp();
  write(project, ".claude/skills/compat.md", "---\nname: Compat\ndescription: Compat skill\n---\nBody");
  const r = discoverSkills({ project_dir: project, include_user: false });
  const s = r.skills.find((x) => x.id === "compat");
  assert.ok(s);
  assert.equal(s.scope, "compatibility");
});

test("D1.D3 configured local source is discovered as configured", () => {
  const project = mkTmp();
  write(project, "opencode.json", JSON.stringify({ skills: ["./team-skills"] }));
  write(project, "team-skills/team.md", "---\nname: Team\ndescription: Team skill\n---\nBody");
  const r = discoverSkills({ project_dir: project, include_user: false });
  const s = r.skills.find((x) => x.id === "team");
  assert.ok(s);
  assert.equal(s.scope, "configured");
});

test("D1.D4 duplicate skill IDs are reported, not silently overridden", () => {
  const project = mkTmp();
  write(project, ".opencode/skills/dup.md", "---\nname: Dup\ndescription: One\n---\nBody");
  write(project, ".claude/skills/dup.md", "---\nname: Dup\ndescription: Two\n---\nBody");
  const r = discoverSkills({ project_dir: project, include_user: false });
  assert.ok(r.duplicates.length >= 1);
  assert.ok(r.skills.some((s) => s.discovery_status === "duplicate_id"));
});

test("D1.D5 malformed frontmatter and oversized files are identified", () => {
  const project = mkTmp();
  write(project, ".opencode/skills/nofm.md", "no frontmatter here");
  const big = "---\nname: Big\ndescription: Big\n---\n" + "x".repeat(1024 * 1024 + 10);
  write(project, ".opencode/skills/big.md", big);
  const r = discoverSkills({ project_dir: project, include_user: false });
  const nofm = r.skills.find((s) => s.id === "nofm");
  const bigS = r.skills.find((s) => s.id === "big");
  assert.equal(nofm.frontmatter_ok, false);
  assert.equal(nofm.host_compatible, false);
  assert.equal(bigS.oversized, true);
});

test("D1.D6 discovery is read-only and does not modify files", () => {
  const project = mkTmp();
  const f = write(project, ".opencode/skills/stable.md", "---\nname: Stable\ndescription: Stable\n---\nBody");
  const before = fs.readFileSync(f);
  discoverSkills({ project_dir: project, include_user: false, hash: true });
  assert.deepEqual(fs.readFileSync(f), before);
});

test("D1.D7 missing roots are reported without throwing", () => {
  const project = mkTmp();
  const r = discoverSkills({ project_dir: project, include_user: false });
  assert.equal(r.ok, true);
  assert.ok(r.roots.some((x) => x.status === "missing"));
});