import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Each child runs the real cases against one in-memory substitution. A load
// failure, a missing injection site or an unrelated assertion cannot qualify.
const substitutions = [
  ["identity", "alias-removal", "return removed;", "return removed;", "one-hop", ""],
  ["raw", "raw-read", "|| withholdsRawSource(", "|| false && withholdsRawSource(", "one-hop", "Pair still read"],
  ["cards", "document-card-visibility", "function withheld(source, checks) {",
    "function withheld(source, checks) { return false;", "one-hop", "Card after removal"],
  ["send", "capture", "policy.withholdsRawSource({ ...key,", "false && policy.withholdsRawSource({ ...key,",
    "one-hop-upgrade", "late desktop messages"],
  ["receipt", "suppressions", "withholdsReceipt(receipt, key, legacyKey) {",
    "withholdsReceipt(receipt, key, legacyKey) { return false;", "one-hop-upgrade", "receipt coverage"],
  ["legacy", "alias-removal", "if (unresolved &&", "if (false &&", "one-hop-upgrade", "unresolved scope"],
];
for (const [name, module, before, after, suite, failure] of substitutions) {
  test("alias visibility substitution " + name, () => {
    const loader = `
      import { registerHooks } from "node:module";
      import { readFileSync } from "node:fs";
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/adapter-sqlite/src/${module}.mjs")) return next(url, context);
        const source = readFileSync(new URL(url), "utf8");
        if (!source.includes(${JSON.stringify(before)})) throw Error("missing site");
        console.error("injected ${name}");
        return { format:"module", shortCircuit:true,
          source:source.replace(${JSON.stringify(before)}, ${JSON.stringify(after)}) };
      } });`;
    const child = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(loader),
      "--test", "--test-reporter=tap", fileURLToPath(new URL("./alias-" + suite + ".test.mjs", import.meta.url))],
    { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const log = child.stdout + child.stderr;
    console.log(name, "rc", child.status);
    assert.ok(log.includes("injected " + name), log);
    assert.equal(child.status, failure ? 1 : 0, log);
    if (failure) assert.ok(log.split("\n").some(line => line.includes(failure) &&
      (line.includes("not ok") || line.includes("error:"))), log);
  });
}
