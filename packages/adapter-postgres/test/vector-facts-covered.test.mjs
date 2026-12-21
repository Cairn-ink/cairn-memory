import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { factVectorsJson } from "../src/memory-candidates.mjs";
import { CREATED_AT_US } from "../src/memory-rows.mjs";

// factVectorsJson leaves out an entry with an exemption time when an entry with none has the same namespace text
// and the same embedding text. vector-facts-covered-postgres.test.mjs checks in PostgreSQL that no row's
// suppression changes; this file checks which entries are left out, and that the query still reads vector_facts
// only where that reasoning holds.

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

test("vector_facts is read once, in the suppression EXISTS with this exemption clause", () => {
  const source = readFileSync(new URL("../src/memory-candidates.mjs", import.meta.url), "utf8");
  const flat = source.replace(/\s+/gu, " ");
  assert.equal(source.match(/FROM vector_facts\b/gu)?.length, 1, "one read of vector_facts");
  assert.equal(source.match(/\bvector_facts AS MATERIALIZED\b/gu)?.length, 1, "one definition");
  assert.equal(source.match(/f\.exempt_after_us/gu)?.length, 2, "the exemption is used only in this clause");
  const clause = "SELECT 1 FROM vector_facts f WHERE f.namespace IS NOT DISTINCT FROM m.core_namespace"
    + " AND NOT (f.exempt_after_us IS NOT NULL AND m.source_kind IN ('mcp', 'web') AND ${CREATED_AT_US} > f.exempt_after_us)"
    + " AND (f.embedding IS NULL OR NOT ((m.embedding <=> f.embedding) > ${SUPPRESSION_CUTOFF}";
  assert.equal(flat.split(clause).length, 2, "the clause keeps this shape");
  assert.match(CREATED_AT_US, /created_at/u);
});
