import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use an installed baseline checkout with the appended test blocks copied in.
const baseline = process.argv[2];
if (!baseline || process.argv.length !== 3) {
  throw new Error("Usage: node tools/testing/raw-import-refusal.qualification.mjs <baseline-checkout>");
}
const current = fileURLToPath(new URL("../..", import.meta.url));
const suites = [
  ["core", "service-import-raw-refusal", [
    "a text-only Raw retry with unavailable digest evidence reports no forgotten position",
  ]],
  ["adapter-memory", "forgotten-import-refusals", [
    "Memory refused import with a missing shingle key and no definite match",
  ]],
  ["adapter-sqlite", "forgotten-import-refusals", [
    "SQLite refused import with a missing shingle key and no definite match",
  ]],
  ["adapter-postgres", "forgotten-source-regressions", [
    "refused Postgres import checks original passage with a missing shingle key",
    "refused Postgres import checks exact digest with a missing shingle key",
    "refused Postgres import checks later copy with a missing shingle key",
  ]],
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
  const base = run(baseline, name, suite);
  const fixed = run(current, name, suite);
  assert.deepEqual(base.failures, failures, `${name} base failures`);
  assert.equal(base.exitCode, 1);
  assert.equal(base.fail, failures.length);
  assert.equal(base.skipped, 0);
  assert.equal(fixed.exitCode, 0);
  assert.equal(fixed.tests, base.tests);
  assert.equal(fixed.pass, fixed.tests);
  assert.equal(fixed.skipped, 0);
  return { package: name, base, fixed };
});
console.log(JSON.stringify(comparison, null, 2));
