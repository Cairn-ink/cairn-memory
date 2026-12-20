// Each supplied tree has the same unmarked consumer fixture. Run inside the
// hosted scratch runner so the test owns creation and disposal of its schemas.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const [base, head] = process.argv.slice(2);
assert.ok(base && head, "Pass the base and head roots");
const fixtures = ["unmarked", "ring"].map(name => "packages/adapter-postgres/test/hydrate-" + name + "-postgres.test.mjs");
for (const fixture of [...fixtures, "packages/adapter-postgres/test/masked-hydrate-fixture.mjs"])
assert.deepEqual(readFileSync(resolve(base, fixture)), readFileSync(resolve(head, fixture)));

function profiles(tree) {
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...fixtures], {
    cwd: tree, encoding: "utf8", timeout: 300_000,
  });
  if (child.status !== 0) {
    console.error(child.stdout, child.stderr);
    throw child.error ?? new Error("hydrate twin rc " + child.status);
  }
  const cases = new Map();
  for (const match of child.stdout.matchAll(/HYDRATE_PROFILE (\{.*\})/gu)) {
    const { shape, step, ...counts } = JSON.parse(match[1]);
    const name = shape + "/" + step;
    assert.ok(!cases.has(name));
    cases.set(name, counts);
  }
  assert.equal(cases.size, 12, "Each consumer in both unmarked shapes must run");
  return cases;
}

const reference = profiles(base);
const current = profiles(head);
const results = [];
for (const shape of ["empty", "unmarked", "ring", "outage"]) {
  for (const step of ["recall", "read", "omit"]) {
    const name = shape + "/" + step;
    const before = reference.get(name);
    const after = current.get(name);
    assert.ok(before && after, name);
    results.push({ name, base: before, head: after });
  }
}
console.log(JSON.stringify(results));
for (const { name, base, head } of results) {
  assert.deepEqual(head, base, name + " added SQL, provider calls or signatures");
  assert.deepEqual(head.mask, { preparation: 0, reader: 0, signing: 0 });
}
