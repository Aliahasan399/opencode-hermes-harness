import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const CORE_URL = new URL("../src/core.js", import.meta.url).href;
const TEST_DB = "opencode_memory_test";

function runProbe({ dbName, expectDb, mode = "write", project }) {
  const script = mode === "write"
    ? `const core=await import(process.env.CORE_URL);
       try {
         const m=await core.saveMemory({layer:'session',project_id:process.env.GUARD_PROJECT,title:'guard test',content:'synthetic guard test',noEmbed:true});
         console.log('WRITE_OK '+m.id);
         await core.dbQuery('DELETE FROM memory WHERE id=$1',[m.id]);
         console.log('CLEANED');
       } catch(e){ console.log('REFUSED '+String(e?.message||e)); process.exitCode=2; }
       await core.close();`
    : `const core=await import(process.env.CORE_URL);
       const j=await core.health();
       const db=(await core.dbQuery('SELECT current_database() AS db')).rows[0].db;
       console.log('READ_OK '+db+' pgvector='+j.pgvector);
       await core.close();`;
  const env = { ...process.env, CORE_URL, GUARD_PROJECT: project || `guard-test-${Date.now()}` };
  if (dbName === null) delete env.MEMORY_DB_NAME; else env.MEMORY_DB_NAME = dbName;
  if (expectDb === null) delete env.HARNESS_EXPECT_DB; else env.HARNESS_EXPECT_DB = expectDb;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env, encoding: "utf8", timeout: 120000,
  });
}

test("guard PASS: correct test identity allows writes through the pool", () => {
  const r = runProbe({ dbName: TEST_DB, expectDb: TEST_DB, mode: "write" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /WRITE_OK/);
  assert.match(r.stdout, /CLEANED/);
});

test("guard FAIL-CLOSED: test mode with wrong expectation refuses before write", () => {
  const r = runProbe({ dbName: TEST_DB, expectDb: "opencode_memory", mode: "write" });
  assert.equal(r.status, 2, r.stderr || r.stdout);
  assert.match(r.stdout + r.stderr, /refused: test mode requires/);
  assert.doesNotMatch(r.stdout, /WRITE_OK/);
});

test("guard FAIL-CLOSED: test mode with missing expectation refuses before write", () => {
  const r = runProbe({ dbName: TEST_DB, expectDb: null, mode: "write" });
  assert.equal(r.status, 2, r.stderr || r.stdout);
  assert.match(r.stdout + r.stderr, /refused: test mode requires/);
  assert.doesNotMatch(r.stdout, /WRITE_OK/);
});

test("guard FAIL-CLOSED: production name with test expectation refuses", () => {
  const r = runProbe({ dbName: "opencode_memory", expectDb: TEST_DB, mode: "read" });
  assert.notEqual(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout + r.stderr, /refused/);
  assert.doesNotMatch(r.stdout, /READ_OK/);
});

test("backward compatible: unrestricted normal mode still reads production", () => {
  const r = runProbe({ dbName: null, expectDb: null, mode: "read" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /READ_OK opencode_memory pgvector=true/);
});

test("backward compatible: matching production expectation still reads production", () => {
  const r = runProbe({ dbName: "opencode_memory", expectDb: "opencode_memory", mode: "read" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /READ_OK opencode_memory pgvector=true/);
});
