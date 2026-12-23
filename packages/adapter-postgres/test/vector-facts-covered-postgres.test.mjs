import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { SUPPRESSION_DISTANCE, SUPPRESSION_DISTANCE_TOLERANCE } from "../../core/src/privacy/fact-match.mjs";
import { createPostgresMemoryCandidates, createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { CREATED_AT_US } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// Vector candidates compare each forgotten vector once per namespace, with the latest exemption time of its facts.
// That changes no row's suppression: every memory gets the verdict of a clause that compares it with every fact.

/** @param {number} seed */
function vector(seed) {
  let x = seed * 2654435761 % 4294967296;
  return Array.from({ length: 1536 }, () => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.fround(x / 4294967296 - 0.5); });
}
const sha = (/** @type {string} */ value) => createHash("sha256").update(value).digest("hex");

test("every memory's suppression is the same with each forgotten vector compared once", migrationDbTest, async (t) => {
  const { pool, source } = await migrationDatabase(t);
  const { run } = createPostgresUnitOfWork(source);
  const owner = "covered-owner";
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, index_revision, legacy_facts_ready) VALUES ($1, 1, true)", [owner]);
  const at = "2026-12-01 00:00:00+00";
  const { rows: [{ us }] } = await pool.query(`SELECT ${CREATED_AT_US.replaceAll("created_at", "$1::timestamptz")}::text AS us`, [at]);
  const [a, b, c, d] = [vector(11), vector(12), vector(13), vector(14)];
  // Those with an origin are the host's rows, which exempt explicit saves after them, or none at all without a time.
  const facts = [
    { embedding: a, exempt: us, origin: "forget" }, { embedding: a },                         // a dual-write pair
    { embedding: b, exempt: us, origin: "forget" },                                           // timed with no twin
    { embedding: c, exempt: us, namespace: "team:a" }, { embedding: c, namespace: "team:a" }, // a pair in a namespace
    { embedding: c, exempt: us, origin: "forget" },                                           // same vector, other namespace
    { embedding: d, exempt: "infinity", origin: null }, { embedding: d, exempt: us, origin: "forget" },
  ];
  for (const [index, { embedding, exempt, origin, namespace = null }] of facts.entries()) {
    const digest = sha(`forgotten ${index}`);
    if (origin !== undefined) {
      await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, origin, created_at)
        VALUES ($1, $2, 'text', $3, $4, $5, $6)`, [`h${index}`, owner, digest, JSON.stringify(embedding), origin, at]);
      continue;
    }
    const text = { digests: [{ alg: "sha256", keyId: null, pipeline: "core", redactionVersion: 1, value: digest }], embedding };
    await run(owner, {}, tx => createPostgresSuppressionStore().writeFact(tx, { owner, namespace, kind: "text", origin: "forget",
      mode: "full", actionId: `forget-${index}`, text, ...(exempt && { explicitSaveExemptAfterUs: exempt }) }, sha(`action ${index}`)));
  }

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

  const every = facts.map(({ embedding, exempt, namespace }) => ({ namespace: namespace ? JSON.stringify(namespace) : null,
    exempt_after_us: exempt ?? null, embedding: JSON.stringify(embedding) }));
  const { rows: verdicts } = await pool.query(`WITH every_fact AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS f(namespace text, embedding vector(1536), exempt_after_us numeric)
    )
    SELECT m.id, EXISTS (
      SELECT 1 FROM every_fact f
      WHERE f.namespace IS NOT DISTINCT FROM m.core_namespace
        AND NOT (f.exempt_after_us IS NOT NULL AND m.source_kind IN ('mcp', 'web')
          AND ${CREATED_AT_US} > f.exempt_after_us)
        AND (f.embedding IS NULL OR NOT ((m.embedding <=> f.embedding) > ${SUPPRESSION_DISTANCE + SUPPRESSION_DISTANCE_TOLERANCE}
          AND (m.embedding <=> f.embedding) <> 'NaN'::float8))
    ) AS hidden FROM memories m WHERE m.user_id = $1 ORDER BY m.id`, [owner, JSON.stringify(every)]);
  assert.equal(verdicts.length, rows.length);
  const found = await run(owner, { readOnly: true }, tx => createPostgresMemoryCandidates({ allowNonNullNamespace: true }).vector.vector(tx,
    { owner, namespaces: [null, "team:a"] }, Float32Array.from(vector(7)), "test", rows.length));
  assert.equal(found.coverage.complete, true);
  assert.deepEqual(found.rows.map(({ ref }) => ref.id).sort(), verdicts.filter(row => !row.hidden).map(row => row.id).sort());

  // A pair hides even the explicit saves after the forget; the lone timed fact still exempts them.
  const hidden = (/** @type {string} */ prefix) => verdicts.find(row => row.id.startsWith(prefix))?.hidden;
  assert.deepEqual(["m-a-mcp-1 hour-personal", "m-b-mcp-1 hour-personal", "m-b-plugin-1 hour-personal", "m-b-mcp--1 hour-personal",
    "m-c-web-1 hour-personal", "m-c-web-1 hour-ns", "m-d-mcp-1 hour-personal"].map(hidden), [true, false, true, true, false, true, true]);
  assert.ok(verdicts.every(row => !row.id.startsWith("m-far-") || !row.hidden));
});
