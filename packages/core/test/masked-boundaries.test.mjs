import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFileSync(join(root, path), "utf8");

test("only automatic restore consumes the original-only predecessor reader", () => {
  const sites = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name, "src");
    if (!readdirSync(join(root, name), { withFileTypes: true }).some(entry => entry.name === "src")) continue;
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!file.endsWith(".mjs")) continue;
      const path = relative(root, join(dir, file));
      for (const line of read(path).split("\n")) {
        if (line.includes("predecessorsForRestore")) sites.push([path, line.trim()]);
      }
    }
  }
  assert.deepEqual(sites.sort(), [
    ["adapter-memory/src/memory-relations.mjs", "async predecessorsForRestore(tx, scope, id) {"],
    ["adapter-postgres/src/supersession-store.mjs", "async predecessorsForRestore(tx, scope, id) {"],
    ["adapter-sqlite/src/memory-relations.mjs", "predecessorsForRestore(tx, callerScope, id) {"],
    ["core/src/service/forget.mjs", ": restorable.predecessorsForRestore ? await restorable.predecessorsForRestore(tx, scope, id)"],
  ]);
  const forget = read("core/src/service/forget.mjs");
  assert.deepEqual(forget.split("\n").filter(line => /\bpredecessors\b/.test(line)).map(line => line.trim()), [
    "const predecessors = !restorable || row.historical ? []",
    "if (restorable?.restore && predecessors.length && !pauseResult(await pause.get(tx, owner)).paused) {",
    "for (const previousId of predecessors) {",
  ]);
});

test("Postgres visibility does not depend on the judgment module that imports it", () => {
  const source = read("adapter-postgres/src/memory-visibility.mjs");
  assert.match(source, /import \{[^}]*\bdeliveryMaskFacts\b[^}]*\} from "\.\.\/\.\.\/core\/src\/privacy\/withholds\.mjs"/);
  assert.doesNotMatch(source, /from ["'].\/masked-judgment\.mjs/);
});

test("the acknowledgement fixture has no private tracking references", () => {
  assert.doesNotMatch(read("adapter-memory/test/masked-acknowledgement.test.mjs"), /\bl-m[x][a-z0-9]+\b/i);
});
