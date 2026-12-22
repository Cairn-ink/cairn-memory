import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SUPPRESSION_DISTANCE, SUPPRESSION_DISTANCE_TOLERANCE } from "../../core/src/privacy/fact-match.mjs";
import { factVectorsJson } from "../src/memory-candidates.mjs";
import { CREATED_AT_US } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// Leaving out covered vector_facts entries changes no row's suppression: the query's own EXISTS clause (read from
// the source) gives the same verdict for every memory with the entries left out and with every entry sent.

/** @param {number} seed */
function vector(seed) {
  let x = seed * 2654435761 % 4294967296;
  return Array.from({ length: 1536 }, () => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.fround(x / 4294967296 - 0.5); });
}

test("every memory's suppression is the same with covered entries left out", migrationDbTest, async (t) => {
  const { pool } = await migrationDatabase(t);
  const owner = "covered-owner";
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  const at = "2026-12-01 00:00:00+00";
  const { rows: [{ us }] } = await pool.query(`SELECT ${CREATED_AT_US.replaceAll("created_at", "$1::timestamptz")}::text AS us`, [at]);
  const [a, b, c, d] = [vector(11), vector(12), vector(13), vector(14)];
  /** @param {object} fields */
  const fact = fields => ({ fact: { kind: "text", mode: "full", namespace: null, text: { digests: [], embedding: a }, ...fields } });
  const timed = { explicitSaveExemptAfterUs: us };
  const facts = [
    fact(timed), fact({}),                                                            // a dual-write pair: the timed one is covered
    fact({ ...timed, text: { digests: [], embedding: b } }),                          // timed with no twin: its exemption still applies
    fact({ ...timed, namespace: "team:a", text: { digests: [], embedding: c } }),     // a pair in a namespace: covered
    fact({ namespace: "team:a", text: { digests: [], embedding: c } }),
    fact({ ...timed, text: { digests: [], embedding: c } }),                         // same vector, other namespace: not covered
    fact({ explicitSaveExemptAfterUs: "infinity", text: { digests: [], embedding: d } }), // infinity is not null: both sent
    fact({ ...timed, text: { digests: [], embedding: d } }),
  ];
  const stats = {};
  const covered = factVectorsJson(facts, stats);
  const every = `[${facts.map(f => /** @type {string} */ (factVectorsJson([f])).slice(1, -1)).join(",")}]`;
  assert.equal(stats.covered, 2);
  assert.equal(JSON.parse(covered).length, facts.length - 2);

  let n = 0;
  const rows = [];
  for (const [embedding, label] of [[a, "a"], [b, "b"], [c, "c"], [d, "d"], [vector(99), "far"]]) {
    for (const kind of ["mcp", "web", "plugin", "import"]) {
      for (const offset of ["-1 hour", "1 hour"]) {
        for (const namespace of [null, JSON.stringify("team:a")]) {
          rows.push([`m-${label}-${kind}-${offset}-${namespace ? "ns" : "personal"}-${n++}`, namespace, kind, offset, JSON.stringify(embedding)]);
        }
      }
    }
  }
  await pool.query(`INSERT INTO memories (id, user_id, core_namespace, text, text_hash, kind, source_kind, source_client,
      source_session_id, embedding, embedding_model, created_at)
    SELECT id, $1, ns, 'text ' || id, 'sha256:' || md5(id), 'fact', kind, 'client', 'session', vec::vector, 'test',
      $2::timestamptz + off::interval
    FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS t(id, ns, kind, off, vec)`,
  [owner, at, ...rows[0].map((_, i) => rows.map(row => row[i]))]);

  const source = readFileSync(new URL("../src/memory-candidates.mjs", import.meta.url), "utf8");
  const body = source.match(/const suppression = vectorFactsJson !== null \? `EXISTS \(([\s\S]*?)\)` : "false";/u)?.[1];
  assert.ok(body, "the suppression clause is found in the source");
  const clause = (/** @type {string} */ table) => /** @type {string} */ (body)
    .replace("FROM vector_facts f", `FROM ${table} f`)
    .replaceAll("${CREATED_AT_US}", CREATED_AT_US)
    .replaceAll("${SUPPRESSION_CUTOFF}", String(SUPPRESSION_DISTANCE + SUPPRESSION_DISTANCE_TOLERANCE));
  const recordset = "(namespace text, embedding vector(1536), exempt_after_us numeric)";
  const { rows: verdicts } = await pool.query(`WITH covered AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($2::jsonb) AS f${recordset}),
      every_fact AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($3::jsonb) AS f${recordset})
    SELECT m.id, EXISTS (${clause("covered")}) AS left_out, EXISTS (${clause("every_fact")}) AS sent
    FROM memories m WHERE m.user_id = $1 ORDER BY m.id`, [owner, covered, every]);
  assert.equal(verdicts.length, rows.length);
  for (const row of verdicts) assert.equal(row.left_out, row.sent, row.id);
  const hidden = new Set(verdicts.filter(row => row.sent).map(row => row.id));
  assert.ok(hidden.size > 0 && hidden.size < verdicts.length, `hidden ${hidden.size} of ${verdicts.length}`);
  // The pair hides even the explicit saves after the forget; the lone timed fact still exempts them.
  assert.ok(verdicts.some(row => row.id.startsWith("m-a-mcp-1 hour-personal") && row.sent));
  assert.ok(verdicts.some(row => row.id.startsWith("m-b-mcp-1 hour-personal") && !row.sent));
  assert.ok(verdicts.some(row => row.id.startsWith("m-b-plugin-1 hour-personal") && row.sent));
  assert.ok(verdicts.every(row => !row.id.startsWith("m-far-") || !row.sent));
});
