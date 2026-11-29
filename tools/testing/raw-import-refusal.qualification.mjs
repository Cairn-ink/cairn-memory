import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use installed R2 and previous-head checkouts with these four test files copied in.
const [r2, previous] = process.argv.slice(2);
if (!r2 || !previous || process.argv.length !== 4) {
  throw new Error("Usage: node tools/testing/raw-import-refusal.qualification.mjs <r2-checkout> <previous-head-checkout>");
}
const current = fileURLToPath(new URL("../..", import.meta.url));
const suites = [
  ["core", "service-import-raw-refusal", { r2: [
    "a text-only Raw retry with unavailable digest evidence reports no forgotten position",
    "a successful text-only Raw retry survives a key lookup failure",
  ], previous: [
    "a successful text-only Raw retry forwards a legacy Core exact HMAC",
  ] }],
  ["adapter-memory", "forgotten-import-refusals", { r2: [
    "Memory refused import with a missing shingle key and no definite match",
  ], previous: [
    "Memory denies a prepared sentence cap with a usable active key and a SHA-only fact",
    "Memory denies a prepared sentence cap when only original signing fails",
  ] }],
  ["adapter-sqlite", "forgotten-import-refusals", { r2: [
    "SQLite refused import with a missing shingle key and no definite match",
    "SQLite deny-only stub checks missing shingle key",
    "SQLite deny-only stub checks prepared sentence cap",
  ], previous: [
    "SQLite deny-only stub checks forwarded legacy Core exact HMAC",
  ] }],
  ["adapter-postgres", "forgotten-source-regressions", { r2: [
    "refused Postgres import checks original passage with a missing shingle key",
    "refused Postgres import checks exact digest with a missing shingle key",
    "refused Postgres import checks later copy with a missing shingle key",
    "refused Postgres import denies a legacy Core exact HMAC when the text-only snapshot refuses",
    "refused Postgres import rolls back other addresses when the archived address lacks its key",
  ], previous: [
    "refused Postgres import denies a legacy Core exact HMAC when the text-only snapshot succeeds",
    "refused Postgres import denies a legacy Core exact HMAC when the text-only snapshot refuses",
    "refused Postgres import denies a prepared cap when only original shingle signing fails",
    "refused Postgres import rolls back other addresses when the archived address lacks its key",
  ] }],
];

function run(root, name, suite) {
  const env = { ...process.env };
  delete env.CAIRN_MCP_TOKEN;
  delete env.CORE_PG_TEST_URL;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `test/${suite}.test.mjs`],
    { cwd: resolve(root, "packages", name), encoding: "utf8", env });
  if (result.error) throw result.error;
  const counts = Object.fromEntries([...result.stdout.matchAll(/^# (tests|pass|fail|skipped) (\d+)$/gmu)]
    .map(([, label, count]) => [label, Number(count)]));
  const failures = [...result.stdout.matchAll(/^not ok \d+ - (.+)$/gmu)].map(([, title]) => title);
  return { exitCode: result.status, ...counts, failures };
}

const comparison = suites.map(([name, suite, failures]) => {
  const runs = Object.fromEntries(Object.entries({ r2, previous, fixed: current }).map(([label, checkout]) =>
    [label, run(checkout, name, suite)]));
  for (const [label, result] of Object.entries(runs)) {
    const expected = failures[label] ?? [];
    const context = `${name} ${label}`;
    assert.deepEqual(result.failures, expected, context);
    assert.equal(result.exitCode, Number(expected.length > 0), context);
    assert.equal(result.fail, expected.length, context);
    assert.equal(result.tests, runs.fixed.tests, context);
    assert.equal(result.pass, result.tests - expected.length, context);
    assert.equal(result.skipped, 0, context);
  }
  return { package: name, ...runs };
});
console.log(JSON.stringify(comparison, null, 2));
