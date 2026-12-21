import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { createPostgresUnitOfWork, factSlot } from "../src/index.mjs";
import { createPostgresMemoryCandidates, factVectorParams, factVectorsJson, VECTOR_TYPE_SQL } from "../src/memory-candidates.mjs";

// factVectorParams sends a fact vector whose every normalized element has a plain float4 as that float4 in one
// binary vector[] parameter, and every other fact as JSON text. binary-fact-vectors-postgres.test.mjs checks in
// PostgreSQL that the rows read are the rows the text alone gives; this file checks the encoding and the split.

const OID = 16_385;
/** @param {number} seed */
function vector(seed) {
  let x = seed * 2654435761 % 4294967296;
  return Array.from({ length: 1536 }, () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 - 0.5; });
}
/** @param {object} fields */
const fact = fields => ({ fact: { kind: "text", mode: "full", namespace: null, text: { digests: [], embedding: vector(1) }, ...fields } });
/** @param {number[]} embedding */
const withEmbedding = embedding => ({ text: { digests: [], embedding } });

/** Reads a binary one-dimensional vector[] value. @param {Uint8Array} bytes */
function decode(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.deepEqual([view.getInt32(0), view.getInt32(4), view.getUint32(8), view.getInt32(16)], [1, 0, OID, 1], "header");
  const count = view.getInt32(12);
  assert.equal(bytes.byteLength, 20 + count * (8 + 4 * 1536), "length");
  return Array.from({ length: count }, (_, k) => {
    const at = 20 + k * (8 + 4 * 1536);
    assert.deepEqual([view.getInt32(at), view.getInt16(at + 4), view.getInt16(at + 6)], [4 + 4 * 1536, 1536, 0], `element ${k}`);
    return Array.from({ length: 1536 }, (_, i) => view.getFloat32(at + 8 + 4 * i));
  });
}
/** The float4s a plain vector is sent as. @param {number[]} values */
const float4s = values => { const norm = Math.hypot(...values); return values.map(x => Math.fround(x / norm)); };

test("plain vectors go as their float4 in one binary array; every other fact goes as the text it had", () => {
  const withZero = vector(3);
  withZero[9] = 0;
  const withSubnormal = vector(4);
  withSubnormal[9] = 1e-41;
  const facts = [
    fact({}),
    fact({ namespace: "team:a", explicitSaveExemptAfterUs: "1797800809685000", ...withEmbedding(vector(2)) }),
    fact(withEmbedding(withZero)),
    fact({ explicitSaveExemptAfterUs: "infinity", ...withEmbedding(withSubnormal) }),
    fact(withEmbedding([0.5, 0.5])),
    fact(withEmbedding(new Array(1536).fill(0))),
    fact({ mode: "hash" }),
    { fact: { kind: "identity", memoryId: "m" } },
    fact({ namespace: "", explicitSaveExemptAfterUs: "-infinity", ...withEmbedding(vector(5)) }),
  ];
  const stats = {};
  const params = /** @type {NonNullable<ReturnType<typeof factVectorParams>>} */ (factVectorParams(facts, OID, stats));
  assert.equal(stats.covered, 0);
  assert.deepEqual(decode(/** @type {Uint8Array} */ (params.vectors)), [vector(1), vector(2), vector(5)].map(float4s));
  assert.deepEqual(params.namespaces, [null, JSON.stringify("team:a"), JSON.stringify("")]);
  assert.deepEqual(params.exempts, [null, "1797800809685000", "-infinity"]);
  // The rest keep the text of factVectorsJson, in their order.
  assert.equal(params.json, factVectorsJson([facts[2], facts[3], facts[4], facts[5], facts[6], facts[7]]));
  // Without the vector type everything goes as text, exactly as before.
  assert.deepEqual(factVectorParams(facts, null), { json: factVectorsJson(facts), namespaces: null, vectors: null, exempts: null });
  // All binary: the text part is an empty array, so the query still reads vector_facts.
  assert.equal(factVectorParams([fact({})], OID)?.json, "[]");
  assert.equal(factVectorParams([], OID), null);
  assert.equal(factVectorParams([fact({ mode: "hash" })], OID), null);
});

test("binary entries with an exemption time are left out only when an untimed entry has the same namespace and float4 bits", () => {
  const legacy = fact({ explicitSaveExemptAfterUs: "1797800809685000" });
  const core = fact({});
  const nudged = vector(1);
  nudged[700] = nudged[700] * (1 + 2 ** -20);
  const swapped = vector(1);
  [swapped[1534], swapped[1535]] = [swapped[1535], swapped[1534]];
  /** @type {[string, object[], (string | null)[]][]} */
  const cases = [
    ["dual-written pair", [legacy, core], [null]],
    ["untimed first", [core, legacy], [null]],
    ["another float4", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(nudged) }), core], ["5", null]],
    ["same start, other end", [fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(swapped) }), core], ["5", null]],
    ["other namespace", [fact({ explicitSaveExemptAfterUs: "5", namespace: "team:a" }), core], ["5", null]],
    ["both timed", [fact({ explicitSaveExemptAfterUs: "5" }), fact({ explicitSaveExemptAfterUs: "9" })], ["5", "9"]],
    ["infinity is a time", [fact({ explicitSaveExemptAfterUs: "infinity" }), fact({ explicitSaveExemptAfterUs: "5" })], ["infinity", "5"]],
    ["kept entries close the gap", [legacy, fact({ explicitSaveExemptAfterUs: "7", ...withEmbedding(vector(2)) }), core], ["7", null]],
  ];
  for (const [label, facts, exempts] of cases) {
    const stats = {};
    const params = /** @type {NonNullable<ReturnType<typeof factVectorParams>>} */ (factVectorParams(facts, OID, stats));
    assert.deepEqual(params.exempts, exempts, label);
    assert.equal(stats.covered, facts.length - exempts.length, label);
    const sent = decode(/** @type {Uint8Array} */ (params.vectors));
    const expected = facts.map(({ fact: f }) => f).filter(f => exempts.includes(f.explicitSaveExemptAfterUs ?? null))
      .map(f => float4s(f.text.embedding));
    assert.deepEqual(sent, expected, label);
    assert.equal(params.namespaces?.length, sent.length, label);
  }
});

test("a dropped entry does not move another vector under a later comparison", () => {
  // w opens like v (its first float4s are v's) and differs later; dropping entry 0 must not let the personal
  // timed v be compared with team:b's v.
  const v = vector(2);
  const w = vector(2);
  [w[100], w[101]] = [w[101], w[100]];
  const facts = [
    fact({ explicitSaveExemptAfterUs: "5" }),
    fact(withEmbedding(w)),
    fact({ namespace: "team:b", ...withEmbedding(v) }),
    fact({}),
    fact({ explicitSaveExemptAfterUs: "5", ...withEmbedding(v) }),
  ];
  const stats = {};
  const params = /** @type {NonNullable<ReturnType<typeof factVectorParams>>} */ (factVectorParams(facts, OID, stats));
  assert.equal(stats.covered, 1);
  assert.deepEqual(params.exempts, [null, null, null, "5"]);
  assert.deepEqual(params.namespaces, [null, JSON.stringify("team:b"), null, null]);
  assert.deepEqual(decode(/** @type {Uint8Array} */ (params.vectors)), [w, v, vector(1), v].map(float4s));
});

test("in any order, both forms send exactly what the covered rule allows", () => {
  const u = vector(1), v = vector(2), w = vector(2);
  [w[100], w[101]] = [w[101], w[100]];
  /** @type {[number[], string | undefined, string | undefined][]} */
  const pool = [[u, undefined, undefined], [u, undefined, "5"], [w, undefined, undefined], [v, undefined, "9"],
    [v, "team:a", undefined], [v, "team:a", "infinity"], [w, "team:a", "5"], [u, "team:a", "9"], [w, undefined, "7"],
    [u, undefined, "infinity"], [v, "team:b", "5"], [w, "team:b", undefined]];
  /** @param {number[]} values */
  const bits = values => float4s(values).join(",");
  let seed = 11;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 300; round++) {
    const order = pool.map(entry => /** @type {const} */ ([next(), entry])).sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
    const facts = order.map(([embedding, namespace, exempt]) => fact({ namespace: namespace ?? null, explicitSaveExemptAfterUs: exempt, ...withEmbedding(embedding) }));
    // The rule, pair by pair: a timed entry goes only when an untimed one has its namespace and float4 bits.
    const expected = order.filter(([embedding, namespace, exempt]) => exempt === undefined || !order.some(other =>
      other[2] === undefined && other[1] === namespace && bits(other[0]) === bits(embedding)))
      .map(([embedding, namespace, exempt]) => JSON.stringify([namespace === undefined ? null : JSON.stringify(namespace), exempt ?? null, bits(embedding)])).sort();
    const binary = /** @type {NonNullable<ReturnType<typeof factVectorParams>>} */ (factVectorParams(facts, OID));
    assert.equal(binary.json, "[]");
    const sentBinary = decode(/** @type {Uint8Array} */ (binary.vectors)).map((values, k) =>
      JSON.stringify([binary.namespaces?.[k], binary.exempts?.[k], values.join(",")])).sort();
    assert.deepEqual(sentBinary, expected, `binary, round ${round}`);
    const sentText = JSON.parse(/** @type {string} */ (factVectorsJson(facts))).map((/** @type {any} */ row) =>
      JSON.stringify([row.namespace, row.exempt_after_us, JSON.parse(row.embedding).map(Math.fround).join(",")])).sort();
    assert.deepEqual(sentText, expected, `text, round ${round}`);
  }
});

/** Runs two vector reads in one run over a connection that may declare binary parameters.
 * @param {boolean | undefined} binaryParameters */
async function readPages(binaryParameters) {
  const owner = "owner";
  const axis = new Float32Array(1536);
  axis[0] = 1;
  const body = { kind: "text", namespace: null, origin: "forget", mode: "full", text: {
    digests: [{ alg: "sha256", keyId: null, pipeline: "core", redactionVersion: 1, value: "2".repeat(64) }],
    embedding: vector(5),
  } };
  const forget = { ...body, owner, actionId: "forget" };
  const factRows = [{
    fact_id: "vector-fact", action_id: forget.actionId, epoch: "1", created_at_us: "0", body,
    kind: body.kind, origin: body.origin, mode: body.mode, slot: factSlot(forget),
    incarnation: createHash("sha256").update(factIncarnationBody(forget)).digest("hex"),
  }];
  // Every candidate is hidden, so the ANN loop reads all its pages.
  const candidates = Array.from({ length: 3200 }, (_, i) => ({ id: String(i).padStart(4, "0"), core_namespace: null,
    revision: 1, updated_us: String(i), distance: i / 4000, vector_hidden: true, logical_hash: `sha256:${"1".repeat(64)}` }));
  /** @type {unknown[][]} */
  const sent = [];
  /** @type {string[]} */
  const statements = [];
  let typeReads = 0;
  const { run } = createPostgresUnitOfWork({
    async connect() {
      return {
        ...(binaryParameters === undefined ? {} : { binaryParameters }),
        release() {},
        async query(/** @type {string} */ sql, /** @type {any[]} */ values) {
          const result = (/** @type {unknown[]} */ rows) => ({ command: "SELECT", rows });
          if (sql.startsWith("WITH owner_state")) return result(factRows);
          if (sql === VECTOR_TYPE_SQL) {
            typeReads++;
            return result([{ oid: String(OID) }]);
          }
          if (sql.includes("AS eligible")) return result([{ eligible: candidates.length, embedded: candidates.length }]);
          if (sql.includes("current_setting")) return result([{ enable_sort: "on" }]);
          if (sql.includes("vector_norm(embedding) = 0")) return result([]);
          if (sql.startsWith("WITH candidates")) {
            assert.match(sql, /FROM vector_facts f/u);
            statements.push(sql);
            sent.push(values.slice(10));
            const excluded = new Set(Array.isArray(values[9]) ? values[9] : []);
            return result(candidates.filter(row => !excluded.has(row.id)).slice(0, values[8]));
          }
          return { command: sql === "COMMIT" || sql === "DISCARD ALL" ? sql : "SET", rows: [] };
        },
      };
    },
  });
  await run(owner, { readOnly: true }, async tx => {
    const vectors = createPostgresMemoryCandidates().vector;
    await vectors.vector(tx, { owner, namespaces: [null] }, axis, "test", 50);
    await vectors.vector(tx, { owner, namespaces: [null] }, axis, "test", 50);
  });
  return { sent, statements, typeReads, factBody: body };
}

test("every candidate page sends the same binary parameters, and the vector type is read once per run", async () => {
  const { sent, statements, typeReads } = await readPages(true);
  for (const sql of statements) assert.match(sql, /UNION ALL\s+SELECT \* FROM unnest\(\$12::text\[\], \$13::vector\[\], \$14::numeric\[\]\)/u);
  assert.equal(typeReads, 1);
  assert.ok(sent.length >= 4, `pages read: ${sent.length}`);
  for (const values of sent) assert.deepEqual(values, sent[0]);
  const [json, namespaces, vectors, exempts] = sent[0];
  assert.equal(json, "[]");
  assert.deepEqual(namespaces, [null]);
  assert.deepEqual(exempts, [null]);
  assert.deepEqual(decode(/** @type {Uint8Array} */ (vectors)), [float4s(vector(5))]);
});

test("a connection that does not declare binary parameters gets the text it got before", async () => {
  for (const declared of [undefined, false]) {
    const { sent, statements, typeReads, factBody } = await readPages(declared);
    assert.equal(typeReads, 0, `no type read (${declared})`);
    assert.ok(sent.length >= 4, `pages read: ${sent.length}`);
    for (const values of sent) assert.deepEqual(values, [factVectorsJson([{ fact: factBody }])]);
    for (const sql of statements) assert.doesNotMatch(sql, /unnest\(\$12/u);
  }
});
