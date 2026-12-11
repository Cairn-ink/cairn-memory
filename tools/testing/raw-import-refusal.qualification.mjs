import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use installed baseline checkouts with the four suites below copied from the fix.
const [r2, round2] = process.argv.slice(2);
if (!r2 || !round2 || process.argv.length !== 4) {
  throw new Error("Usage: node tools/testing/raw-import-refusal.qualification.mjs <aeb289a2-checkout> <594a55691-checkout>");
}
const current = fileURLToPath(new URL("../..", import.meta.url));
const suites = [
  ["core", "service-import-raw-refusal", { round2: [
    "a text-only Raw retry with unavailable legacy digest evidence forwards a forgotten position without a definite match",
  ] }],
  ["adapter-memory", "forgotten-import-refusals", { round2: [
    "Memory refused import with a missing shingle key and no definite match",
    "Memory commits denials with a missing shingle key for an unrelated turn",
    "Memory commits denials with a missing shingle key for a mixed batch",
    "Memory commits a refused-import denial after a key lookup failure",
    "Memory commits a refused-import denial after a key signing failure",
    "a core-forwarded position records a Memory denial without an adapter key read",
  ] }],
  ["adapter-sqlite", "forgotten-import-refusals", { round2: [
    "SQLite refused import with a missing shingle key and no definite match",
    "SQLite deny-only stub checks missing shingle key",
    "SQLite commits denials with a missing shingle key for an unrelated turn",
    "SQLite commits denials with a missing shingle key for a mixed batch",
  ] }],
  ["adapter-postgres", "forgotten-source-regressions", { r2: [
    "refused Postgres import checks original passage with a missing shingle key",
    "refused Postgres import checks exact digest with a missing shingle key",
    "refused Postgres import checks later copy with a missing shingle key",
    "Postgres recovery uses the original purge limit and checks every unarchived address",
    "Postgres recovers a long hosted-current original from a later copy at the same address",
    "Postgres recovery uses the purge matcher when the original equals the prepared text",
  ], round2: [
    "a core-forwarded position records a Postgres denial without an adapter key read",
    "Postgres recovery uses the purge matcher when the original equals the prepared text",
  ] }],
];

function run(root, name, suite) {
  const env = { ...process.env };
  delete env.CAIRN_MCP_TOKEN;
  delete env.CORE_PG_TEST_URL;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `test/${suite}.test.mjs`],
    { cwd: resolve(root, "packages", name), encoding: "utf8", env });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, name);
  const counts = Object.fromEntries([...result.stdout.matchAll(/^# (tests|pass|fail|skipped|todo) (\d+)$/gmu)]
    .map(([, label, count]) => [label, Number(count)]));
  const cases = [];
  for (const line of result.stdout.split("\n")) {
    const verdict = /^(ok|not ok) \d+ - (.+)$/u.exec(line);
    if (verdict) cases.push({ title: verdict[2], status: verdict[1] === "ok" ? "pass" : "fail" });
  }
  const failures = cases.filter(({ status }) => status === "fail").map(({ title }) => title);
  return { summary: { exitCode: result.status, ...counts, failures }, cases };
}

const comparison = suites.map(([name, suite, failures]) => {
  const runs = Object.fromEntries(Object.entries({ r2, round2, fixed: current }).map(([label, checkout]) =>
    [label, run(checkout, name, suite)]));
  const titles = runs.fixed.cases.map(({ title }) => title);
  assert.equal(titles.length, new Set(titles).size, name);
  for (const [label, { summary: result, cases }] of Object.entries(runs)) {
    const expected = failures[label] ?? [];
    const context = `${name} ${label}`;
    assert.deepEqual(result.failures, expected, context);
    assert.equal(result.exitCode, Number(expected.length > 0), context);
    assert.equal(result.fail, expected.length, context);
    assert.equal(result.tests, titles.length, context);
    assert.deepEqual(cases.map(({ title }) => title), titles, context);
    assert.equal(result.pass, result.tests - expected.length, context);
    assert.equal(result.skipped, 0, context);
    assert.equal(result.todo, 0, context);
  }
  return {
    package: name,
    ...Object.fromEntries(Object.entries(runs).map(([revision, { summary }]) => [revision, summary])),
    cases: titles.map((title, index) => ({
      title,
      ...Object.fromEntries(Object.entries(runs).map(([revision, { cases }]) => [revision, cases[index].status])),
    })),
  };
});
console.log(JSON.stringify(comparison, null, 2));
