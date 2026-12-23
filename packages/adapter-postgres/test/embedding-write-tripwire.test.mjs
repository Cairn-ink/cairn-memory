import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Tripwire, not a proof. Row visibility checks leave a decoded fact's text embedding unfrozen
// (see decodeVisibilityFact in src/memory-visibility.mjs), so no engine code may write to an
// embedding array in place. This scans the non-test source under packages/*/src and adapters/
// for the direct forms of such a write: an element assignment, ++ or -- on an element, or a
// mutating array method called on `.embedding`. It cannot see writes through an alias
// (`const e = fact.text.embedding; e[0] = 1`); the behaviour test in
// visibility-row-embedding-postgres.test.mjs covers the comparison path itself.

const root = fileURLToPath(new URL("../../..", import.meta.url));
const SOURCE = /\.(?:mjs|cjs|js|ts|mts)$/u;
const SKIP_DIR = new Set(["node_modules", "test", "tests", "fixtures", "__tests__", "dist", ".git"]);
const WRITES = [
  /\.embedding\s*\??\.?\s*\[[^\]]*\]\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?!=)/u,
  /\.embedding\s*\[[^\]]*\]\s*(?:\+\+|--)/u,
  /(?:\+\+|--)\s*[\w$.]*\.embedding\s*\[/u,
  /\.embedding\s*\??\.\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set)\s*\(/u,
];

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIR.has(entry.name) ? [] : sources(path);
    return entry.isFile() && SOURCE.test(entry.name) && !/\.test\./u.test(entry.name) ? [path] : [];
  });
}

test("no engine source writes to an embedding array in place", () => {
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => join(root, "packages", entry.name, "src"));
  const files = [...packages, join(root, "adapters")].flatMap(dir => {
    try { return sources(dir); } catch (error) { if (/** @type {any} */ (error).code === "ENOENT") return []; throw error; }
  });
  assert.ok(files.length > 100, `scanned ${files.length} files`);
  const hits = files.flatMap(file => readFileSync(file, "utf8").split("\n").flatMap((line, index) =>
    WRITES.some(pattern => pattern.test(line)) ? [`${relative(root, file)}:${index + 1}`] : []));
  assert.deepEqual(hits, []);
});

test("the tripwire patterns catch each direct write form", () => {
  for (const line of ["fact.text.embedding[0] = 1;", "x.embedding[i] += 2", "row.embedding[0]++", "--fact.text.embedding[3]",
    "fact.text.embedding.sort()", "fact.text.embedding?.fill(0)", "stored.fact.text.embedding.splice(0, 1)"]) {
    assert.ok(WRITES.some(pattern => pattern.test(line)), line);
  }
  for (const line of ["const a = fact.text.embedding[0];", "if (x.embedding[0] === 1) {}", "cosine(fact.text.embedding, row.embedding)",
    "embedding: row.embedding?.map(Number)", "x.embedding[0] >= y"]) {
    assert.equal(WRITES.some(pattern => pattern.test(line)), false, line);
  }
});
