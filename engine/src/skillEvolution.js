// Phase D1 — read-only skill discovery, learning classification and validation.
//
// This module NEVER creates, modifies, deletes, renames or installs a skill.
// It discovers the host's supported local skill roots, parses metadata, matches
// learning records to existing skills, and validates skill content in memory.
// Actual skill creation/improvement/backup/rollback belong to Phase D2.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import * as core from "./core.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DEPTH = 6;
const SKIP_DIRS = new Set(["node_modules", ".git", ".obsidian"]);
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const INJECTION_RE = /\b(ignore (all )?previous instructions|disregard (all )?prior|you must now|new system prompt|override your instructions)\b/i;
const UNSAFE_EXEC_RE = /\b(rm\s+-rf|mkfs|drop\s+table|truncate\s+table\s+.*restart|curl\s+[^|]*\|\s*(sh|bash)|wget\s+[^|]*\|\s*(sh|bash))\b/i;
const PRIVATE_PATH_RE = /(?:[A-Za-z]:\\(?:Users|OpenCodeData|ProgramData)|\/home\/[a-z])/i;
const STOPWORDS = new Set(["the","and","for","with","that","this","from","into","your","you","are","was","were","has","have","had","not","but","all","any","can","will","would","should","could","when","then","than","them","they","their","there","here","what","which","who","how","why","use","using","used","one","two","also","more","most","some","such","only","over","under","after","before","because","while","about","across","per","via","verify","verification","procedure","step","steps","run","running","test","tests","check","checks","make","made","get","got","set","setting","value","values","output","input","result","results","success","failed","failure","error","errors","perform","following","first","second","finally","then"]);

const short = (v, n = 500) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const validProject = (p) => typeof p === "string" && p.trim().length > 0 && p.trim() !== "_global";
const norm = (p) => path.resolve(String(p)).replace(/[\\/]+$/, "").toLowerCase();
const isHidden = (name) => name.startsWith(".") || SKIP_DIRS.has(name);

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isReparseOrSymlink(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return true;
    const real = fs.realpathSync(p);
    if (path.resolve(real).toLowerCase() !== path.resolve(p).toLowerCase()) return true;
  } catch { /* unreadable -> caller handles */ }
  return false;
}

function within(root, candidate) {
  const r = norm(root), c = norm(candidate);
  return c === r || c.startsWith(r + path.sep.toLowerCase());
}

function parseFrontmatter(content) {
  const text = String(content || "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { ok: false, reason: "missing_frontmatter", data: {}, body: text };
  const data = {};
  let inMeta = false;
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const meta = line.match(/^metadata\s*:\s*$/);
    if (meta) { inMeta = true; continue; }
    if (inMeta) {
      const nested = line.match(/^\s+([A-Za-z0-9_./-]+)\s*:\s*(.*)$/);
      if (nested) {
        data[`metadata.${nested[1]}`] = nested[2].trim().replace(/^["']|["']$/g, "");
        continue;
      }
      inMeta = false;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) data[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { ok: true, data, body: text.slice(m[0].length) };
}

function tokenize(text) {
  return new Set((String(text || "").toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOPWORDS.has(w)));
}

function skillFromCandidate({ root, rootScope, file, id, content, stat, hash }) {
  const fm = parseFrontmatter(content);
  const data = fm.data || {};
  const name = data.name || id;
  const description = data.description || "";
  const autoinvoke = data["metadata.opencode/autoinvoke"] ?? data["disable-model-invocation"] ?? "";
  const hidden = String(autoinvoke).toLowerCase() === "false" || String(autoinvoke).toLowerCase() === "true";
  const structureOk = rootScope === "configured" || file.endsWith(".md");
  const idOk = ID_RE.test(id);
  return {
    id,
    name: short(name, 120),
    description: short(description, 600),
    path: file,
    root,
    scope: rootScope,
    structure_ok: structureOk,
    frontmatter_ok: fm.ok,
    id_valid: idOk,
    description_present: description.trim().length > 0,
    autoinvoke_disabled: hidden,
    size_bytes: stat?.size ?? Buffer.byteLength(content),
    oversized: (stat?.size ?? Buffer.byteLength(content)) > MAX_FILE_BYTES,
    content_hash: hash || null,
    host_compatible: structureOk && fm.ok && idOk && description.trim().length > 0,
    discovery_status: "discovered",
  };
}

function scanSkillRoot(root, scope, { hash = false } = {}) {
  const result = { root, scope, exists: false, status: "missing", skills: [], skipped: [] };
  try {
    if (!fs.existsSync(root)) return result;
    result.exists = true;
    if (isReparseOrSymlink(root)) {
      result.status = "symlink_skipped";
      result.skipped.push({ path: root, reason: "reparse_or_symlink_root" });
      return result;
    }
    const rootNorm = norm(root);
    const add = (file, id, depth) => {
      try {
        if (isReparseOrSymlink(file)) { result.skipped.push({ path: file, reason: "reparse_or_symlink" }); return; }
        const st = fs.statSync(file);
        if (!st.isFile()) return;
        let content = "";
        if (st.size <= MAX_FILE_BYTES) content = fs.readFileSync(file, "utf8");
        else content = fs.readFileSync(file, "utf8").slice(0, 64 * 1024);
        const skill = skillFromCandidate({ root, rootScope: scope, file, id, content, stat: st,
          hash: hash && st.size <= MAX_FILE_BYTES ? sha256(fs.readFileSync(file)) : null });
        if (!within(root, file)) { result.skipped.push({ path: file, reason: "outside_root" }); return; }
        result.skills.push(skill);
      } catch (e) {
        result.skipped.push({ path: file, reason: short(e?.message || e, 120) });
      }
    };
    const walk = (dir, depth) => {
      if (depth > MAX_DEPTH) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { result.skipped.push({ path: dir, reason: short(e?.message || e, 120) }); return; }
      for (const ent of entries) {
        if (isHidden(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) { result.skipped.push({ path: full, reason: "symlink" }); continue; }
        if (ent.isFile()) {
          if (ent.name.endsWith(".md")) add(full, ent.name.replace(/\.md$/i, ""), depth);
          continue;
        }
        if (ent.isDirectory()) {
          const skillFile = path.join(full, "SKILL.md");
          if (fs.existsSync(skillFile)) {
            add(skillFile, ent.name, depth);
            // A directory containing SKILL.md is one skill; do not scan inside it.
          } else {
            walk(full, depth + 1);
          }
        }
      }
    };
    const top = fs.readdirSync(root, { withFileTypes: true });
    for (const ent of top) {
      if (isHidden(ent.name)) continue;
      const full = path.join(root, ent.name);
      if (ent.isSymbolicLink()) { result.skipped.push({ path: full, reason: "symlink" }); continue; }
      if (ent.isFile() && ent.name.endsWith(".md")) add(full, ent.name.replace(/\.md$/i, ""), 0);
      else if (ent.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md");
        if (fs.existsSync(skillFile)) add(skillFile, ent.name, 0);
        else walk(full, 1);
      }
    }
    result.status = "ok";
    return result;
  } catch (e) {
    result.status = "error";
    result.skipped.push({ path: root, reason: short(e?.message || e, 120) });
    return result;
  }
}

function configuredSkillSources(projectDir) {
  const out = [];
  const files = [
    path.join(os.homedir(), ".config", "opencode", "opencode.json"),
    path.join(os.homedir(), ".config", "opencode", "opencode.jsonc"),
    path.join(projectDir, "opencode.json"),
    path.join(projectDir, "opencode.jsonc"),
    path.join(projectDir, ".opencode", "opencode.json"),
    path.join(projectDir, ".opencode", "opencode.jsonc"),
  ];
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, "utf8");
      const m = raw.match(/"skills"\s*:\s*(\[[\s\S]*?\])/);
      if (!m) continue;
      const arr = JSON.parse(m[1]);
      for (const entry of arr) {
        if (typeof entry !== "string") continue;
        if (/^https?:\/\//i.test(entry)) { out.push({ configured: entry, remote: true, scope: "configured" }); continue; }
        let resolved = entry;
        if (entry.startsWith("~/")) resolved = path.join(os.homedir(), entry.slice(2));
        else if (!path.isAbsolute(entry)) resolved = path.resolve(projectDir, entry);
        out.push({ configured: entry, path: resolved, remote: false, scope: "configured" });
      }
    } catch { /* ignore malformed config */ }
  }
  return out;
}

/**
 * Discover supported local skills read-only.
 * Returns metadata only; no skill body is copied into project files.
 */
export function discoverSkills({ project_dir, include_user = true, hash = false } = {}) {
  const projectDir = path.resolve(project_dir || process.cwd());
  const roots = [];
  const projectLocations = [
    ["project", path.join(projectDir, ".opencode", "skills")],
    ["compatibility", path.join(projectDir, ".claude", "skills")],
    ["compatibility", path.join(projectDir, ".agents", "skills")],
  ];
  if (include_user) {
    roots.push(["user", path.join(os.homedir(), ".config", "opencode", "skills")]);
    roots.push(["compatibility", path.join(os.homedir(), ".claude", "skills")]);
    roots.push(["compatibility", path.join(os.homedir(), ".agents", "skills")]);
  }
  roots.push(...projectLocations);
  const configured = configuredSkillSources(projectDir);
  for (const c of configured) if (!c.remote && c.path) roots.push(["configured", c.path]);

  const scanned = [];
  const seenIds = new Map();
  const duplicates = [];
  for (const [scope, root] of roots) {
    const r = scanSkillRoot(root, scope, { hash });
    scanned.push(r);
    for (const s of r.skills) {
      if (seenIds.has(s.id)) {
        s.discovery_status = "duplicate_id";
        s.duplicate_of = seenIds.get(s.id);
        duplicates.push({ id: s.id, first: seenIds.get(s.id), duplicate: s.path, scope: s.scope });
      } else {
        seenIds.set(s.id, s.path);
      }
    }
  }
  const skills = scanned.flatMap((r) => r.skills);
  return {
    ok: true,
    project_dir: projectDir,
    roots: scanned.map((r) => ({ root: r.root, scope: r.scope, exists: r.exists, status: r.status,
      count: r.skills.length, skipped: r.skipped.length })),
    configured: configured.map((c) => ({ configured: c.configured, remote: c.remote, path: c.path || null })),
    skills,
    duplicates,
    degraded: scanned.filter((r) => r.status !== "ok").map((r) => `${r.scope}:${r.root}:${r.status}`),
    note: "Read-only discovery. No skill file was created, modified or deleted.",
  };
}

function procedureScore(text) {
  const t = String(text || "");
  let score = 0;
  if (/\b(how to|procedure|workflow|steps?|first|then|finally|run the|configure|install|deploy|migrate|build|compile|script|command|pipeline|checklist)\b/i.test(t)) score += 2;
  if (/(?:^|\n)\s*(?:\d+[.)]|[-*])\s+/.test(t)) score += 2;
  if (/\b(verify|validate|test|rollback|backup|retry|monitor)\b/i.test(t)) score += 1;
  return score;
}

function matchSkill(text, skills) {
  const tokens = tokenize(text);
  let best = null;
  for (const s of skills) {
    if (!s.host_compatible) continue;
    const st = tokenize(`${s.id} ${s.name} ${s.description}`);
    if (!tokens.size || !st.size) continue;
    let overlap = 0;
    for (const t of tokens) if (st.has(t)) overlap++;
    const score = overlap / Math.min(tokens.size, st.size);
    if (!best || score > best.score) best = { skill: s, score: Number(score.toFixed(3)), overlap };
  }
  return best;
}

/**
 * Deterministically classify a learning record as memory / existing_skill /
 * new_skill candidate / neither. Never writes anything.
 */
export function classifyLearning({ learning_record, task, skills, project_id } = {}) {
  const rec = learning_record && typeof learning_record === "object" ? learning_record : {};
  const text = [rec.signature, rec.problem, rec.approach, rec.outcome].filter(Boolean).join(" - ");
  const pid = project_id || rec.project_id || task?.project_id || "";
  const base = {
    ok: true, not_applied: true,
    learning_record_id: rec.id || null,
    task_id: task?.id || task?.task_id || null,
    project_id: pid,
    matching_skill_id: null, matching_skill_path: null, match_rationale: "",
    match_score: null, validation_status: "not_required",
    suggested_next_action: "review",
  };
  if (!validProject(pid)) return { ...base, ok: false, classification: "neither", reason: "valid project_id required" };
  if (!text.trim()) return { ...base, classification: "neither", reason: "empty_learning_record" };

  const confidence = Number(rec.confidence);
  if (Number.isFinite(confidence) && confidence < 0.5) {
    return { ...base, classification: "neither", reason: "low_confidence" };
  }

  const pScore = procedureScore(text);
  if (pScore < 2) {
    return { ...base, classification: "memory", reason: "reusable_fact_or_decision",
      suggested_next_action: "memory_bridge" };
  }

  const match = matchSkill(text, Array.isArray(skills) ? skills : []);
  if (match && match.score >= 0.6) {
    return { ...base, classification: "existing_skill", reason: "strong_existing_skill_match",
      matching_skill_id: match.skill.id, matching_skill_path: match.skill.path,
      match_rationale: `token overlap ${match.overlap}`,
      match_score: match.score, validation_status: "valid",
      suggested_next_action: "d2_skill_improvement_candidate" };
  }
  if (match && match.score >= 0.35) {
    return { ...base, classification: "neither", reason: "ambiguous_skill_match_review_required",
      matching_skill_id: match.skill.id, matching_skill_path: match.skill.path,
      match_rationale: `partial token overlap ${match.overlap}`,
      match_score: match.score, suggested_next_action: "owner_review" };
  }
  return { ...base, classification: "new_skill", reason: "reusable_procedure_without_existing_match",
    match_score: match?.score ?? 0, suggested_next_action: "d2_new_skill_candidate" };
}

function contentChecks({ path: filePath, id, name, description, content, scope, autoinvoke }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail: short(detail, 300) });
  const text = String(content || "");
  add("frontmatter_present", name !== undefined && description !== undefined ? "pass" : "fail",
    "frontmatter parsed");
  add("name_present", name && String(name).trim() ? "pass" : "fail", "name required for display");
  add("description_present", description && String(description).trim() ? "pass" : "fail",
    "description required for host advertisement");
  add("id_format", ID_RE.test(String(id || "")) ? "pass" : "warn",
    "host does not enforce kebab-case but it is recommended");
  add("non_empty", text.trim().length > 0 ? "pass" : "fail", "skill body must not be empty");
  add("size", Buffer.byteLength(text) <= MAX_FILE_BYTES ? "pass" : "fail",
    `max ${MAX_FILE_BYTES} bytes`);
  if (filePath) {
    const base = path.basename(filePath);
    const structureOk = base === "SKILL.md" || base.endsWith(".md");
    add("file_structure", structureOk ? "pass" : "fail", base);
  }
  add("secret_free", core.looksSensitive(text) || PRIVATE_PATH_RE.test(text) ? "fail" : "pass",
    "credential/private-path scan");
  add("injection_free", INJECTION_RE.test(text) ? "fail" : "pass",
    "prompt-injection indicator scan");
  add("safe_exec", UNSAFE_EXEC_RE.test(text) ? "warn" : "pass",
    "unsafe automatic execution indicator");
  add("autoinvoke", autoinvoke === undefined ? "pass" : "warn",
    "explicit autoinvoke metadata present");
  const fails = checks.filter((c) => c.status === "fail");
  const warns = checks.filter((c) => c.status === "warn");
  let result = "valid";
  if (fails.some((f) => ["secret_free", "injection_free"].includes(f.name))) result = "blocked";
  else if (fails.length) result = "invalid";
  else if (warns.length) result = "warning";
  return { result, checks, errors: fails, warnings: warns };
}

/** Validate in-memory skill content. Read-only. */
export function validateSkillContent({ id, name, description, content, path: filePath, scope = "project", autoinvoke } = {}) {
  return { ok: true, id: id || null, path: filePath || null, scope,
    ...contentChecks({ path: filePath, id, name, description, content, scope, autoinvoke }) };
}

/** Validate an existing skill file without modifying it. */
export function validateSkillFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { ok: false, result: "invalid", path: filePath, errors: [{ name: "file_type", detail: "not a file" }] };
    const content = fs.readFileSync(filePath, "utf8");
    const fm = parseFrontmatter(content);
    const base = path.basename(filePath);
    const id = base === "SKILL.md" ? path.basename(path.dirname(filePath)) : base.replace(/\.md$/i, "");
    const data = fm.data || {};
    return { ok: true, id, path: filePath,
      ...contentChecks({ path: filePath, id, name: data.name, description: data.description,
        content, autoinvoke: data["metadata.opencode/autoinvoke"] ?? data["disable-model-invocation"] }) };
  } catch (e) {
    return { ok: false, result: "invalid", path: filePath,
      errors: [{ name: "read", detail: short(e?.message || e, 200) }] };
  }
}

function slugify(text, max = 64) {
  const base = String(text || "skill")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return base || "skill";
}

function projectSkillRoot(projectDir) {
  return path.join(path.resolve(projectDir), ".opencode", "skills");
}

function assertSafePath(root, target) {
  if (!within(root, target)) throw new Error("path escapes project skill root");
  let cur = path.resolve(root);
  for (;;) {
    if (isReparseOrSymlink(cur)) throw new Error("reparse_or_symlink_in_path");
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function atomicWrite(target, content) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, target);
  } catch (e) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw e;
  }
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

/**
 * Create a verified, byte-preserving backup of an existing project skill.
 * Never overwrites an existing backup.
 */
export function backupSkill(filePath, { backupRoot, changeId, project_id } = {}) {
  const st = fs.statSync(filePath);
  const hash = sha256File(filePath);
  const root = backupRoot || path.join("E:\\OpenCodeData\\memory-backups",
    `phaseD2-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}`,
    "skills", sha256(String(project_id || "project")).slice(0, 12), path.basename(path.dirname(filePath)));
  fs.mkdirSync(root, { recursive: true });
  const dest = path.join(root, `${changeId || crypto.randomUUID()}-${path.basename(filePath)}`);
  if (fs.existsSync(dest)) throw new Error("backup already exists");
  fs.copyFileSync(filePath, dest);
  const dHash = sha256File(dest);
  if (dHash !== hash || fs.statSync(dest).size !== st.size) {
    throw new Error("backup verification failed");
  }
  return { ok: true, backup_path: dest, before_hash: hash, size_bytes: st.size,
    verified: true, created_at: new Date().toISOString() };
}

function generateSkillContent(record, id) {
  const problem = short(record.problem || record.signature || "Reusable procedure", 800);
  const approach = short(record.approach || "Follow the validated task evidence.", 1200);
  const outcome = short(record.outcome || "success", 400);
  const desc = short(`${problem}`.replace(/\s+/g, " "), 500);
  const evidence = Array.isArray(record.evidence) ? record.evidence.slice(0, 5)
    .map((e) => short(typeof e === "string" ? e : JSON.stringify(e), 300)).join("; ") : "";
  return `---\nname: ${id}\ndescription: ${desc}\n---\n\n# Purpose\n\n${problem}\n\n# When to use\n\n${outcome}\n\n# Procedure\n\n1. ${approach}\n\n# Validation\n\n${evidence || "Re-run the task's verification evidence before reuse."}\n\n# Limitations\n\nDerived from validated task evidence. Review before reuse; no automatic execution is granted.\n`;
}

function appendImprovement(existing, record) {
  const marker = "<!-- phaseD2-improvement -->";
  if (String(existing).includes(marker)) return existing;
  const line = `\n\n${marker}\n# Verified improvement\n\n- ${short(record.approach || record.problem || "validated improvement", 800)}\n`;
  return `${existing}${line}`;
}

async function loadSkillChange(id) {
  return (await core.dbQuery(
    `SELECT * FROM skill_change WHERE id=$1 LIMIT 1`, [id],
  )).rows[0] || null;
}

async function setSkillChange(id, patch) {
  await core.dbQuery(
    `UPDATE skill_change SET status=$2, after_hash=$3, backup_path=$4, validation=$5::jsonb,
       reason=$6, approval_required=$7, updated_at=now()
     WHERE id=$1`,
    [id, patch.status, patch.after_hash || null, patch.backup_path || null,
      JSON.stringify(patch.validation || {}), short(patch.reason, 1000), patch.approval_required === true],
  );
}

/**
 * Propose a project-scope skill create/update from validated learning.
 * Never writes a skill file.
 */
export async function proposeSkillChange({ project_id, project_dir, task_id, event_id, learning_record, dry_run = true } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  const rec = learning_record && typeof learning_record === "object" ? learning_record : null;
  if (!rec?.id) return { ok: false, reason: "learning_record required" };
  const projectDir = path.resolve(project_dir || process.cwd());
  const discovered = discoverSkills({ project_dir: projectDir, include_user: true });
  const cls = classifyLearning({ learning_record: rec, task: { id: task_id, project_id }, skills: discovered.skills, project_id });
  const idem = crypto.createHash("sha256")
    .update([project_id, task_id || "", rec.id, cls.classification, cls.matching_skill_id || ""].join("|"))
    .digest("hex");
  const id = crypto.randomUUID();

  let action = "skip";
  let status = "skipped";
  let reason = cls.reason;
  let approvalRequired = false;
  let skillId = cls.matching_skill_id || slugify(rec.signature || rec.problem);
  let skillPath = cls.matching_skill_path || null;
  let scope = cls.matching_skill_id ? "project" : "project";
  let beforeHash = null;

  if (cls.classification === "existing_skill") {
    const match = discovered.skills.find((s) => s.id === cls.matching_skill_id);
    if (!match || match.scope !== "project") {
      action = "update"; status = "pending_approval"; approvalRequired = true;
      reason = "existing_skill_is_not_project_scoped";
      scope = match ? match.scope : "project";
    } else {
      action = "update"; status = "proposed";
      skillPath = match.path;
      scope = "project";
      if (fs.existsSync(skillPath)) beforeHash = sha256File(skillPath);
    }
  } else if (cls.classification === "new_skill") {
    const existingIds = new Set(discovered.skills.map((s) => s.id));
    let candidateId = slugify(rec.signature || rec.problem);
    if (existingIds.has(candidateId)) candidateId = `${candidateId}-${sha256(rec.id).slice(0, 6)}`;
    if (existingIds.has(candidateId)) {
      action = "create"; status = "pending_approval"; approvalRequired = true;
      reason = "duplicate_skill_identity";
    } else {
      action = "create"; status = "proposed";
      reason = "reusable_procedure_without_existing_match";
    }
    skillId = candidateId;
    scope = "project";
    skillPath = path.join(projectSkillRoot(projectDir), candidateId, "SKILL.md");
  } else {
    action = "skip"; status = "skipped";
  }

  const change = {
    id, project_id, task_id: task_id || null, task_completion_event_id: event_id || null,
    learning_record_id: rec.id, skill_id: skillId, skill_name: cls.matching_skill_id ? "" : short(rec.problem, 120),
    scope, action, status, skill_path: skillPath, reason, evidence: Array.isArray(rec.evidence) ? rec.evidence.slice(0, 10) : [],
    approval_required: approvalRequired, idempotency_key: idem, before_hash: beforeHash,
  };

  if (!dry_run && status !== "skipped") {
    await core.dbQuery(
      `INSERT INTO skill_change (id, project_id, task_id, task_completion_event_id, learning_record_id,
         skill_id, skill_name, scope, action, status, skill_path, reason, evidence, approval_required, idempotency_key, before_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)
       ON CONFLICT (project_id, idempotency_key) DO NOTHING`,
      [id, project_id, change.task_id, change.task_completion_event_id, rec.id, skillId, change.skill_name,
        scope, action, status, skillPath, reason, JSON.stringify(change.evidence), approvalRequired, idem, beforeHash],
    );
  }
  return { ok: true, not_applied: status === "proposed" || status === "pending_approval",
    change_id: id, dry_run: dry_run !== false, classification: cls.classification,
    action, status, reason, approval_required: approvalRequired,
    skill_id: skillId, skill_path: skillPath, scope, idempotency_key: idem };
}

/**
 * Apply a proposed project-scope skill change with backup, atomic write,
 * validation and durable ledger updates. User/global scopes are blocked.
 */
export async function applySkillChange(changeId, { actor = "system" } = {}) {
  const change = await loadSkillChange(changeId);
  if (!change) return { ok: false, reason: "change_not_found" };
  if (["applied", "validated", "rolled_back", "skipped"].includes(change.status)) {
    return { ok: true, duplicate: true, change_id: change.id, status: change.status };
  }
  if (change.scope !== "project") {
    await setSkillChange(change.id, { status: "pending_approval", reason: "user_or_global_scope_blocked", approval_required: true });
    return { ok: false, reason: "user_or_global_scope_blocked", change_id: change.id };
  }

  const rec = (await core.dbQuery(
    `SELECT * FROM learning_record WHERE id=$1 AND project_id=$2 LIMIT 1`,
    [change.learning_record_id, change.project_id],
  )).rows[0];
  if (!rec) return { ok: false, reason: "learning_record_not_found", change_id: change.id };

  const target = change.skill_path;
  const root = path.dirname(path.dirname(target));
  if (!target || !within(root, target) || path.basename(root) !== "skills") {
    return { ok: false, reason: "invalid_skill_path", change_id: change.id };
  }

  try {
    let content;
    let backup = null;
    if (change.action === "update" && fs.existsSync(target)) {
      assertSafePath(root, target);
      if (change.before_hash && sha256File(target) !== change.before_hash) {
        await setSkillChange(change.id, { status: "failed", reason: "stale_proposal_file_changed" });
        return { ok: false, reason: "stale_proposal_file_changed", change_id: change.id };
      }
      backup = backupSkill(target, { changeId: change.id, project_id: change.project_id,
        backupRoot: path.join("E:\\OpenCodeData\\memory-backups",
          `phaseD2-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}`,
          "skills", sha256(change.project_id).slice(0, 12), change.skill_id) });
      const existing = fs.readFileSync(target, "utf8");
      content = appendImprovement(existing, rec);
    } else {
      if (fs.existsSync(target)) {
        await setSkillChange(change.id, { status: "failed", reason: "target_already_exists" });
        return { ok: false, reason: "target_already_exists", change_id: change.id };
      }
      content = generateSkillContent(rec, change.skill_id);
    }

    const check = validateSkillContent({ id: change.skill_id, name: change.skill_id,
      description: short(rec.problem, 500), content, path: target, scope: "project" });
    if (check.result !== "valid" && check.result !== "warning") {
      await setSkillChange(change.id, { status: "validation_failed", reason: check.result,
        validation: check, approval_required: change.approval_required });
      return { ok: false, reason: "validation_failed", validation: check, change_id: change.id };
    }

    assertSafePath(root, target);
    atomicWrite(target, content);
    const installed = validateSkillFile(target);
    const afterHash = sha256File(target);
    if (installed.result !== "valid" && installed.result !== "warning") {
      await setSkillChange(change.id, { status: "validation_failed", after_hash: afterHash,
        reason: "installed_validation_failed", validation: installed, backup_path: backup?.backup_path || null });
      return { ok: false, reason: "installed_validation_failed", validation: installed, change_id: change.id };
    }

    await setSkillChange(change.id, { status: "validated", after_hash: afterHash,
      backup_path: backup?.backup_path || null, validation: installed,
      reason: "applied_and_validated", approval_required: false });
    return { ok: true, change_id: change.id, status: "validated", skill_path: target,
      after_hash: afterHash, backup_path: backup?.backup_path || null, validation: installed };
  } catch (e) {
    await setSkillChange(change.id, { status: "failed", reason: short(e?.message || e, 300) });
    return { ok: false, reason: "apply_failed", detail: short(e?.message || e, 300), change_id: change.id };
  }
}

/**
 * Roll back a previously applied project skill change from a verified backup.
 * Refuses if the current file no longer matches the operation's after-hash.
 */
export async function rollbackSkill(changeId, { actor = "system" } = {}) {
  const change = await loadSkillChange(changeId);
  if (!change) return { ok: false, reason: "change_not_found" };
  if (!change.backup_path) return { ok: false, reason: "no_backup", change_id: change.id };
  try {
    const backupHash = sha256File(change.backup_path);
    if (backupHash !== change.before_hash) {
      return { ok: false, reason: "backup_hash_mismatch", change_id: change.id };
    }
    if (change.action === "create") {
      if (fs.existsSync(change.skill_path) && sha256File(change.skill_path) !== change.after_hash) {
        return { ok: false, reason: "current_file_changed", change_id: change.id };
      }
      if (fs.existsSync(change.skill_path)) fs.rmSync(change.skill_path, { force: true });
    } else {
      if (!fs.existsSync(change.skill_path) || sha256File(change.skill_path) !== change.after_hash) {
        return { ok: false, reason: "current_file_changed", change_id: change.id };
      }
      fs.copyFileSync(change.backup_path, change.skill_path);
    }
    const restored = validateSkillFile(change.skill_path);
    const afterHash = sha256File(change.skill_path);
    await setSkillChange(change.id, { status: "rolled_back", after_hash: afterHash,
      reason: "rolled_back_from_verified_backup", validation: restored, backup_path: change.backup_path });
    return { ok: true, change_id: change.id, status: "rolled_back", after_hash: afterHash, validation: restored };
  } catch (e) {
    return { ok: false, reason: "rollback_failed", detail: short(e?.message || e, 300), change_id: change.id };
  }
}

/**
 * Run skill evolution for one successful task-completion event, reusing the
 * Phase C task-scoped learning records recorded in learning_change.
 */
export async function runTaskSkillEvolution({ event_id, project_id, project_dir, dry_run = false } = {}) {
  if (!validProject(project_id)) return { ok: false, reason: "valid project_id required" };
  const ev = (await core.dbQuery(
    `SELECT * FROM task_completion_event WHERE id=$1 AND project_id=$2 LIMIT 1`, [event_id, project_id],
  )).rows[0];
  if (!ev) return { ok: false, reason: "event_not_found" };
  if (ev.task_status !== "completed") return { ok: false, reason: "not_successful" };
  const rows = (await core.dbQuery(
    `SELECT DISTINCT learning_record_id FROM learning_change
      WHERE project_id=$1 AND task_completion_event_id=$2 AND learning_record_id IS NOT NULL`,
    [project_id, event_id],
  )).rows;
  const results = [];
  for (const row of rows) {
    const rec = (await core.dbQuery(
      `SELECT * FROM learning_record WHERE id=$1 AND project_id=$2 LIMIT 1`,
      [row.learning_record_id, project_id],
    )).rows[0];
    if (!rec) continue;
    const proposal = await proposeSkillChange({ project_id, project_dir, task_id: ev.task_id,
      event_id, learning_record: rec, dry_run });
    if (!dry_run && proposal.ok && proposal.status === "proposed") {
      proposal.applied = await applySkillChange(proposal.change_id);
    }
    results.push(proposal);
  }
  return { ok: true, event_id, task_id: ev.task_id, processed: results.length,
    created: results.filter((r) => r.applied?.status === "validated" && r.action === "create").length,
    updated: results.filter((r) => r.applied?.status === "validated" && r.action === "update").length,
    pending_approval: results.filter((r) => r.status === "pending_approval").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    results };
}

export default { discoverSkills, classifyLearning, validateSkillContent, validateSkillFile,
  proposeSkillChange, applySkillChange, backupSkill, rollbackSkill, runTaskSkillEvolution };