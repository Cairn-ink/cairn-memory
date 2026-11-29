import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use installed R2 and round-1 checkouts with these four test files copied in.
const [r2, previous] = process.argv.slice(2);
if (!r2 || !previous || process.argv.length !== 4) {
  throw new Error("Usage: node tools/testing/raw-import-refusal.qualification.mjs <r2-checkout> <previous-head-checkout>");
}
const current = fileURLToPath(new URL("../..", import.meta.url));
const suites = [
  ["core", "service-import-raw-refusal", { r2: [
    "a text-only Raw retry with unavailable digest evidence reports no forgotten position",
  ], previous: [
    "a text-only Raw retry forwards a deterministic Core HMAC denial with a working key",
    "a text-only Raw retry forwards a deterministic hosted SHA denial with a working key",
  ] }],
  ["adapter-memory", "forgotten-import-refusals", { r2: [
    "Memory refused import with a missing shingle key and no definite match",
    "Memory commits the refused import with a definite address and a key-only address",
    "Memory commits a refused import without a key-only denial after a lookup failure",
    "Memory commits a refused import without a key-only denial after a signing failure",
    "a filtered core position does not add a Memory adapter key read",
  ], previous: [
    "Memory commits the refused import with only a key-only address",
    "Memory commits a refused import without a key-only denial after a lookup failure",
    "Memory commits a refused import without a key-only denial after a signing failure",
    "a filtered core position does not add a Memory adapter key read",
  ] }],
  ["adapter-sqlite", "forgotten-import-refusals", { r2: [
    "SQLite refused import with a missing shingle key and no definite match",
    "SQLite deny-only stub checks missing shingle key",
    "SQLite commits the refused import with a definite address and a key-only address",
  ], previous: [
    "SQLite commits the refused import with only a key-only address",
  ] }],
  ["adapter-postgres", "forgotten-source-regressions", { r2: [
    "refused Postgres import checks original passage with a missing shingle key",
    "refused Postgres import checks exact digest with a missing shingle key",
    "refused Postgres import checks later copy with a missing shingle key",
    "Postgres recovery uses the original purge limit and checks every unarchived address",
  ], previous: [
    "refused Postgres import checks a legacy Core exact HMAC when the text-only snapshot refuses",
    "refused Postgres import preserves the archived fail-closed denial when its exact key is absent",
    "refused Postgres import rolls back when a later copy only forwards a cap",
    "refused Postgres import keeps the hosted-current HMAC handoff with a short original",
    "refused Postgres import keeps the hosted-current HMAC handoff with a long original",
    "Postgres recovery uses the original purge limit and checks every unarchived address",
    "a filtered core position preserves Postgres denial ordering and key-read counts",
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
  const cases = [];
  for (const line of result.stdout.split("\n")) {
    const verdict = /^(ok|not ok) \d+ - (.+)$/u.exec(line);
    if (verdict) cases.push({ title: verdict[2], status: verdict[1] === "ok" ? "pass" : "fail" });
    const diagnostic = /^# (committed denials|forwarded positions): (\d+)$/u.exec(line);
    if (diagnostic) cases.at(-1)[diagnostic[1]] = Number(diagnostic[2]);
  }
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
    if (name === "adapter-memory" || name === "adapter-sqlite") {
      assert.deepEqual(cases.flatMap(test => test["committed denials"] ?? []), label === "r2" ? [1, 2] : [0, 1], context);
    }
    if (name === "adapter-postgres") {
      assert.equal(cases.at(-1)["forwarded positions"], Number(label === "r2"), context);
    }
  }
  return {
    package: name,
    ...Object.fromEntries(Object.entries(runs).map(([revision, { summary }]) => [revision, summary])),
    cases: titles.map((title, index) => {
      const observations = {};
      for (const [revision, { cases }] of Object.entries(runs)) {
        const { status, title: _title, ...diagnostics } = cases[index];
        if (Object.keys(diagnostics).length) observations[revision] = diagnostics;
      }
      return {
        title,
        ...Object.fromEntries(Object.entries(runs).map(([revision, { cases }]) => [revision, cases[index].status])),
        ...(Object.keys(observations).length && { observations }),
      };
    }),
  };
});
console.log(JSON.stringify(comparison, null, 2));
