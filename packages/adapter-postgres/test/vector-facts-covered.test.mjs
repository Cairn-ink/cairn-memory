import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { factVectorsJson } from "../src/memory-candidates.mjs";

// factVectorsJson leaves out an entry with an exemption time when an entry with none has the same namespace text
// and the same embedding text. This file checks which entries are left out, and that the query reading them
// compares only the vectors, so that a repeated one makes no difference.

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** @param {number} seed */
function vector(seed) {
  let x = seed * 2654435761 % 4294967296;
  return Array.from({ length: 1536 }, () => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.fround(x / 4294967296 - 0.5); });
}
/** @param {object} fields */
const fact = fields => ({ fact: { kind: "text", mode: "full", namespace: null, text: { digests: [], embedding: vector(1) }, ...fields } });
/** @param {number[]} embedding */
const withEmbedding = embedding => ({ text: { digests: [], embedding } });
/** @param {string | null} json */
const sent = json => (json === null ? [] : JSON.parse(json));

test("an entry with an exemption time is left out only when an entry without one has the same namespace and vector", () => {
  const legacy = fact({ explicitSaveExemptAfterUs: "1797800809685000" });
  const core = fact({});
  for (const facts of [[legacy, core], [core, legacy]]) {
    const stats = {};
    const entries = sent(factVectorsJson(facts, stats));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].exempt_after_us, null);
    assert.equal(stats.covered, 1);
    assert.equal(factVectorsJson(facts), factVectorsJson(facts, {}), "the count is optional");
  }
  // One element one float4 step apart: the texts differ, so both are sent.
  const nudged = vector(1);
  f32[0] = nudged[700]; u32[0] += 1; nudged[700] = f32[0];
  // The last two elements swapped: same norm, so the same text length and the same first elements; only the end differs.
  const swapped = vector(1);
  [swapped[1534], swapped[1535]] = [swapped[1535], swapped[1534]];
  const [left, right] = [sent(factVectorsJson([fact(withEmbedding(swapped))]))[0].embedding, sent(factVectorsJson([fact({})]))[0].embedding];
  assert.equal(left.length, right.length);
  assert.equal(left.slice(0, 1000), right.slice(0, 1000));
  assert.notEqual(left, right);
  // One element one double step apart: it rounds to the same float4, so the sent texts are identical.
  const sameFloat4 = vector(1);
  sameFloat4[700] = sameFloat4[700] + Math.abs(sameFloat4[700]) * 2 ** -52;
  assert.notEqual(sameFloat4[700], vector(1)[700]);
  /** @type {[string, object[], number][]} */
  const cases = [
    ["one float4 step apart", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(nudged) }), core], 2],
    ["same float4 text", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(sameFloat4) }), core], 1],
    ["other namespace", [fact({ explicitSaveExemptAfterUs: "5", namespace: "team:a" }), core], 2],
    ["both timed", [fact({ explicitSaveExemptAfterUs: "5" }), fact({ explicitSaveExemptAfterUs: "9" })], 2],
    ["infinity is a time", [fact({ explicitSaveExemptAfterUs: "infinity" }), fact({ explicitSaveExemptAfterUs: "5" })], 2],
    ["two without a time", [core, fact({})], 2],
    ["no vector", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding([0.5, 0.5]) }), fact(withEmbedding([0.5, 0.5]))], 2],
    ["same start, other end", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(swapped) }), core], 2],
    ["covers several", [legacy, fact({ explicitSaveExemptAfterUs: "7" }), core, fact({ namespace: "team:a" })], 2],
  ];
  for (const [label, facts, count] of cases) {
    const stats = {};
    const entries = sent(factVectorsJson(facts, stats));
    assert.equal(entries.length, count, label);
    assert.equal(stats.covered, facts.length - count, label);
    assert.ok(entries.some(entry => entry.exempt_after_us === null) || !facts.some(({ fact: f }) => f.explicitSaveExemptAfterUs === undefined), label);
  }
  // Entries that are sent keep their exemption time.
  assert.deepEqual(sent(factVectorsJson([fact({ explicitSaveExemptAfterUs: "5" }), fact({ explicitSaveExemptAfterUs: "9" }),
    fact({ explicitSaveExemptAfterUs: "infinity", namespace: "team:a" })])).map(entry => entry.exempt_after_us), ["5", "9", "infinity"]);
});

test("the one statement that reads these entries uses only their vectors", () => {
  const read = (/** @type {string} */ name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  const uses = (/** @type {string} */ name) => read(name).match(/(?<!function )\bfactVectorsJson\(/gu)?.length ?? 0;
  assert.deepEqual([uses("topics.mjs"), uses("memory-candidates.mjs")], [1, 0]);
  assert.equal(read("topics.mjs").match(/SELECT embedding FROM jsonb_to_recordset\([^)]*\) AS f\(embedding vector\(1536\)\)/gu)?.length, 1);
});
