// Role-aware, multilingual extraction from original OpenCode session records.
// All SQLite access is read-only. Original files are never modified.
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import os from "node:os";
import * as core from "./core.js";

const BENGALI = {
  preference: / always | never | prefer | must | should | চাই | চান | অবশ্যই | কখনো | পছন্দ | সবসময় | কখনই | করবেন | করতে | ব্যবহার/i,
  correction: / wrong | incorrect | instead | do not | don't | stop | ভুল | না | বদলে | পরিবর্তে | আবার | থামুন | করবেন না/i,
  failure: /(?:^|\s)(error:|failed|fails|failure|exception|traceback|crash|bug)(?:\s|$)|ত্রুটি|ব্যর্থ|এরর|বাগ/i,
  success: / fixed | resolved | solution | solved | works now | ঠিক | সমাধান | কাজ করছে | সম্পন্ন| fixed/i,
  decision: / decided | chose | went with | agreed | সিদ্ধান্ত | বেছে | নির্বাচন/i,
};

// Temporary/session-limited intent. Bare "temporary" is deliberately not a trigger:
// it must describe an instruction or preference, not merely mention temp files.
const TEMPORARY = {
  explicit: /\b(?:this\s+is\s+(?:only\s+)?temporary|temporary\s+(?:project\s+)?(?:preference|instruction|note|setting)|session[-\s]only|only\s+(?:for|in)\s+this\s+(?:session|task|turn|conversation)|for\s+this\s+(?:session|task|turn|conversation)\s+only|temporarily|for\s+(?:the\s+)?next\s+(?:\d+|a|few)\s+(?:day|days|week|weeks)|until\s+(?:friday|monday|tuesday|wednesday|thursday|saturday|sunday))\b/i,
  intent: /\b(?:prefer|preference|want|use|keep|avoid|always|never|must|should|include|exclude|remember|apply|enable|disable)\b/i,
};
const DAY_MS = 86400000;

// Returns an epoch-ms expiry for explicit numeric durations, the documented
// 7-day default for temporary language, or null for persistent statements.
export function extractExpiry(text, now = Date.now()) {
  const s = String(text || "").toLowerCase();
  const m = s.match(/\b(?:for|in)\s+(?:the\s+next\s+)?(\d{1,3})\s+(day|days|week|weeks)\b/);
  if (m) {
    const n = Number(m[1]);
    const mult = /week/.test(m[2]) ? 7 : 1;
    if (n > 0 && n <= 365) return now + n * mult * DAY_MS;
  }
  if (TEMPORARY.explicit.test(s)) return now + 7 * DAY_MS;
  return null;
}

export function classifyText(text, role) {
  const t = ` ${String(text || "").replace(/\s+/g, " ").toLowerCase()} `;
  if (role === "USER") {
    if (TEMPORARY.explicit.test(t) && (TEMPORARY.intent.test(t) || /\bthis\s+is\s+(?:only\s+)?temporary\b/.test(t))) return "temporary_observation";
    if (BENGALI.correction.test(t)) return "user_correction";
    if (BENGALI.preference.test(t)) return "user_preference";
    if (BENGALI.failure.test(t)) return "repeated_failure";
    if (BENGALI.decision.test(t)) return "historical_decision";
    if (BENGALI.success.test(t)) return "successful_solution";
    return "user_statement";
  }
  if (role === "ASSISTANT") {
    if (BENGALI.failure.test(t) && BENGALI.success.test(t)) return "debugging_pattern";
    if (BENGALI.success.test(t)) return "successful_solution";
    if (BENGALI.failure.test(t)) return "repeated_failure";
    if (BENGALI.decision.test(t)) return "historical_decision";
    return "agent_reasoning";
  }
  return null; // tool/system/output is never a learning signal
}

export function languageOf(text) {
  const s = String(text || "");
  if (/[\u0980-\u09FF]/.test(s) && /[A-Za-z]/.test(s)) return "mixed";
  if (/[\u0980-\u09FF]/.test(s)) return "bn";
  return "en";
}

function sqliteRows(db, sql, params = []) {
  const connection = new DatabaseSync(db, { readOnly: true });
  try { return connection.prepare(sql).all(...params); }
  finally { connection.close(); }
}

const MESSAGE_FIELDS = `id, type, seq,
  CASE WHEN json_valid(data) THEN CASE WHEN json_type(data,'$.text')='text'
    THEN substr(json_extract(data,'$.text'),1,8000) END END AS direct,
  CASE WHEN json_valid(data) THEN substr(json_extract(data,'$.content'),1,65536) END AS content,
  CASE WHEN json_valid(data) THEN json_extract(data,'$.time.created') END AS created`;

function boundedLimit(value, fallback = 80) {
  return Number.isFinite(Number(value)) ? Math.max(1, Math.min(Math.trunc(Number(value)), 300)) : fallback;
}

function assistantMessageText(db, sessionId, row) {
  let text = "";
  try {
    const content = JSON.parse(row.content || "[]");
    text = (Array.isArray(content) ? content : []).filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text).join("\n").slice(0, 8000);
  } catch { /* fall back to text parts */ }
  if (text.trim()) return text;
  try {
    const parts = sqliteRows(db, `SELECT
      CASE WHEN json_valid(data) THEN CASE WHEN json_type(data,'$.text')='text'
        THEN substr(json_extract(data,'$.text'),1,8000) END END AS text,
      CASE WHEN json_valid(data) THEN json_extract(data,'$.type') END AS embedded_type
      FROM session_part WHERE session_id=? AND message_id=? AND type='text'
      ORDER BY ordinal LIMIT 64`, [String(sessionId), row.id]);
    return parts.filter((p) => typeof p.text === "string" && (!p.embedded_type || p.embedded_type === "text"))
      .map((p) => p.text).join("\n").slice(0, 8000);
  } catch { return ""; }
}

// Only completed messages can be reconciled; streaming text must not claim its identity early.
export function readAssistantMessages(db, sessionId, { message_id, limit = 80 } = {}) {
  if (!sessionId) return [];
  try {
    const sid = String(sessionId);
    const rows = sqliteRows(db, `SELECT ${MESSAGE_FIELDS} FROM session_message
      WHERE session_id=? AND type='assistant'
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.time.completed') END IS NOT NULL
        AND ${message_id ? "id=?" : "seq > COALESCE((SELECT max(seq) FROM session_message WHERE session_id=? AND type='user'),-1)"}
      ORDER BY seq LIMIT ?`, [sid, message_id ? String(message_id) : sid, boundedLimit(limit)]);
    const out = [];
    let remaining = 64000;
    for (const row of rows) {
      const text = assistantMessageText(db, sid, row).slice(0, remaining);
      if (!text.trim()) continue;
      out.push({ message_id: row.id, seq: row.seq, text });
      remaining -= text.length;
      if (remaining <= 0) break;
    }
    return out;
  } catch { return []; }
}

// Extract role-labelled lines from the ORIGINAL db (read-only).
export function extractSession(db, sessionId, limit = 80) {
  let rows;
  try {
    rows = sqliteRows(db, `SELECT ${MESSAGE_FIELDS} FROM session_message WHERE session_id=?
      ORDER BY seq LIMIT ?`, [String(sessionId), boundedLimit(limit)]);
  } catch { return []; }
  const out = [];
  for (const r of rows) {
    let text = "";
    if (r.type === "user" && typeof r.direct === "string") text = r.direct;
    else if (r.type === "assistant") text = assistantMessageText(db, sessionId, r);
    else continue;
    text = String(text).replace(/\s+/g, " ").trim().slice(0, 1000);
    if (text.length < 8) continue;
    const role = r.type === "user" ? "USER" : "ASSISTANT";
    out.push({ role, seq: r.seq, text, time_created: r.created, kind: classifyText(text, role), language: languageOf(text) });
  }
  return out;
}

// Fill role-labelled summaries for indexed sessions that lack one. Original summary untouched.
export async function enrichSessionSummaries({ opencode_db, limit = 50 } = {}) {
  const db = opencode_db || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
  const sessions = (await core.dbQuery(
    `SELECT id, directory FROM session_index WHERE summary_roles IS NULL ORDER BY time_updated DESC NULLS LAST LIMIT $1`,
    [Math.min(limit, 200)],
  )).rows;
  let enriched = 0, lines = 0;
  for (const s of sessions) {
    let extracted = [];
    try { extracted = extractSession(db, s.id); } catch { continue; }
    if (!extracted.length) continue;
    const signals = extracted.filter((x) => x.kind && x.kind !== "user_statement" && x.kind !== "agent_reasoning");
    const body = (signals.length ? signals : extracted.slice(0, 6))
      .map((x) => `${x.role}: ${x.text.slice(0, 280)}`).join("\n").slice(0, 6000);
    await core.dbQuery(`UPDATE session_index SET summary_roles=$2, role_extracted_at=now() WHERE id=$1`, [s.id, body]);
    for (const x of extracted) {
      await core.dbQuery(
        `INSERT INTO session_raw_lines (session_id, role, seq, text, kind, language, time_created)
         VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::bigint IS NULL THEN NULL ELSE to_timestamp($7::bigint/1000.0) END)
         ON CONFLICT DO NOTHING`,
        [s.id, x.role, x.seq, x.text, x.kind, x.language, x.time_created || null],
      );
    }
    enriched++; lines += extracted.length;
  }
  await core.audit("history.role_enrich", "opencode.db", { enriched, lines });
  return { ok: true, sessions_enriched: enriched, lines_stored: lines, original_db_read_only: true };
}

export async function rawSession(id, { limit = 100, offset = 0, role, kind } = {}) {
  const total = (await core.dbQuery("SELECT count(*)::int AS n FROM session_raw_lines WHERE session_id=$1", [id])).rows[0].n;
  const rows = (await core.dbQuery(
    `SELECT role, seq, text, time_created FROM session_raw_lines
     WHERE session_id=$1 AND ($2::text IS NULL OR role=$2) AND ($3::text IS NULL OR kind=$3)
     ORDER BY seq LIMIT $4 OFFSET $5`,
    [id, role || null, kind || null, Math.min(limit, 300), offset],
  )).rows;
  const kinds = (await core.dbQuery(
    `SELECT kind, count(*)::int AS n FROM session_raw_lines WHERE session_id=$1 GROUP BY 1 ORDER BY n DESC`, [id],
  )).rows;
  return { ok: true, session_id: id, total, returned: rows.length, lines: rows, kinds };
}
