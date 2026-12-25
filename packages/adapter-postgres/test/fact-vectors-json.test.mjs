import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { createPostgresUnitOfWork, factSlot } from "../src/index.mjs";
import { createPostgresMemoryCandidates, factVectorsJson } from "../src/memory-candidates.mjs";
import { VECTOR_FACTS } from "../src/memory-visibility.mjs";

// Topic reads send the forget facts' normalized vectors to PostgreSQL as a JSON parameter. The first test pins that
// it carries what vector candidates used to send: the same rows, namespaces and exemptions, and embedding elements
// that name the same float4 (float4-text-postgres.test.mjs checks that last part in PostgreSQL). Vector candidates
// now compare with the stored vectors instead.

/** The construction this replaces, kept verbatim as the reference. */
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

/** Same rows in the same layout; each embedding element names the same float4.
 * @param {string | null} actual @param {string | null} expected @param {string} label */
function assertSameVectorFacts(actual, expected, label) {
  if (expected === null) return assert.equal(actual, null, label);
  const got = JSON.parse(/** @type {string} */ (actual)), want = JSON.parse(expected);
  assert.equal(got.length, want.length, label);
  for (const [i, row] of want.entries()) {
    assert.deepEqual(Object.keys(got[i]), Object.keys(row), label);
    assert.equal(got[i].namespace, row.namespace, label);
    assert.equal(got[i].exempt_after_us, row.exempt_after_us, label);
    if (row.embedding === null) { assert.equal(got[i].embedding, null, label); continue; }
    const elements = JSON.parse(got[i].embedding), reference = JSON.parse(row.embedding);
    assert.equal(elements.length, reference.length, label);
    for (const [k, x] of reference.entries()) assert.equal(Math.fround(elements[k]), Math.fround(x), `${label} element ${k}`);
  }
}

/** The reference without the entries a vector-matching entry with no exemption time covers (see factVectorsJson).
 * @param {string | null} json */
function withoutCovered(json) {
  if (json === null) return null;
  const rows = JSON.parse(json);
  const open = new Set(rows.filter(row => row.exempt_after_us === null && row.embedding !== null)
    .map(row => JSON.stringify([row.namespace, row.embedding])));
  return JSON.stringify(rows.filter(row => row.exempt_after_us === null || row.embedding === null
    || !open.has(JSON.stringify([row.namespace, row.embedding]))));
}

/** @param {number} seed */
const vector = seed => Array.from({ length: 1536 }, (_, i) => Math.sin(seed * 1536 + i) * (i % 7 === 0 ? 3e-8 : 0.4));
const text = (/** @type {object} */ fields) => ({ fact: { kind: "text", mode: "full", namespace: null,
  text: { digests: [], embedding: vector(1) }, ...fields } });

test("the vector_facts text carries what the previous construction sent", () => {
  const cases = {
    none: [],
    "identity only": [{ fact: { kind: "identity", memoryId: "m" } }],
    "hash mode": [text({ mode: "hash" })],
    "null embedding": [text({ text: { digests: [], embedding: null } })],
    "no embedding": [text({ text: { digests: [] } })],
    "one vector": [text({})],
    "wrong dimension": [text({ text: { digests: [], embedding: [0.5, 0.5, 0.5] } })],
    "zero vector": [text({ text: { digests: [], embedding: new Array(1536).fill(0) } })],
    "infinite norm": [text({ text: { digests: [], embedding: new Array(1536).fill(1e308) } })],
    "tiny components": [text({ text: { digests: [], embedding: vector(2).map(x => x * 1e-30) } })],
    namespaces: [text({ namespace: "team:a" }), text({ namespace: "" }), text({ namespace: { team: "b" } })],
    "save exemption": [text({ explicitSaveExemptAfterUs: "1797800809685000" }), text({ explicitSaveExemptAfterUs: undefined })],
    mixed: [
      { fact: { kind: "session", session: { client: "c", sessionId: "s" } } }, text({}), text({ mode: "hash" }),
      text({ namespace: "x", text: { digests: [], embedding: vector(3) } }), text({ text: { digests: [], embedding: null } }),
      text({ text: { digests: [], embedding: vector(4) } }),
    ],
  };
  for (const [label, facts] of Object.entries(cases)) assertSameVectorFacts(factVectorsJson(facts), withoutCovered(previousJson(facts)), label);
  assert.equal(factVectorsJson([]), null);
  assert.equal(factVectorsJson([text({ mode: "hash" })]), null);
});

test("every candidate page compares with the stored forgotten vectors, and sends none", async () => {
  const owner = "fact-vectors-owner";
  const axis = new Float32Array(1536);
  axis[0] = 1;
  const body = { kind: "text", namespace: null, origin: "forget", mode: "full", text: {
    digests: [{ alg: "sha256", keyId: null, pipeline: "core", redactionVersion: 1, value: "2".repeat(64) }],
    embedding: vector(5),
  } };
  const fact = { ...body, owner, actionId: "forget" };
  const factRows = [{
    fact_id: "vector-fact", action_id: fact.actionId, epoch: "1", created_at_us: "0", body,
    kind: body.kind, origin: body.origin, mode: body.mode, slot: factSlot(fact),
    incarnation: createHash("sha256").update(factIncarnationBody(fact)).digest("hex"),
  }];
  // Every candidate is hidden, so the ANN loop reads all its pages.
  const candidates = Array.from({ length: 3200 }, (_, i) => ({ id: String(i).padStart(4, "0"), core_namespace: null,
    revision: 1, updated_us: String(i), distance: i / 4000, vector_hidden: true, logical_hash: `sha256:${"1".repeat(64)}` }));
  /** @type {unknown[]} */
  const sent = [];
  const { run } = createPostgresUnitOfWork({
    async connect() {
      return {
        release() {},
        async query(/** @type {string} */ sql, /** @type {any[]} */ values) {
          const result = (/** @type {unknown[]} */ rows) => ({ command: "SELECT", rows });
          if (sql.startsWith("WITH owner_state")) return result(factRows);
          if (sql.includes("AS eligible")) return result([{ eligible: candidates.length, embedded: candidates.length }]);
          if (sql.includes("current_setting")) return result([{ enable_sort: "on" }]);
          if (sql.includes("vector_norm(embedding) = 0")) return result([]);
          if (sql.startsWith("WITH candidates")) {
            assert.match(sql, /FROM vector_facts f/u);
            assert.ok(sql.includes(VECTOR_FACTS));
            sent.push(values.length);
            const excluded = new Set(Array.isArray(values[9]) ? values[9] : []);
            return result(candidates.filter(row => !excluded.has(row.id)).slice(0, values[8]));
          }
          return { command: sql === "COMMIT" || sql === "DISCARD ALL" ? sql : "SET", rows: [] };
        },
      };
    },
  });
  await run(owner, { readOnly: true }, tx => createPostgresMemoryCandidates({ maxOwnVectors: 0 }).vector.vector(tx, { owner, namespaces: [null] }, axis, "test", 50));
  assert.ok(sent.length >= 2, `pages read: ${sent.length}`);
  for (const count of sent) assert.equal(count, 10);
});
