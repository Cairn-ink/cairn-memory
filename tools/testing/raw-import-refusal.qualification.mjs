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
  ], previous: [
    "a successful text-only Raw retry aborts on a key lookup failure",
    "a text-only Raw retry forwards the prepared sentence cap with fingerprint keys disabled",
  ] }],
  ["adapter-memory", "forgotten-import-refusals", { r2: [
    "Memory refused import with a missing shingle key and no definite match",
  ] }],
  ["adapter-sqlite", "forgotten-import-refusals", { r2: [
    "SQLite refused import with a missing shingle key and no definite match",
    "SQLite deny-only stub checks missing shingle key",
  ], previous: [
    "SQLite deny-only stub checks prepared sentence cap",
  ] }],
  ["adapter-postgres", "forgotten-source-regressions", { r2: [
    "refused Postgres import checks original passage with a missing shingle key",
    "refused Postgres import checks exact digest with a missing shingle key",
    "refused Postgres import checks later copy with a missing shingle key",
    "refused Postgres import denies a legacy Core exact HMAC when the text-only snapshot refuses",
    "refused Postgres import commits the definite denial when another archived address lacks its key",
  ], previous: [
    "refused Postgres import commits the definite denial when another archived address lacks its key",
    "refused Postgres import commits the prepared cap without a failing owner-key SELECT",
    "refused Postgres import matches the original hosted-current exact HMAC",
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
  const cases = [...result.stdout.matchAll(/^(ok|not ok) \d+ - (.+)$/gmu)].map(([, status, title]) =>
    ({ title, status: status === "ok" ? "pass" : "fail" }));
  const failures = cases.filter(({ status }) => status === "fail").map(({ title }) => title);
  return { summary: { exitCode: result.status, ...counts, failures }, cases };
}

const comparison = suites.map(([name, suite, failures]) => {
  const runs = Object.fromEntries(Object.entries({ r2, previous, fixed: current }).map(([label, checkout]) =>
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
