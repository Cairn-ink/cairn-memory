import assert from "node:assert/strict";
import test from "node:test";
import { BINARY_FACT_ROWS, factVectorParams, TEXT_FACT_ROWS, VECTOR_TYPE_SQL } from "../src/memory-candidates.mjs";
import { craftedElements, nextDouble, syntheticVectors } from "./float4-text-cases.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// The rows PostgreSQL reads into vector_facts from the binary and text parameters are the rows it reads from the
// text first sent for them, every normalized element as String(x): same namespace, exemption and float4 vector,
// row for row. Every vector_facts row is the same, so every suppression decision is too.

/** The parameter as first built: one JSON object per fact with a vector, elements as JSON numbers. @param {any[]} facts */
function firstJson(facts) {
  return JSON.stringify(facts.map(({ fact }) => {
    const vector = fact.text.embedding;
    const norm = Math.hypot(...vector);
    return { namespace: fact.namespace == null ? null : JSON.stringify(fact.namespace),
      exempt_after_us: fact.explicitSaveExemptAfterUs ?? null, embedding: JSON.stringify(vector.map((/** @type {number} */ x) => x / norm)) };
  }));
}

const NAMESPACES = [null, "team:a", 'quote"in', "back\\slash", "brace{,}", "NULL", "", "記憶 🙂"];
const EXEMPTS = [undefined, "1797800809685000", "infinity", "-infinity", "0", "-5"];

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** Whether PostgreSQL reads String(x) as plain Math.fround(x): normal, in range and not a float4 midpoint. @param {number} x */
function plain(x) {
  const g = Math.fround(x);
  if (!(Math.abs(x) >= 2 ** -126) || !Number.isFinite(g)) return false;
  if (g === x) return true;
  f32[0] = g;
  u32[0] += (x > g) === (g > 0) ? 1 : -1;
  return x !== (g + f32[0]) / 2;
}

/** A 1536-d vector holding these elements whose Math.hypot is exactly 1, so normalization keeps every element.
 * @param {number[]} elements at most 1535, each below 0.02 in magnitude */
function unitVector(elements) {
  const v = [...elements, ...new Array(1535 - elements.length).fill(1e-3)];
  let last = Math.sqrt(1 - v.reduce((sum, x) => sum + x * x, 0));
  for (let step = 0; step < 200; step++) {
    const norm = Math.hypot(...v, last);
    if (norm === 1) return [...v, last];
    last = nextDouble(last, norm > 1 ? -1 : 1);
  }
  return null;
}

test("binary and text vector_facts rows equal the text-only rows", migrationDbTest, async (t) => {
  const { pool } = await migrationDatabase(t);
  const { rows: [{ oid }] } = await pool.query(VECTOR_TYPE_SQL);

  const crafted = craftedElements().filter(x => Math.abs(x) < 0.02);
  const plainOnly = crafted.filter(plain);
  const withEdges = crafted.filter(x => !plain(x));
  assert.ok(withEdges.length > 3000, `edge elements: ${withEdges.length}`);
  /** @type {number[][]} */
  const plainUnits = [];
  for (let i = 0; i < plainOnly.length; i += 1000) {
    const unit = unitVector(plainOnly.slice(i, i + 1000));
    if (unit) plainUnits.push(unit);
  }
  /** @type {number[][]} */
  const edgeUnits = [];
  for (let i = 0; i < withEdges.length; i += 1000) {
    const unit = unitVector([...withEdges.slice(i, i + 500), ...plainOnly.slice(i, i + 500)]);
    if (unit) edgeUnits.push(unit);
  }
  assert.ok(plainUnits.length >= 10 && edgeUnits.length >= 4, `unit vectors: ${plainUnits.length} plain, ${edgeUnits.length} with edges`);
  const vectors = [...syntheticVectors(859), ...plainUnits, ...edgeUnits];
  // Consecutive vectors share a direction (each synthetic triple), so namespaces differ between neighbours and no
  // entry covers another.
  const facts = vectors.map((embedding, i) => ({ fact: { kind: "text", mode: "full", namespace: NAMESPACES[i % 8],
    explicitSaveExemptAfterUs: EXEMPTS[i % 6], text: { digests: [], embedding } } }));
  const stats = {};
  const params = /** @type {NonNullable<ReturnType<typeof factVectorParams>>} */ (factVectorParams(facts, Number(oid), stats));
  const textOnly = firstJson(facts);
  assert.equal(stats.covered, 0);
  const binaryCount = /** @type {(string | null)[]} */ (params.namespaces).length;
  const textCount = JSON.parse(params.json).length;
  assert.equal(binaryCount + textCount, vectors.length);
  // Binary exactly when every normalized element is plain (some 6-decimal vectors hold a zero, and every edge vector a midpoint).
  const expected = vectors.filter(v => { const norm = Math.hypot(...v); return v.every(x => plain(x / norm)); });
  assert.equal(binaryCount, expected.length);
  assert.ok(plainUnits.every(v => expected.includes(v)) && edgeUnits.every(v => !expected.includes(v)), "unit vectors split as built");
  assert.ok(binaryCount > 2500 && textCount >= edgeUnits.length, `binary ${binaryCount}, text ${textCount}`);

  const number = (/** @type {string} */ sql, /** @type {Record<string, string>} */ map) =>
    sql.replace(/\$1([1-4])\b/gu, (_, d) => map[d]);
  const both = `${number(TEXT_FACT_ROWS, { 1: "$1" })} UNION ALL ${number(BINARY_FACT_ROWS, { 2: "$2", 3: "$3", 4: "$4" })}`;
  const text = number(TEXT_FACT_ROWS, { 1: "$5" });
  const columns = "SELECT namespace, exempt_after_us::text AS exempt, embedding::text AS embedding FROM";
  const { rows: [counts] } = await pool.query(`WITH both_rows AS MATERIALIZED (${both}), text_rows AS MATERIALIZED (${text})
    SELECT (SELECT count(*) FROM both_rows)::int AS both_count, (SELECT count(*) FROM text_rows)::int AS text_count,
      (SELECT count(*) FROM (${columns} both_rows EXCEPT ALL ${columns} text_rows) d)::int AS only_both,
      (SELECT count(*) FROM (${columns} text_rows EXCEPT ALL ${columns} both_rows) d)::int AS only_text,
      (SELECT count(*) FROM both_rows WHERE embedding IS NULL)::int AS null_vectors`,
  [params.json, params.namespaces, params.vectors, params.exempts, textOnly]);
  assert.deepEqual(counts, { both_count: vectors.length, text_count: vectors.length, only_both: 0, only_text: 0, null_vectors: 0 });
});
