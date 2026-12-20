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

// Inject the new call site into the guard's source reader only. Neither
// deferred adapter is changed or executed by these static checks.
for (const [name, target, addition, failure] of [
  ["planner", "adapter-memory", 'export * from "../../adapter-sqlite/src/migrate/plan.mjs";', "only SQLite migration"],
  ["memory", "adapter-memory", 'save({ client: "desktop", sessionId: "mcp-save:test" });', "reserved address accepted"],
  ["postgres", "adapter-postgres", 'save({ client: "desktop", sessionId: "mcp-save:test" });', "reserved address accepted"],
  ["correction", "core", "service.correct(scope, id, revision, text, editor, { receipt });", "Review correction options"],
]) {
  test("deferral guard rejects a new " + name + " path", () => {
    const loader = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const read = fs.readFileSync;
      fs.readFileSync = function(file, ...args) {
        const source = read.call(this, file, ...args);
        if (file instanceof URL && file.pathname.endsWith("/packages/${target}/src/index.mjs")) {
          console.error("injected ${name}");
          return source + "\\n" + ${JSON.stringify(addition)};
        }
        return source;
      };
      syncBuiltinESMExports();`;
    const child = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(loader),
      "--test", "--test-reporter=tap", "--test-name-pattern=only SQLite migration|hosted engine",
      fileURLToPath(new URL("./alias-deferral.test.mjs", import.meta.url))],
    { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const log = child.stdout + child.stderr;
    console.log(name, "rc", child.status);
    assert.equal(child.status, 1, log);
    assert.ok(log.includes("injected " + name) && log.includes(failure), log);
  });
}
