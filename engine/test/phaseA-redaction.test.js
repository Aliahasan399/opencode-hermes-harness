// Phase A — A5 redaction unit tests. Pure functions; no database.
// Run: node --test test/phaseA-redaction.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { redact, looksSensitive } from "../src/core.js";

const SECRETS = [
  "DB_PASSWORD=supersecret123",
  "PASSWORD: hunter2secret",
  "API_KEY=abcdef123456",
  "ACCESS_TOKEN=tokenvalue123",
  "CLIENT_SECRET=clientsecretvalue",
  '{"password":"jsonsecret123"}',
  '{"db_password":"jsonsecret456"}',
  "Authorization: Bearer abcdef1234567890",
  "line1\nDB_PASSWORD=multilineSecret1\nline3",
];

test("A5.1 password assignment variants are redacted", () => {
  for (const s of SECRETS) {
    const out = redact(s);
    assert.ok(!/supersecret123|hunter2secret|abcdef123456|tokenvalue123|clientsecretvalue|jsonsecret123|jsonsecret456|abcdef1234567890|multilineSecret1/.test(out), `secret leaked: ${s}`);
    assert.ok(/\[REDACTED/.test(out), `no redaction marker: ${s}`);
  }
});

test("A5.2 field names are preserved when safe", () => {
  const out = redact("DB_PASSWORD=supersecret123");
  assert.match(out, /DB_PASSWORD=\[REDACTED\]/);
  const json = redact('{"password":"jsonsecret123"}');
  assert.match(json, /"password":"\[REDACTED\]"/);
});

test("A5.3 short values and unrelated identifiers are not destroyed", () => {
  assert.equal(redact("token: abc"), "token: abc");
  assert.equal(redact("tokenization: 1234567"), "tokenization: 1234567");
  assert.equal(redact("the password is optional"), "the password is optional");
});

test("A5.4 looksSensitive detects the same credential shapes", () => {
  for (const s of SECRETS) assert.equal(looksSensitive(s), true, `not sensitive: ${s}`);
  assert.equal(looksSensitive("tokenization: 1234567"), false);
});

test("A5.5 redaction is stable and idempotent", () => {
  const once = redact("DB_PASSWORD=supersecret123");
  assert.equal(redact(once), once);
});