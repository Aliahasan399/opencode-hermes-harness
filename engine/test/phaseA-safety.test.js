// Phase A — A1/A2/A3/A4 integration tests. Isolated test DB only.
// Run:
//   MEMORY_DB_NAME=opencode_memory_test HARNESS_EXPECT_DB=opencode_memory_test \
//   node --test test/phaseA-safety.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.MEMORY_DB_NAME = process.env.MEMORY_DB_NAME || "opencode_memory_test";
process.env.HARNESS_EXPECT_DB = process.env.HARNESS_EXPECT_DB || "opencode_memory_test";
process.env.HARNESS_SEMANTIC_LLM = "0";

let core, pipe, intel;
async function load() {
  if (!core) {
    core = await import("../src/core.js");
    pipe = await import("../src/learningPipeline.js");
    intel = await import("../src/learningIntelligence.js");
  }
  return { core, pipe, intel };
}
const uniq = () => `pa-${Date.now()}-${randomUUID().slice(0, 8)}`;
const lines = (marker) => ([
  { seq: 1, role: "USER", text: `Fix the failing check ${marker}` },
  { seq: 2, role: "ASSISTANT", text: "I will change the code and rerun the test." },
  { seq: 3, role: "TOOL", tool: "shell", text: `1 passed 0 failed ${marker}`, metadata: { exit: 0 } },
]);

function fakeModules({ outcome, extract, record, detect }) {
  const captured = [];
  const exp = {
    extractExperiences: extract || (async () => ({ experiences: [{
      signature: `sig-${uniq()}`, category: "success", problem: "p", approach: "a",
      outcome: "success", verification: "verified", confidence_hint: 0.9,
      evidence: [{ seq: 3, role: "TOOL", tool: "shell", excerpt: "1 passed" }],
      reusability: "project",
    }], degraded: [] })),
    recordLearningExperience: record || (async (args) => { captured.push(args); return { ok: true, id: randomUUID(), created: true }; }),
  };
  const intelMod = {
    analyzeOutcome: outcome || (() => ({ ok: true, outcome: "success", verified: false, reason: "no explicit marker" })),
    detectPatterns: detect || (async () => ({ patterns: [] })),
  };
  return { exp, intelMod, captured };
}

// ---- A1: analyzeOutcome is consumed ----------------------------------------
test("A1.1 strict failure forces an extracted verified record to observed", async () => {
  const { pipe } = await load();
  const project = uniq();
  const { exp, intelMod, captured } = fakeModules({});
  const r = await pipe.runLearningPipeline({
    session_id: `s-${uniq()}`, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.ok, true);
  assert.equal(captured[0].verification, "observed");
});

test("A1.2 strict verified + heuristic verified preserves verified", async () => {
  const { pipe } = await load();
  const project = uniq();
  const { exp, intelMod, captured } = fakeModules({
    outcome: () => ({ ok: true, outcome: "success", verified: true, reason: "marker" }),
  });
  await pipe.runLearningPipeline({
    session_id: `s-${uniq()}`, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(captured[0].verification, "verified");
});

test("A1.3 strict verified cannot promote a heuristic observed record", async () => {
  const { pipe } = await load();
  const project = uniq();
  const { exp, intelMod, captured } = fakeModules({
    outcome: () => ({ ok: true, outcome: "success", verified: true, reason: "marker" }),
  });
  exp.extractExperiences = async () => ({ experiences: [{
    signature: `sig-${uniq()}`, category: "success", problem: "p", approach: "a",
    outcome: "success", verification: "observed", confidence_hint: 0.7,
    evidence: [{ seq: 3, role: "TOOL", excerpt: "1 passed" }], reusability: "project",
  }], degraded: [] });
  await pipe.runLearningPipeline({
    session_id: `s-${uniq()}`, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(captured[0].verification, "observed");
});

test("A1.4 malformed outcome analysis remains unverified", async () => {
  const { pipe } = await load();
  const project = uniq();
  const { exp, intelMod, captured } = fakeModules({
    outcome: () => ({ ok: false, reason: "malformed" }),
  });
  const r = await pipe.runLearningPipeline({
    session_id: `s-${uniq()}`, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.ok, true);
  assert.equal(captured[0].verification, "observed");
});

// ---- A2: pipeline status and required failures ------------------------------
test("A2.1 required extraction failure yields partial, never done", async () => {
  const { pipe, core: db } = await load();
  const project = uniq();
  const sid = `s-${uniq()}`;
  const { exp, intelMod } = fakeModules({
    extract: async () => { throw new Error("boom"); },
  });
  const r = await pipe.runLearningPipeline({
    session_id: sid, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.ok, false);
  assert.equal(r.partial, true);
  assert.ok(r.result.required_failures.includes("extractExperiences"));
  const row = (await db.dbQuery(
    "SELECT status FROM learning_pipeline_run WHERE session_id=$1 AND transcript_sequence=$2", [sid, 1],
  )).rows[0];
  assert.equal(row.status, "partial");
});

test("A2.2 optional pattern failure does not fail the pipeline", async () => {
  const { pipe } = await load();
  const project = uniq();
  const { exp, intelMod } = fakeModules({
    detect: async () => { throw new Error("patterns down"); },
  });
  const r = await pipe.runLearningPipeline({
    session_id: `s-${uniq()}`, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.ok, true);
  assert.equal(r.partial, false);
});

// ---- A3: leases and idempotency --------------------------------------------
test("A3.1 an active lease is not overwritten", async () => {
  const { pipe, core: db } = await load();
  const project = uniq();
  const sid = `s-${uniq()}`;
  await db.dbQuery(
    `INSERT INTO learning_pipeline_run (project_id, session_id, transcript_sequence, status, result, attempts)
     VALUES ($1,$2,1,'processing','{"_lease":{"owner":"other"}}'::jsonb,1)`,
    [project, sid],
  );
  const { exp, intelMod } = fakeModules({});
  const r = await pipe.runLearningPipeline({
    session_id: sid, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.reason, "lease_held");
});

test("A3.2 an expired lease is reclaimed", async () => {
  const { pipe, core: db } = await load();
  const project = uniq();
  const sid = `s-${uniq()}`;
  await db.dbQuery(
    `INSERT INTO learning_pipeline_run (project_id, session_id, transcript_sequence, status, result, attempts, updated_at)
     VALUES ($1,$2,1,'processing','{"_lease":{"owner":"stale"}}'::jsonb,1, now() - interval '1 hour')`,
    [project, sid],
  );
  const { exp, intelMod } = fakeModules({});
  const r = await pipe.runLearningPipeline({
    session_id: sid, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  });
  assert.equal(r.ok, true);
});

test("A3.3 repeated execution is idempotent (done duplicate)", async () => {
  const { pipe } = await load();
  const project = uniq();
  const sid = `s-${uniq()}`;
  const { exp, intelMod } = fakeModules({});
  const args = {
    session_id: sid, project_id: project, lines: lines(uniq()), sequence: 1,
    _load: async (name) => (name === "learningExperience" ? exp : name === "learningIntelligence" ? intelMod : null),
  };
  const first = await pipe.runLearningPipeline(args);
  const second = await pipe.runLearningPipeline(args);
  assert.equal(first.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.status, "done");
});

// ---- A2: feedback dedup concurrency ----------------------------------------
test("A2.3 concurrent identical feedback inserts one row", async () => {
  const { pipe, core: db } = await load();
  const project = uniq();
  const args = {
    project_id: project, verdict: "confirmed", explicit_feedback: true,
    reason: `reason-${uniq()}`, evidence: [`ev-${uniq()}`],
  };
  const [a, b] = await Promise.all([pipe.recordFeedback(args), pipe.recordFeedback(args)]);
  const rows = (await db.dbQuery(
    "SELECT id FROM learning_feedback WHERE project_id=$1 AND reason=$2", [project, args.reason],
  )).rows;
  assert.equal(rows.length, 1, "duplicate feedback rows were created");
  assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
});

// ---- A2: pattern/evidence consistency --------------------------------------
test("A2.4 pattern evidence is consistent and merged evidence is preserved", async () => {
  const { core: db } = await load();
  const project = uniq();
  const sig = `sig-${uniq()}`;
  const mk = async (marker, signature) => {
    const id = randomUUID();
    await db.dbQuery(
      `INSERT INTO learning_record (id, project_id, session_id, signature, category, problem, approach,
         outcome, verification, confidence, evidence, status)
       VALUES ($1,$2,$3,$4,'pattern',$5,'a','success','observed',0.6,'[]'::jsonb,'active')`,
      [id, project, `sess-${uniq()}`, signature, `problem ${marker}`],
    );
  };
  // Case variants normalize to the same signature but remain distinct under the
  // case-sensitive unique constraint, so grouping is exercised without a conflict.
  await mk("one", sig);
  await mk("two", sig.toUpperCase());
  const first = await intel.detectPatterns({ project_id: project, limit: 20 });
  assert.equal(first.ok, true);
  const pattern = first.patterns[0];
  assert.ok(pattern, "pattern not created");
  const evCount = (await db.dbQuery(
    "SELECT count(*)::int n FROM pattern_evidence WHERE pattern_id=$1 AND project_id=$2", [pattern.id, project],
  )).rows[0].n;
  assert.equal(evCount, 2);
  assert.ok(Array.isArray(pattern.evidence) && pattern.evidence.length >= 2);

  await mk("three", sig.replace(/^sig/, "sIg"));
  const second = await intel.detectPatterns({ project_id: project, limit: 20 });
  const pattern2 = second.patterns.find((p) => p.id === pattern.id);
  assert.ok(pattern2.evidence.length >= 3, "merged evidence was lost on conflict update");
});

// ---- A4: cross-project isolation -------------------------------------------
test("A4.1 explainLearning does not disclose another project's pattern evidence", async () => {
  const { core: db } = await load();
  const projectA = uniq();
  const projectB = uniq();
  const patternId = randomUUID();
  await db.dbQuery(
    `INSERT INTO pattern (id, kind, pattern_key, description, occurrences, sessions, projects,
       evidence, confidence, verified, status, distinct_sessions)
     VALUES ($1,'technical_knowledge',$2,'shared',2,'{s1,s2}'::text[],$3::text[],
       $4::jsonb,0.6,false,'hypothesis',2)`,
    [patternId, `key-${uniq()}`, [projectA, projectB],
      JSON.stringify([
        { project: projectA, excerpt: "A-PRIVATE-EXCERPT" },
        { project: projectB, excerpt: "B-PRIVATE-EXCERPT" },
      ])],
  );
  await db.dbQuery(
    `INSERT INTO pattern_evidence (pattern_id, session_id, project_id, excerpt) VALUES
       ($1,'s1',$2,'A-PRIVATE-EXCERPT'), ($1,'s2',$3,'B-PRIVATE-EXCERPT')`,
    [patternId, projectA, projectB],
  );
  const integration = await import("../src/learningIntegration.js");
  const r = await integration.explainLearning({ project_id: projectA, pattern_id: patternId });
  assert.equal(r.ok, true);
  const blob = JSON.stringify(r.supports);
  assert.match(blob, /A-PRIVATE-EXCERPT/);
  assert.doesNotMatch(blob, /B-PRIVATE-EXCERPT/);
});

test("close pool", async () => {
  const { core: db } = await load();
  await db.close();
});