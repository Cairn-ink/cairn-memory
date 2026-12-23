import assert from "node:assert/strict";
import test from "node:test";
import { factVectorsJson, float4Text } from "../src/memory-candidates.mjs";
import { craftedElements, syntheticVectors } from "./float4-text-cases.mjs";
import { migrationDatabase } from "./migration-database.mjs";

// PostgreSQL reads exactly the same float4 values from the shortened vector_facts text as from the previous
// JSON.stringify text. vector_out prints each float4 in its unique shortest form (negative zero as -0), so equal
// text means equal bits.

const url = process.env.CORE_PG_TEST_URL;

/** The construction float4Text replaced, kept as the reference. */
function previousJson(facts) {
  const vectors = facts.flatMap(({ fact }) => {
    if (fact.kind !== "text" || fact.mode !== "full" || fact.text.embedding == null) return [];
    const vector = fact.text.embedding;
    const norm = Math.hypot(...vector);
    return [{ namespace: fact.namespace == null ? null : JSON.stringify(fact.namespace),
      exempt_after_us: fact.explicitSaveExemptAfterUs ?? null,
      embedding: vector.length === 1536 && norm > 0 && Number.isFinite(norm)
        ? JSON.stringify(vector.map(x => x / norm)) : null }];
  });
  return vectors.length ? JSON.stringify(vectors) : null;
}

test("PostgreSQL reads the same vector_facts rows from the shortened text", { skip: !url, timeout: 300_000 }, async (t) => {
  const { pool } = await migrationDatabase(t);
  const vectors = syntheticVectors(859);
  let rows = 0, oldBytes = 0, newBytes = 0;
  for (let start = 0; start < vectors.length; start += 200) {
    const facts = vectors.slice(start, start + 200).map((embedding, i) => ({ fact: { kind: "text", mode: "full",
      namespace: i % 3 ? null : `team:${i}`, explicitSaveExemptAfterUs: i % 2 ? "1797800809685000" : undefined,
      text: { digests: [], embedding } } }));
    const before = previousJson(facts), after = factVectorsJson(facts);
    oldBytes += before.length; newBytes += after.length;
    const { rows: [result] } = await pool.query(`SELECT count(*)::int AS rows,
        count(*) FILTER (WHERE o.embedding::text IS DISTINCT FROM n.embedding::text
          OR o.namespace IS DISTINCT FROM n.namespace OR o.exempt_after_us IS DISTINCT FROM n.exempt_after_us)::int AS differ
      FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (namespace text, embedding vector(1536), exempt_after_us numeric))
          WITH ORDINALITY AS o(namespace, embedding, exempt_after_us, i)
      FULL JOIN ROWS FROM (jsonb_to_recordset($2::jsonb) AS (namespace text, embedding vector(1536), exempt_after_us numeric))
          WITH ORDINALITY AS n(namespace, embedding, exempt_after_us, i) USING (i)`, [before, after]);
    assert.equal(result.rows, facts.length);
    assert.equal(result.differ, 0, `vectors ${start}..${start + facts.length - 1}`);
    rows += result.rows;
  }
  assert.equal(rows, vectors.length);
  assert.ok(newBytes < oldBytes * 0.7, `text ${newBytes} of ${oldBytes} bytes`);
});

test("PostgreSQL reads the same float4 from each crafted element's old and new text", { skip: !url, timeout: 120_000 }, async (t) => {
  const { pool } = await migrationDatabase(t);
  const values = craftedElements();
  const { rows: [result] } = await pool.query(`SELECT count(*)::int AS n,
      count(*) FILTER (WHERE ('[' || o || ']')::vector::text IS DISTINCT FROM ('[' || n || ']')::vector::text)::int AS differ
    FROM unnest($1::text[], $2::text[]) AS t(o, n)`, [values.map(String), values.map(float4Text)]);
  assert.equal(result.n, values.length);
  assert.equal(result.differ, 0);
});
