import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import * as core from "../src/core.js";
import * as roles from "../src/roles.js";
import * as transcript from "../src/transcript.js";
import { learnFromTranscript } from "../src/learn.js";
import { runTurnEnd } from "../src/automation.js";
import { analyzeSessionExperience } from "../src/sessionExperience.js";

assert.equal(process.env.MEMORY_DB_NAME, "opencode_memory_test");
assert.equal(process.env.HARNESS_EXPECT_DB, "opencode_memory_test");
const tmp = fs.mkdtempSync(path.join(process.env.TEMP_CAPTURE_ROOT || "D:/ra-temp/tmp/opencode", "assistant-capture-"));
const dbFile = path.join(tmp, "opencode-fixture.db");
const writer = new DatabaseSync(dbFile);
writer.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
  CREATE TABLE session_part (session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT, PRIMARY KEY(message_id,ordinal));`);
function message(sid, id, seq, type = "assistant", content = [], extra = {}) {
  writer.prepare("INSERT INTO session_message VALUES (?,?,?,?,?)").run(id, sid, type, seq,
    JSON.stringify({ content, time: { created: 1000 + seq, completed: 2000 + seq }, ...extra }));
}
function part(sid, mid, ordinal, type, text, data) {
  writer.prepare("INSERT INTO session_part VALUES (?,?,?,?,?)").run(sid, mid, ordinal, type, data ?? JSON.stringify({ type, text }));
}
function sid() { return `assistant-capture-${crypto.randomUUID()}`; }
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function readAssistant(session_id, options = {}) {
  assert.equal(typeof roles.readAssistantMessages, "function", "a bounded assistant-message reader is required");
  return roles.readAssistantMessages(dbFile, session_id, options);
}
function appendCli(rec) {
  const r = childProcess.spawnSync(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname.replace(/^\/(\w):/, "$1:"), "transcript-append"],
    { input: JSON.stringify(rec), encoding: "utf8", windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

test("extractSession recovers current assistant text and preserves the existing returned shape", () => {
  const s = sid(); message(s, `${s}-u`, 1, "user", [], { text: "A fixture user prompt" });
  message(s, `${s}-a`, 2); part(s, `${s}-a`, 0, "text", "The fixture assistant answer.");
  assert.deepEqual(roles.extractSession(dbFile, s), [
    { role: "USER", seq: 1, text: "A fixture user prompt", time_created: 1001, kind: "user_statement", language: "en" },
    { role: "ASSISTANT", seq: 2, text: "The fixture assistant answer.", time_created: 1002, kind: "agent_reasoning", language: "en" },
  ]);
});

test("text parts are assembled in ordinal order while reasoning and tools stay excluded", () => {
  const s = sid(), m = `${s}-a`; message(s, m, 2);
  part(s, m, 9, "text", "Last paragraph."); part(s, m, 1, "reasoning", "PRIVATE_REASONING_MUST_NOT_ESCAPE");
  part(s, m, 5, "tool", "NOT_ANSWER"); part(s, m, 2, "text", "First paragraph.");
  const out = readAssistant(s, { message_id: m });
  assert.equal(out.length, 1); assert.equal(out[0].message_id, m);
  assert.equal(out[0].text, "First paragraph.\nLast paragraph.");
  assert.doesNotMatch(JSON.stringify(out), /PRIVATE_REASONING|NOT_ANSWER/);
  assert.equal(roles.extractSession(dbFile, s)[0].text, "First paragraph. Last paragraph.");
});

test("legacy content wins over fallback parts and excludes legacy reasoning", () => {
  const s = sid(), m = `${s}-a`;
  message(s, m, 2, "assistant", [{ type: "reasoning", text: "LEGACY_PRIVATE" }, { type: "text", text: "Legacy answer preserved." }]);
  part(s, m, 0, "text", "Unexpected fallback answer.");
  assert.equal(roles.extractSession(dbFile, s)[0].text, "Legacy answer preserved.");
  assert.equal(readAssistant(s)[0].text, "Legacy answer preserved.");
});

test("malformed or missing part data does not discard another valid text part", () => {
  const s = sid(), m = `${s}-a`; message(s, m, 1);
  part(s, m, 0, "text", "", "{broken"); part(s, m, 1, "text", "", '{"text":23}');
  part(s, m, 2, "text", "", '{"type":"reasoning","text":"MISMATCH_PRIVATE"}');
  part(s, m, 3, "text", "Valid surviving answer."); message(s, `${s}-empty`, 2);
  assert.equal(readAssistant(s).length, 1); assert.equal(readAssistant(s)[0].text, "Valid surviving answer.");
  assert.equal(roles.extractSession(dbFile, s).length, 1);
});

test("message and session predicates resist cross-session rows and SQL metacharacters", () => {
  const s = `${sid()}' OR 1=1 --`, m = `${s}-a`, other = sid();
  message(s, m, 2); part(s, m, 1, "text", "Only the scoped answer.");
  part(other, m, 0, "text", "FOREIGN_SESSION_PART");
  message(other, `${other}-a`, 1); part(other, `${other}-a`, 0, "text", "FOREIGN_SESSION_MESSAGE");
  message(s, `${s}-user`, 3, "user", [], { text: "USER_IS_NOT_ASSISTANT" });
  assert.deepEqual(readAssistant(s, { message_id: m }).map((x) => x.text), ["Only the scoped answer."]);
  assert.deepEqual(readAssistant(s, { message_id: `${other}-a` }), []);
  assert.deepEqual(readAssistant(s, { message_id: `${s}-user` }), []);
});

test("settle reconciliation includes only completed assistant messages in the current turn", () => {
  const s = sid(); message(s, `${s}-old`, 1); part(s, `${s}-old`, 0, "text", "PREVIOUS_TURN");
  message(s, `${s}-u`, 2, "user", [], { text: "The current prompt" });
  message(s, `${s}-done`, 3); part(s, `${s}-done`, 0, "text", "Completed response.");
  message(s, `${s}-streaming`, 4, "assistant", [], { time: { created: 1004 } });
  part(s, `${s}-streaming`, 0, "text", "PARTIAL_STREAM");
  assert.deepEqual(readAssistant(s).map((x) => x.text), ["Completed response."]);
});

test("SQLite reads and returned text are bounded, and original records remain unchanged", () => {
  const s = sid(); for (let i = 1; i <= 4; i++) { message(s, `${s}-${i}`, i); part(s, `${s}-${i}`, 0, "text", "x".repeat(15000)); }
  const before = hash(dbFile); const out = readAssistant(s, { limit: 2 });
  assert.equal(out.length, 2); assert.ok(out.every((x) => x.text.length <= 8000));
  assert.equal(roles.extractSession(dbFile, s, 1).length, 1); assert.equal(hash(dbFile), before);
});

test("missing databases, missing tables and malformed message JSON fail open without creating a DB", () => {
  const missing = path.join(tmp, "does-not-exist.db");
  assert.deepEqual(roles.extractSession(missing, "missing"), []); assert.equal(fs.existsSync(missing), false);
  assert.equal(typeof roles.readAssistantMessages, "function");
  assert.deepEqual(roles.readAssistantMessages(missing, "missing"), []);
  const oldFile = path.join(tmp, "legacy.db"), old = new DatabaseSync(oldFile);
  old.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)");
  old.prepare("INSERT INTO session_message VALUES (?,?,?,?,?)").run("legacy", "legacy", "assistant", 1, JSON.stringify({ content: [{ type: "text", text: "Old database answer." }] }));
  old.prepare("INSERT INTO session_message VALUES (?,?,?,?,?)").run("bad", "legacy", "assistant", 2, "{bad"); old.close();
  assert.equal(roles.extractSession(oldFile, "legacy")[0].text, "Old database answer.");
});

test("stable message identity deduplicates across CLI processes without changing USER or TOOL capture", () => {
  const s = sid(); appendCli({ session_id: s, role: "USER", text: "The unchanged user prompt." });
  appendCli({ session_id: s, role: "TOOL", text: "The unchanged tool output.", tool: "shell" });
  const rec = { session_id: s, role: "ASSISTANT", text: "The one assistant answer.", source_message_id: "fixture-message" };
  const a = appendCli(rec), b = appendCli(rec);
  assert.equal(a.seq, 3); assert.equal(b.duplicate, true); assert.equal(b.seq, 3);
  assert.deepEqual(transcript.readLines(s).map((x) => x.role), ["USER", "TOOL", "ASSISTANT"]);
  assert.equal(transcript.readLines(s)[1].tool, "shell");
  const next = appendCli({ ...rec, source_message_id: "different-message" });
  assert.equal(next.seq, 4, "identical text in a different message must remain a separate response");
});

test("concurrent append processes deduplicate inside the sequence lock", async () => {
  const s = sid(), rec = { session_id: s, role: "ASSISTANT", text: "Concurrent fixture answer.", source_message_id: "same-message" };
  const cli = new URL("../src/cli.js", import.meta.url).pathname.replace(/^\/(\w):/, "$1:");
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const c = childProcess.spawn(process.execPath, [cli, "transcript-append"], { windowsHide: true }); let out = "";
    c.stdout.on("data", (d) => { out += d; }); c.on("error", reject);
    c.on("close", (code) => code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`append exited ${code}`)));
    c.stdin.end(JSON.stringify(rec));
  })));
  assert.equal(results.filter((r) => !r.duplicate).length, 1); assert.equal(transcript.readLines(s).length, 1);
});

test("assistant event fallback deduplicates within a durable user turn but permits the next turn", () => {
  const s = sid(); transcript.appendLine({ session_id: s, role: "USER", text: "First durable user turn." });
  const a = { session_id: s, role: "ASSISTANT", text: "Same legacy answer.", dedupe_assistant: true };
  transcript.appendLine(a); assert.equal(transcript.appendLine(a).duplicate, true);
  transcript.appendLine({ session_id: s, role: "USER", text: "Second durable user turn." });
  transcript.appendLine(a); assert.equal(transcript.readLines(s).filter((x) => x.role === "ASSISTANT").length, 2);
});

test("existing redaction and minimum length validation apply to recovered assistant text", () => {
  const s = sid(); const a = transcript.appendLine({ session_id: s, role: "ASSISTANT", source_message_id: "redacted",
    text: "The credential is sk-0123456789abcdefghijklmnop and Bearer fixture.bearer.value" });
  assert.equal(a.ok, true); assert.doesNotMatch(transcript.readLines(s)[0].text, /0123456789|fixture.bearer.value/);
  assert.match(transcript.readLines(s)[0].text, /REDACTED/);
  assert.equal(transcript.appendLine({ session_id: s, role: "ASSISTANT", text: "   ", source_message_id: "empty" }).ok, false);
});

test("legacy JSONL remains byte-for-byte readable and gains only an appended new record", () => {
  const s = sid(); const file = path.join(core.MEMORY_ROOT, "logs/sessions", `${crypto.createHash("sha256").update(s).digest("hex").slice(0, 20)}.jsonl`);
  const old = JSON.stringify({ seq: 1, session_id: s, role: "USER", text: "An old transcript without identity metadata." }) + "\n";
  fs.writeFileSync(file, old); assert.equal(transcript.readLines(s)[0].text, "An old transcript without identity metadata.");
  assert.equal(fs.readFileSync(file, "utf8"), old);
  transcript.appendLine({ session_id: s, role: "ASSISTANT", text: "A new compatible answer.", source_message_id: "new-message" });
  assert.ok(fs.readFileSync(file, "utf8").startsWith(old)); assert.equal(transcript.lastSequence(s), 2);
});

test("plugin events, turn-end and settle recover through the real CLI append path without duplicates", async (t) => {
  const s = sid(), m = `${s}-a`, foreign = sid(), legacy = sid(); message(s, m, 2); part(s, m, 0, "reasoning", "PLUGIN_PRIVATE_REASONING");
  part(s, m, 1, "text", "Plugin fixture assistant answer.");
  message(foreign, `${foreign}-a`, 2); part(foreign, `${foreign}-a`, 0, "text", "FOREIGN_PLUGIN_ANSWER");
  message(legacy, `${legacy}-a`, 2); part(legacy, `${legacy}-a`, 0, "text", "Database fallback must not replace usable event text.");
  const envBefore = { ...process.env }; process.env.HARNESS_OPENCODE_DB = dbFile;
  process.env.HARNESS_END_COALESCE_MS = "1000"; process.env.HARNESS_SETTLE_MS = "1000"; process.env.HARNESS_MAX_SETTLE_CHECKS = "1";
  const spawn = childProcess.spawn, calls = [], reads = [], hooks = new Map(), queue = []; let wake;
  t.mock.method(childProcess, "spawn", (exe, args, options) => {
    if (["assistant-text", "transcript-append"].includes(args[1])) {
      if (args[1] === "assistant-text") reads.push(args.slice(1));
      return spawn(exe, args, options);
    }
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => {};
    let input = ""; c.stdin.on("data", (d) => { input += d; });
    c.stdin.on("finish", () => { calls.push({ command: args[1], input }); queueMicrotask(() => {
      c.stdout.end(args[1] === "context-package" ? "" : '{"ok":true}\n'); c.emit("close", 0);
    }); }); return c;
  });
  t.mock.method(childProcess, "execFileSync", () => ""); syncBuiltinESMExports();
  const plugin = (await import(`../../plugin/memory.ts?test=${s}`)).default;
  const ctx = { location: { directory: tmp }, session: { hook: async (name, fn) => hooks.set(name, fn) },
    tool: { hook: async (name, fn) => hooks.set(name, fn) }, event: { subscribe: ({ signal }) => ({
      async *[Symbol.asyncIterator]() { signal.addEventListener("abort", () => wake?.(), { once: true });
        while (!signal.aborted) { if (!queue.length) await new Promise((r) => { wake = r; });
          while (queue.length) yield queue.shift(); }
      },
    }) } };
  let cleanup;
  try {
    cleanup = await plugin.setup(ctx); await hooks.get("prompt")({ sessionID: s, prompt: { text: "A plugin fixture prompt." } });
    await hooks.get("prompt")({ sessionID: legacy, prompt: { text: "A legacy event fixture prompt." } });
    queue.push({ type: "session.step.ended", data: { sessionID: foreign, assistantMessageID: `${foreign}-a` } });
    for (const type of ["session.step.ended", "session.step.ended", "session.idle", "session.idle"])
      queue.push({ type, data: { sessionID: s, assistantMessageID: m } });
    for (let i = 0; i < 2; i++) queue.push({ type: "session.step.ended", properties: {
      sessionID: legacy, messageID: `${legacy}-a`, text: "", content: [], message: {
        content: [{ type: "reasoning", text: "LEGACY_EVENT_PRIVATE" }, { type: "text", text: "Usable legacy event answer." }],
      },
    } }); wake?.();
    const deadline = Date.now() + 12000;
    while ((calls.filter((x) => x.command === "automate").length < 2 || transcript.readLines(legacy).length < 2) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setTimeout(r, 1400));
    const lines = transcript.readLines(s); assert.deepEqual(lines.map((x) => x.role), ["USER", "ASSISTANT"]);
    assert.equal(lines[1].text, "Plugin fixture assistant answer."); assert.equal(lines[1].source_message_id, m);
    assert.doesNotMatch(JSON.stringify(lines), /PLUGIN_PRIVATE_REASONING/);
    assert.equal(transcript.readLines(foreign).length, 0, "events for sessions outside this plugin's hooks must be ignored");
    assert.ok(reads.some((args) => args.includes("--message") && args.includes(m)), "the V2 assistantMessageID must scope the read");
    const legacyLines = transcript.readLines(legacy).filter((x) => x.role === "ASSISTANT");
    assert.equal(legacyLines.length, 1); assert.equal(legacyLines[0].text, "Usable legacy event answer.");
    assert.ok(calls.some((x) => x.command === "automate" && x.input.includes("ASSISTANT: Plugin fixture assistant answer.")));
    await cleanup(); cleanup = await plugin.setup(ctx);
    await hooks.get("prompt")({ sessionID: s, prompt: { text: "Revisit the fixture session." } });
    queue.push({ type: "session.step.ended", data: { sessionID: s, assistantMessageID: m } }); wake?.();
    await cleanup(); cleanup = null;
    assert.equal(transcript.readLines(s).filter((x) => x.role === "ASSISTANT").length, 1, "plugin reload must retain durable deduplication");
    const closedReads = reads.length;
    const closedCalls = calls.length;
    await new Promise((r) => setTimeout(r, 2200));
    assert.equal(reads.length, closedReads, "turn-end and settle callbacks must not restart capture after plugin cleanup");
    assert.equal(calls.length, closedCalls, "turn-end callbacks must not launch automation after plugin cleanup");
  } finally {
    if (cleanup) await cleanup(); t.mock.restoreAll(); syncBuiltinESMExports();
    for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key]; Object.assign(process.env, envBefore);
  }
});

test("recovered assistant lines feed the real learning and session analyzers without promoting internal reasoning", async () => {
  const s = sid(), m = `${s}-a`; message(s, m, 2);
  part(s, m, 0, "reasoning", "I decided to replace the production service. PRIVATE_REASONING_DECISION");
  part(s, m, 1, "text", "I am considering the fixture response.");
  for (const a of readAssistant(s)) transcript.appendLine({ session_id: s, role: "ASSISTANT", text: a.text, source_message_id: a.message_id });
  const learned = await learnFromTranscript({ session_id: s, project_id: `fixture-${s}`, transcript: transcript.transcriptText(s), save: false });
  assert.equal(learned.candidates, 1); assert.equal(learned.saved, 0);
  const analysis = await analyzeSessionExperience({ session_id: s, project_id: `fixture-${s}`, lines: transcript.readLines(s) });
  assert.equal(analysis.ok, true); assert.equal(analysis.analyzed_lines, 1);
  assert.equal(analysis.events[0].role, "ASSISTANT");
  assert.doesNotMatch(JSON.stringify(analysis), /PRIVATE_REASONING_DECISION|production service/);
  assert.deepEqual(analysis.summary.decisions, []);
  assert.equal(roles.extractSession(dbFile, s)[0].kind, "agent_reasoning");
});

test("downstream learning and session understanding consume assistant lines only after test DB identity is proven", async (t) => {
  try {
    const identity = (await core.dbQuery("SELECT current_database() AS db")).rows[0]?.db;
    assert.equal(identity, "opencode_memory_test");
  } catch (e) {
    if (["ECONNREFUSED", "ETIMEDOUT"].includes(e.code)) { t.skip(`isolated PostgreSQL unavailable: ${e.code}; no writes attempted`); return; }
    throw e;
  }
  const s = sid(), m = `${s}-a`, p = `fixture-${s}`; message(s, m, 2);
  part(s, m, 0, "reasoning", "PRIVATE_REASONING_PROJECT_KNOWLEDGE"); part(s, m, 1, "text", "The fixture assistant is considering another approach.");
  transcript.appendLine({ session_id: s, role: "USER", text: "A bounded learning fixture prompt." });
  for (const a of readAssistant(s)) transcript.appendLine({ session_id: s, role: "ASSISTANT", text: a.text, source_message_id: a.message_id, kind: "agent_reasoning" });
  const learned = await learnFromTranscript({ session_id: s, project_id: p, transcript: transcript.transcriptText(s) });
  assert.ok(learned.memories.some((x) => x.content.includes("The fixture assistant")));
  assert.ok(learned.memories.every((x) => x.verified === false && x.layer === "session"));
  const result = await runTurnEnd({ session_id: s, project_id: p, transcript: transcript.transcriptText(s), sequence: 2 });
  assert.equal(result.ok, true); assert.equal(result.transcript.lines, 2);
  assert.ok(result.stages.session_understanding?.ok);
  const rows = (await core.dbQuery("SELECT layer,content FROM memory WHERE source_session=$1", [s])).rows;
  assert.ok(rows.every((x) => !x.content.includes("PRIVATE_REASONING") && x.layer !== "knowledge" && x.layer !== "project"));
});

test.after(async () => { writer.close(); await core.close(); });
