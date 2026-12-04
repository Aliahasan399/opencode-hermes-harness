import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";
import * as learn from "../src/learn.js";
import { classifyText, extractExpiry } from "../src/roles.js";
import * as intel from "../src/intelligence.js";

const uniq = () => `mql-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const PID = `test-project-${uniq()}`;
const DAY = 86400000;

function idIsValid(id) {
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
}

// ---- Fix 1: tool-output contamination -------------------------------------
test("Fix1: classifyText still returns null for TOOL role", () => {
  assert.equal(classifyText("a normal user preference: always use redis", "TOOL"), null);
});

test("Fix1: normal USER statements and preferences still classify", () => {
  assert.equal(classifyText("Please always use redis for the cache.", "USER"), "user_preference");
  assert.equal(classifyText("I decided to use Postgres.", "USER"), "historical_decision");
  assert.equal(classifyText("That is wrong and please use x instead now.", "USER"), "user_correction");
  assert.equal(classifyText("The build is broken and failed with an exception.", "USER"), "repeated_failure");
  assert.equal(classifyText("I fixed the cache issue and it works now.", "USER"), "successful_solution");
  assert.equal(classifyText("A plain ordinary conversational remark.", "USER"), "user_statement");
});

test("Fix1: learnFromTranscript does not create knowledge-layer memory from TOOL artifacts", async () => {
  const sid = `ses-${uniq()}`;
  const transcript = [
    `TOOL memory_search: [{"i":0,"status":"fulfilled","value":{"ok":true,"memory":{"id":"f1139676-a212-4d1d-9825-eced0672944e"}}}]`,
    `TOOL pipeline-audit: {"ok":true,"summary":{"total":137,"present":137,"missing":0}}`,
    `TOOL report: FINAL REPORT Executive summary verification results PASS`,
  ].join("\n");
  const before = await core.dbQuery(
    "SELECT count(*)::int AS n FROM memory WHERE project_id=$1 AND layer='knowledge'", [PID]);
  const r = await learn.learnFromTranscript({ session_id: sid, project_id: PID, directory: "E:\\test", transcript, force: true });
  assert.equal(r.ok, true);
  assert.equal(r.candidates, 0, "tool artifacts must produce no candidates");
  assert.equal(r.saved, 0);
  const after = await core.dbQuery(
    "SELECT count(*)::int AS n FROM memory WHERE project_id=$1 AND layer='knowledge'", [PID]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("Fix1: retained tool-output candidates are session artifacts, non-verified, unknown provenance", async () => {
  const sid = `ses-${uniq()}`;
  const transcript = `TOOL shell: vite build completed in 1.2s with no errors`;
  const r = await learn.learnFromTranscript({ session_id: sid, project_id: PID, directory: "E:\\test", transcript, force: true });
  assert.equal(r.candidates, 1);
  assert.equal(r.saved, 1);
  const m = r.memories[0];
  assert.equal(m.layer, "session");
  assert.equal(m.category, "tool_output_artifact");
  assert.equal(m.verified, false);
  const fresh = await core.getMemory(m.id);
  assert.equal(fresh.provenance, "unknown");
  assert.equal(fresh.global_eligible, false);
  assert.equal(fresh.metadata?.origin, "tool_output");
});

test("Fix1: tool-output artifact does not deduplicate against a genuine user statement", async () => {
  const sid = `ses-${uniq()}`;
  const text = "Always use redis for the project cache.";
  const a = await core.saveMemory({ layer: "user", project_id: PID, title: "user test", content: text, noEmbed: true });
  const dup = await core.findDuplicate(`tool_output_artifact: ${text}`, `[{"tool":"x","value":"${text}"}]`, PID);
  assert.equal(dup, null, "artifact must not match the genuine user memory as a duplicate");
  const b = await core.findDuplicate("user copy", text, PID);
  assert.equal(b?.id, a.id, "genuine duplicate detection must still work");
});

// ---- Fix 2: verified=true update bypass -----------------------------------
test("Fix2: memory_update cannot set verified=true directly", async () => {
  const m = await core.saveMemory({ layer: "session", project_id: PID, title: "verify test", content: "candidate content", noEmbed: true });
  await assert.rejects(() => core.updateMemory(m.id, { verified: true }, "unauthorized"),
    /verified=true requires an authorized lifecycle transition with evidence/);
  const after = await core.getMemory(m.id);
  assert.equal(after.verified, false);
});

test("Fix2: ordinary updates still work and verified=false is allowed", async () => {
  const m = await core.saveMemory({ layer: "session", project_id: PID, title: "normal", content: "before", noEmbed: true });
  const r = await core.updateMemory(m.id, { title: "after", content: "after content", verified: false }, "normal update");
  assert.equal(r.title, "after");
  assert.equal(r.verified, false);
  assert.equal((await core.getMemory(m.id)).content, "after content");
});

test("Fix2: transitionLifecycle rejects AI-only and agent-only evidence", async () => {
  const m = await core.saveMemory({ layer: "session", project_id: PID, title: "evidence", content: "evidence test body", noEmbed: true });
  await core.dbQuery("UPDATE memory SET lifecycle='SUPPORTED' WHERE id=$1", [m.id]);
  await assert.rejects(() => intel.transitionLifecycle(m.id, "VERIFIED", { evidence: [{ source: "ai", detail: "x" }] }),
    /independent non-AI evidence/);
  await assert.rejects(() => intel.transitionLifecycle(m.id, "VERIFIED", { evidence: [{ source: "agent", detail: "x" }] }),
    /independent non-AI evidence/);
  const after = await core.getMemory(m.id);
  assert.equal(after.lifecycle, "SUPPORTED");
  assert.equal(after.verified, false);
});

test("Fix2: legitimate transition with independent evidence succeeds and is audited", async () => {
  const m = await core.saveMemory({ layer: "session", project_id: PID, title: "legit", content: "legitimate transition body", noEmbed: true });
  await core.dbQuery("UPDATE memory SET lifecycle='SUPPORTED' WHERE id=$1", [m.id]);
  const r = await intel.transitionLifecycle(m.id, "VERIFIED", { evidence: [{ source: "user", detail: "explicit confirmation" }], actor: "tester" });
  assert.equal(r.lifecycle, "VERIFIED");
  assert.equal(r.verified, true);
  const ev = await core.dbQuery("SELECT to_state, evidence, actor FROM memory_lifecycle_event WHERE memory_id=$1 ORDER BY id DESC LIMIT 1", [m.id]);
  assert.equal(ev.rows[0].to_state, "VERIFIED");
  assert.equal(ev.rows[0].actor, "tester");
  const audit = await core.dbQuery("SELECT id FROM intelligence_audit_events WHERE track='memory' AND action='lifecycle_transition' AND resource=$1", [m.id]);
  assert.ok(audit.rowCount >= 1);
});

// ---- Fix 3: temporary recognition and expiry ------------------------------
test("Fix3: classifyText recognizes temporary and session-only statements", () => {
  const cases = [
    ["This is temporary; use redis for now.", "temporary_observation"],
    ["Only for this session, keep the legacy endpoint.", "temporary_observation"],
    ["For this task only, prefer the staging database.", "temporary_observation"],
    ["For the next few days, use the workaround.", "temporary_observation"],
    ["Until Friday, avoid the beta flag.", "temporary_observation"],
    ["Temporary project preference: short progress reports.", "temporary_observation"],
  ];
  for (const [text, expected] of cases) assert.equal(classifyText(text, "USER"), expected, text);
  assert.equal(classifyText("Always use redis for the cache.", "USER"), "user_preference");
  assert.equal(classifyText("We decided to migrate to native Postgres.", "USER"), "historical_decision");
  assert.equal(classifyText("That is wrong and please use x instead now.", "USER"), "user_correction");
});

test("Fix3: extractExpiry handles explicit durations and is conservative", () => {
  const now = Date.now();
  const d = extractExpiry("For the next 3 days, use redis.");
  assert.ok(d > now + 2 * DAY && d < now + 4 * DAY);
  const w = extractExpiry("For the next 2 weeks, use redis.");
  assert.ok(w > now + 13 * DAY && w < now + 15 * DAY);
  const fallback = extractExpiry("This is temporary.");
  assert.ok(fallback > now + 6 * DAY && fallback < now + 8 * DAY, "7-day default");
  assert.ok(fallback > now, "ambiguous temporary keeps a conservative finite expiry");
  assert.equal(extractExpiry("Always use redis."), null, "persistent statement gets no expiry");
});

test("Fix3: temporary candidates get finite valid_until and are excluded from retrieval after expiry", async () => {
  const sid = `ses-${uniq()}`;
  const transcript = "USER: This is temporary, only for this session: prefer the legacy endpoint.";
  const r = await learn.learnFromTranscript({ session_id: sid, project_id: PID, directory: "E:\\test", transcript, force: true });
  assert.equal(r.candidates, 1);
  assert.equal(r.saved, 1);
  const m = r.memories[0];
  assert.equal(m.category, "temporary_observation");
  assert.equal(m.layer, "session");
  assert.ok(m.valid_until && new Date(m.valid_until).getTime() > Date.now());
  assert.equal(m.verified, false);
  const inSearch = await core.searchMemory({ query: "legacy endpoint", project_id: PID, limit: 10 });
  assert.ok(inSearch.some((x) => x.id === m.id), "unexpired candidate is retrievable");
  await core.dbQuery("UPDATE memory SET valid_until=now() - interval '1 hour' WHERE id=$1", [m.id]);
  const afterSearch = await core.searchMemory({ query: "legacy endpoint", project_id: PID, limit: 10 });
  assert.equal(afterSearch.some((x) => x.id === m.id), false, "expired candidate excluded from searchMemory");
  const stored = await core.getMemory(m.id);
  assert.ok(stored, "expired record remains stored");
});

test("Fix3: expired temporary candidate excluded from projectContext", async () => {
  const m = await core.saveMemory({
    layer: "session", project_id: PID, title: "temporary context test",
    content: "only for this session, use the temporary bridge", noEmbed: true,
    valid_until: new Date(Date.now() - 3600000).toISOString(),
  });
  const ctx = await core.projectContext(PID);
  assert.equal(ctx.some((x) => x.title === "temporary context test"), false);
  assert.ok(await core.getMemory(m.id), "expired row remains in storage");
});

test("Fix3: persistent preference remains persistent", async () => {
  const sid = `ses-${uniq()}`;
  const r = await learn.learnFromTranscript({ session_id: sid, project_id: PID, directory: "E:\\test",
    transcript: "USER: Always use postgres for the analytics cache.", force: true });
  const m = r.memories.find((x) => x.category === "user_preference");
  assert.ok(m);
  assert.equal(m.layer, "user");
  assert.equal(m.valid_until, null);
  assert.equal(m.verified, false);
});

test("project isolation: lifecycle and updates stay project-scoped", async () => {
  const other = `other-${uniq()}`;
  const m = await core.saveMemory({ layer: "session", project_id: PID, title: "isolation", content: "isolation body", noEmbed: true });
  const cross = await core.dbQuery("SELECT id FROM memory WHERE id=$1 AND project_id=$2", [m.id, other]);
  assert.equal(cross.rowCount, 0);
  await assert.rejects(() => intel.transitionLifecycle(m.id, "SUPPORTED", { project_id: other }),
    /not found in project scope/);
  const ok = await intel.transitionLifecycle(m.id, "SUPPORTED", { project_id: PID, evidence: [{ source: "user", detail: "scoped" }] });
  assert.equal(ok.lifecycle, "SUPPORTED");
  const r = await core.listMemories({ project_id: PID, limit: 200 });
  assert.ok(r.every((x) => x.project_id === PID || x.project_id === "_global"));
});
