// Phase D1 — deterministic learning classification tests. No skill writes.
// Run: node --test test/phaseD1-skill-classification.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { classifyLearning } from "../src/skillEvolution.js";

const skill = (id, name, description) => ({ id, name, description, path: `/tmp/${id}/SKILL.md`, scope: "project", host_compatible: true });
const rec = (over = {}) => ({ id: "lr-1", project_id: "proj-1", signature: "sig", problem: "problem", approach: "approach", outcome: "success", confidence: 0.9, ...over });

test("D1.C1 a project fact maps to memory", () => {
  const r = classifyLearning({ learning_record: rec({ problem: "redis maxmemory policy is allkeys-lru" }), project_id: "proj-1", skills: [] });
  assert.equal(r.classification, "memory");
  assert.equal(r.not_applied, true);
});

test("D1.C2 reusable method matching an existing skill maps to existing_skill", () => {
  const s = [skill("git-release", "Git Release", "Prepare release notes, version bump, changelog")];
  const r = classifyLearning({ learning_record: rec({ problem: "release procedure", approach: "how to prepare release notes and version bump changelog" }), project_id: "proj-1", skills: s });
  assert.equal(r.classification, "existing_skill");
  assert.equal(r.matching_skill_id, "git-release");
  assert.ok(r.match_score >= 0.5);
});

test("D1.C3 reusable unmatched method maps to new_skill candidate", () => {
  const r = classifyLearning({ learning_record: rec({ problem: "deploy procedure", approach: "how to deploy the service with rollback and health checks" }), project_id: "proj-1", skills: [] });
  assert.equal(r.classification, "new_skill");
  assert.equal(r.not_applied, true);
});

test("D1.C4 low-confidence noise maps to neither", () => {
  const r = classifyLearning({ learning_record: rec({ confidence: 0.2, problem: "random thought" }), project_id: "proj-1", skills: [] });
  assert.equal(r.classification, "neither");
});

test("D1.C5 ambiguous match is deferred", () => {
  const s = [skill("deploy", "Deploy", "deployment health checks")];
  const r = classifyLearning({ learning_record: rec({ problem: "deployment", approach: "deployment health checks procedure" }), project_id: "proj-1", skills: s });
  // Either strong existing_skill or deferred; must not be new_skill when a related skill exists.
  assert.notEqual(r.classification, "new_skill");
});

test("D1.C6 missing provenance is not trusted", () => {
  const r = classifyLearning({ learning_record: rec({ project_id: "" }), project_id: "", skills: [] });
  assert.equal(r.ok, false);
  assert.equal(r.classification, "neither");
});

test("D1.C7 classification never writes files", () => {
  const before = process.cwd();
  const r = classifyLearning({ learning_record: rec({ problem: "procedure", approach: "how to build and test" }), project_id: "proj-1", skills: [] });
  assert.equal(r.not_applied, true);
  assert.equal(process.cwd(), before);
});