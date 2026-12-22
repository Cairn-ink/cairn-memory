import { deliveryRows } from "./delivery-sources.mjs";
import { compareSortKey, compareUtf8, CoreError, tokenizeT1 } from "../../core/src/index.mjs";
import { copyReadScope, guardOwner, inputText, invalid } from "./memory-input.mjs";
import { SUPPRESSION_DISTANCE, SUPPRESSION_DISTANCE_TOLERANCE } from "../../core/src/privacy/fact-match.mjs";
import { toPostgresError } from "./errors.mjs";
import { CREATED_AT_US, memorySourceDenied, readCandidate } from "./memory-rows.mjs";
import { readVisibility, ROW_CHECKS, sharedRowReader } from "./memory-visibility.mjs";
import { MEMORY_FILTER, memoryScopeParams } from "./retrieval-scope.mjs";
import { ANN_SETUP_BATCH, DISABLE_SORT, HNSW_ITERATIVE_SCAN, READ_SORT, RESTORE_SORT } from "./statement-batches.mjs";
import { queryBatchInRun, runOperation } from "./uow.mjs";

/** @import { LexicalCandidates, VectorCandidates } from "../../core/src/ports/index.d.ts" */

const BATCH_SIZE = 128;
const ANN_POOL_SIZE = 400;
const MAX_VECTOR_PAGES = 8;
const MAX_VECTOR_OVERFETCH = 512;
const VECTOR_DIMENSION = 1536;
const MAX_COVERAGE_DENIAL_CHECKS = 1000;
const SUPPRESSION_CUTOFF = SUPPRESSION_DISTANCE + SUPPRESSION_DISTANCE_TOLERANCE;
const NEWEST = 'updated_at DESC, id COLLATE "C" DESC';

const FLOAT32_MIN_NORMAL = 2 ** -126;
const float32Bits = new Float32Array(1);
const float32Word = new Uint32Array(float32Bits.buffer);

/** Whether a double lies exactly halfway between two adjacent finite float32 values.
 * @param {number} value @param {number} near Math.fround(value), finite and nonzero */
function float32Tie(value, near) {
  if (near === value) return false;
  float32Bits[0] = near;
  float32Word[0] += (value > near) === (near > 0) ? 1 : -1;
  return value === (near + float32Bits[0]) / 2;
}

/**
 * The float4 PostgreSQL reads from String(value) when that is plain to see: for a normal, non-tie value in float4
 * range it is Math.fround(value), the float4 nearest it. Ties, subnormals, zeros of either sign and values outside
 * the float4 range return null; PostgreSQL's reading of their text is kept by sending that text unchanged.
 * @param {number} value
 * @returns {number | null}
 */
function float4Value(value) {
  const near = Math.fround(value);
  return Math.abs(value) >= FLOAT32_MIN_NORMAL && Number.isFinite(near) && !float32Tie(value, near) ? near : null;
}

/**
 * Text for one normalized vector element that PostgreSQL reads as exactly the float4 it reads from String(value),
 * the text this element had before. The column is vector(1536), which keeps float4 only, so the shorter text
 * changes nothing PostgreSQL computes. For a normal, non-tie value in float4 range both texts name the float4 nearest it:
 * Math.fround(value) printed with 9 significant digits, which always round-trip a float4 and lie far from any
 * float4 midpoint. Ties, subnormals, zeros of either sign and values outside the float4 range keep String(value).
 * @param {number} value
 */
export function float4Text(value) {
  const near = float4Value(value);
  if (near === null) return String(value);
  const text = near.toPrecision(9);
  const exponent = text.indexOf("e");
  let digits = exponent < 0 ? text : text.slice(0, exponent);
  if (digits.includes(".")) {
    let end = digits.length;
    while (digits[end - 1] === "0") end--;
    if (digits[end - 1] === ".") end--;
    digits = digits.slice(0, end);
  }
  return exponent < 0 ? digits : digits + text.slice(exponent);
}

/**
 * The vector_facts parameter: a JSON array with one { namespace, exempt_after_us, embedding } object per full text
 * fact that has an embedding, the embedding being the text of its normalized vector (or null when it cannot be
 * normalized). Each element is written by float4Text, so PostgreSQL reads the same float4 values it read from
 * JSON.stringify of the normalized vector, from about two thirds of the text. It is built from one fact at a time,
 * so no string per fact outlives this call. Returns null when no fact has an embedding.
 *
 * An entry with an exemption time is left out when an entry with none (null, not "infinity") has the same namespace
 * text and the same embedding text. The query reads vector_facts only in the suppression EXISTS, where the
 * exemption can only narrow what an entry hides, so the entry without one already hides every row the other
 * would: the result is the same for any data. A dual-write forget stores exactly such a pair (the core fact with
 * no exemption, the legacy row with its creation time). Entries without an exemption are always sent.
 * @param {readonly { fact: import("../../core/src/index.mjs").SuppressionFact }[]} facts
 * @param {{ covered?: number }} [stats] receives how many entries were left out that way (a count only)
 * @returns {string | null}
 */
export function factVectorsJson(facts, stats) {
  /** @type {(string | null)[]} */
  const parts = [];
  /** Entries with a vector: where their embedding text sits in parts, and whether they carry an exemption time. */
  /** @type {{ index: number, key: string, length: number, timed: boolean }[]} */
  const vectors = [];
  /** @type {Map<string, number[]>} entries without an exemption time, by namespace and embedding start */
  const open = new Map();
  for (const { fact } of facts) {
    if (fact.kind !== "text" || fact.mode !== "full" || fact.text.embedding == null) continue;
    const vector = fact.text.embedding;
    // Normalize before the float32 cast so narrow but nonzero facts retain their direction.
    const norm = Math.hypot(...vector);
    const namespace = fact.namespace == null ? null : JSON.stringify(fact.namespace);
    const exempt = fact.explicitSaveExemptAfterUs ?? null;
    const embedding = vector.length === VECTOR_DIMENSION && norm > 0 && Number.isFinite(norm)
      ? `[${vector.map(x => float4Text(x / norm)).join(",")}]` : null;
    if (embedding !== null) {
      // A bucket only: the whole embedding text is compared below.
      const key = JSON.stringify([namespace, embedding.length, embedding.slice(0, 64)]);
      vectors.push({ index: parts.length, key, length: embedding.length, timed: exempt !== null });
      if (exempt === null) {
        const same = open.get(key);
        if (same) same.push(parts.length);
        else open.set(key, [parts.length]);
      }
    }
    parts.push(JSON.stringify({ namespace, exempt_after_us: exempt, embedding }));
  }
  // The embedding text needs no JSON escaping, so it sits verbatim at the end of its entry: ..."embedding":"<text>"}
  const embeddingText = (/** @type {number} */ index, /** @type {number} */ length) => {
    const part = /** @type {string} */ (parts[index]);
    return part.slice(part.length - 2 - length, part.length - 2);
  };
  let covered = 0;
  for (const { index, key, length, timed } of vectors) {
    if (!timed) continue;
    const text = embeddingText(index, length);
    if (open.get(key)?.some(other => embeddingText(other, length) === text)) {
      parts[index] = null;
      covered++;
    }
  }
  if (stats) stats.covered = covered;
  const sent = parts.filter(part => part !== null);
  return sent.length ? `[${sent.join(",")}]` : null;
}

/** The type of the binary vector array: its element type's OID, which the binary array format carries. NULL,
 * not an error, when no vector type is visible; then every fact vector goes as text. */
export const VECTOR_TYPE_SQL = "SELECT to_regtype('vector')::oid::text AS oid";
/** The vector_facts rows sent as JSON text ($11). */
export const TEXT_FACT_ROWS = "SELECT * FROM jsonb_to_recordset($11::jsonb) AS f(namespace text, embedding vector(1536), exempt_after_us numeric)";
/** The vector_facts rows sent as binary vectors ($13), with their namespaces ($12) and exemption times ($14);
 * unnest pairs the three arrays by position. */
export const BINARY_FACT_ROWS = "SELECT * FROM unnest($12::text[], $13::vector[], $14::numeric[]) AS b(namespace, embedding, exempt_after_us)";
/** One binary vector[] element: its length word, the vector's dimension and unused words, then the float4s. */
const VECTOR_BLOCK = 8 + 4 * VECTOR_DIMENSION;
const ARRAY_HEADER = 20;

/**
 * The vector_facts parameters. A fact vector whose every normalized element has a plain float4 (float4Value) goes
 * as that float4 in one binary vector[] parameter, with its namespace text and exemption time in two arrays at the
 * same positions; PostgreSQL then reads the same float4 values it reads from the text, without text. Every other
 * fact, including those with no usable vector, goes in the JSON text of factVectorsJson. With no vector type OID
 * every fact goes as text.
 *
 * Among the binary vectors, an entry with an exemption time is left out when an entry with none has the same
 * namespace text and the same float4 bits, as factVectorsJson does with text (see there). A binary vector is
 * never compared with a text one, so such a pair split between the two is sent whole.
 *
 * The JSON text is "[]" when every vector went as binary, so the query reads vector_facts exactly when this is
 * not null.
 * @param {readonly { fact: import("../../core/src/index.mjs").SuppressionFact }[]} facts
 * @param {number | null} vectorType the vector type's OID, or null
 * @param {{ covered?: number }} [stats] receives how many entries were left out as covered (a count only)
 * @returns {{ json: string, namespaces: (string | null)[] | null, vectors: Uint8Array | null, exempts: (string | null)[] | null } | null}
 */
export function factVectorParams(facts, vectorType, stats) {
  /** @param {typeof facts[number]["fact"]} fact */
  const binaryShape = fact => vectorType !== null && fact.kind === "text" && fact.mode === "full" &&
    fact.text.embedding?.length === VECTOR_DIMENSION;
  let room = 0;
  for (const { fact } of facts) if (binaryShape(fact)) room++;
  const bytes = new Uint8Array(room ? ARRAY_HEADER + room * VECTOR_BLOCK : 0);
  const view = new DataView(bytes.buffer);
  const words = new Uint32Array(bytes.buffer);
  /** @type {typeof facts[number][]} */
  const textFacts = [];
  /** @type {{ namespace: string | null, exempt: string | null, key: string }[]} */
  const kept = [];
  for (const entry of facts) {
    const { fact } = entry;
    if (fact.kind !== "text" || !binaryShape(fact)) {
      textFacts.push(entry);
      continue;
    }
    const vector = /** @type {readonly number[]} */ (fact.text.embedding);
    // Normalize before the float32 cast so narrow but nonzero facts retain their direction.
    const norm = Math.hypot(...vector);
    const at = ARRAY_HEADER + kept.length * VECTOR_BLOCK;
    let plain = norm > 0 && Number.isFinite(norm);
    for (let i = 0; plain && i < VECTOR_DIMENSION; i++) {
      const value = float4Value(vector[i] / norm);
      if (value === null) plain = false;
      else view.setFloat32(at + 8 + 4 * i, value);
    }
    if (!plain) {
      textFacts.push(entry);
      continue;
    }
    view.setInt32(at, VECTOR_BLOCK - 4);
    view.setInt16(at + 4, VECTOR_DIMENSION);
    view.setInt16(at + 6, 0);
    const namespace = fact.namespace == null ? null : JSON.stringify(fact.namespace);
    // A bucket only: the whole vector is compared below.
    const key = JSON.stringify([namespace, Array.from(words.subarray((at + 8) / 4, (at + 40) / 4))]);
    kept.push({ namespace, exempt: fact.explicitSaveExemptAfterUs ?? null, key });
  }
  /** @type {Map<string, number[]>} entries without an exemption time, by namespace and vector start */
  const open = new Map();
  for (const [k, { exempt, key }] of kept.entries()) {
    if (exempt !== null) continue;
    const same = open.get(key);
    if (same) same.push(k);
    else open.set(key, [k]);
  }
  const sameVector = (/** @type {number} */ a, /** @type {number} */ b) => {
    const from = (ARRAY_HEADER + a * VECTOR_BLOCK + 8) / 4, to = (ARRAY_HEADER + b * VECTOR_BLOCK + 8) / 4;
    for (let i = 0; i < VECTOR_DIMENSION; i++) if (words[from + i] !== words[to + i]) return false;
    return true;
  };
  // Decide every entry against the vectors where they were written, then close the gaps: moving a vector
  // before every decision is made would let a later entry be compared with another entry's vector.
  const dropped = kept.map(({ exempt, key }, k) => exempt !== null && Boolean(open.get(key)?.some(other => sameVector(other, k))));
  /** @type {(string | null)[]} */
  const namespaces = [];
  /** @type {(string | null)[]} */
  const exempts = [];
  let covered = 0;
  for (const [k, { namespace, exempt }] of kept.entries()) {
    if (dropped[k]) {
      covered++;
      continue;
    }
    const out = namespaces.length;
    if (out !== k) bytes.copyWithin(ARRAY_HEADER + out * VECTOR_BLOCK, ARRAY_HEADER + k * VECTOR_BLOCK, ARRAY_HEADER + (k + 1) * VECTOR_BLOCK);
    namespaces.push(namespace);
    exempts.push(exempt);
  }
  const count = namespaces.length;
  if (count) {
    view.setInt32(0, 1);
    view.setInt32(4, 0);
    view.setUint32(8, /** @type {number} */ (vectorType));
    view.setInt32(12, count);
    view.setInt32(16, 1);
  }
  const textStats = { covered: 0 };
  const json = factVectorsJson(textFacts, textStats);
  if (stats) stats.covered = covered + textStats.covered;
  if (json === null && !count) return null;
  return { json: json ?? "[]", namespaces: count ? namespaces : null,
    vectors: count ? bytes.subarray(0, ARRAY_HEADER + count * VECTOR_BLOCK) : null, exempts: count ? exempts : null };
}

/** @type {WeakMap<object, Promise<number | null>>} the vector type's OID, read once per run */
const vectorTypes = new WeakMap();
/** @param {(text: string, values?: unknown[]) => Promise<{ rows: any[] }>} query @param {object} run */
function vectorTypeOid(query, run) {
  let type = vectorTypes.get(run);
  if (!type) {
    type = query(VECTOR_TYPE_SQL).then(({ rows: [row] }) => {
      const oid = Number(row?.oid);
      return Number.isSafeInteger(oid) && oid > 0 && oid <= 0xffffffff ? oid : null;
    });
    vectorTypes.set(run, type);
  }
  return type;
}

/** @param {Pick<import("../../core/src/index.mjs").FactMatchPolicy, "hashSessionKey"> & import("./delivery-sources.mjs").DeliveryOptions & {textMarks?: boolean, allowNonNullNamespace?: boolean}} [options]
 * @returns {{ lexical: LexicalCandidates, vector: VectorCandidates }} */
export function createPostgresMemoryCandidates(options = {}) {
  const { hashSessionKey, textMarks = false, allowNonNullNamespace = false } = options;
  return {
    lexical: {
      async lexical(tx, scope, queryText, depth) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        const text = inputText(queryText);
        if (!Number.isSafeInteger(depth) || depth < 1) invalid();
        if (!tokenizeT1(text).length) return { rows: [], matched: false };
        const namespaces = selection.keys.map(key => key === null ? null : JSON.parse(key));
        return runOperation(tx, async (query, run) => {
          const visibility = await readVisibility(query, selection.owner, hashSessionKey, run.visibilityFacts, sharedRowReader(tx, run), ROW_CHECKS);
          const columns = visibility.candidateColumns(namespaces, { textMarks });
          const result = [];
          const marked = visibility.sourceMasks(selection.owner)?.size;
          const budget = { remaining: MAX_COVERAGE_DENIAL_CHECKS, exhausted: false };
          const delivery = marked ? { ...options, budget } : options;
          for (let offset = 0; result.length < depth;) {
            const remaining = marked ? MAX_COVERAGE_DENIAL_CHECKS - offset : Infinity;
            const batchSize = Math.min(BATCH_SIZE, marked && offset ? Infinity : depth, remaining);
            if (!batchSize) return { rows: result, matched: result.length > 0, coverage: { complete: false } };
            const { rows } = await query(`SELECT ${columns}, pgroonga_score(tableoid, ctid) AS score
              FROM memories WHERE ${MEMORY_FILTER} AND text &@~ pgroonga_query_escape($7)
              ORDER BY score DESC, ${NEWEST} LIMIT $8 OFFSET $9`,
            [...memoryScopeParams(selection, false), text, batchSize, offset]);
            const checked = await deliveryRows(query, selection.owner, visibility,
              await visibility.check(rows.map(row => readCandidate(row, selection.owner))), delivery, run.visibilityFacts);
            if (budget.exhausted) return { rows: result, matched: result.length > 0, coverage: { complete: false } };
            offset += rows.length;
            for (const [i, { memory, hidden }] of checked.entries()) {
              if (hidden) continue;
              result.push({ ref: { type: /** @type {const} */ ("memory"), id: memory.id, namespace: memory.scope.namespace },
                score: rows[i].score, updatedAtUs: memory.updatedAtUs });
              if (result.length === depth) break;
            }
            if (rows.length < batchSize) break;
          }
          return { rows: result, matched: result.length > 0 };
        });
      },
    },
    vector: {
      async vector(tx, scope, queryVector, model, depth, _options) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        if (!(queryVector instanceof Float32Array) || !inputText(model) || !Number.isSafeInteger(depth) || depth < 1) invalid();
        const values = Array.from(queryVector);
        if (!values.length || !values.every(Number.isFinite)) invalid();
        // Hosted vectors have a fixed dimensionality. Other query dimensions have zero coverage.
        const matchesDimension = values.length === VECTOR_DIMENSION;
        const namespaces = selection.keys.map(key => key === null ? null : JSON.parse(key));
        const params = memoryScopeParams(selection, false);
        return runOperation(tx, async (query, run) => {
          const batched = Boolean(run.connection.queryBatch);
          let previousSortOn = false;
          let sortDisabled = false;
          async function restoreSort() {
            if (!sortDisabled) return;
            await query(RESTORE_SORT);
            sortDisabled = false;
          }
          // Receipt queries inside ANN pagination use the caller's original setting.
          /** @type {typeof query} */
          const visibilityQuery = batched ? async (text, values) => {
            await restoreSort();
            return query(text, values);
          } : query;
          const visibility = await readVisibility(visibilityQuery, selection.owner, hashSessionKey, run.visibilityFacts, sharedRowReader(tx, run), ROW_CHECKS);
          const facts = visibility.selectedFacts(namespaces);
          const { rows: [counts] } = await query(`SELECT count(*)::text AS eligible,
            count(*) FILTER (WHERE $7::boolean AND embedding_model = $8)::text AS embedded
            FROM memories WHERE ${MEMORY_FILTER}`, [...params, matchesDimension, model]);
          let eligible = Number(counts.eligible);
          let embedded = Number(counts.embedded);
          const gap = eligible - embedded;

          const identities = facts.flatMap(({ fact }) => fact.kind === "identity" ? [{
            id: fact.memoryId, namespace: fact.namespace == null ? null : JSON.stringify(fact.namespace),
            through_revision: fact.throughRevision ?? null,
          }] : []);
          const hiddenIds = new Set();
          if (identities.length) {
            const { rows } = await query(`SELECT DISTINCT m.id, m.embedding_model
              FROM jsonb_to_recordset($7::jsonb) AS f(id text, namespace text, through_revision bigint)
              CROSS JOIN LATERAL (
                SELECT id, embedding_model FROM memories m
                WHERE m.id = f.id AND ${MEMORY_FILTER} AND f.namespace IS NOT DISTINCT FROM m.core_namespace
                  AND (f.through_revision IS NULL OR m.revision <= f.through_revision)
                OFFSET 0
              ) m`, [...params, JSON.stringify(identities)]);
            for (const row of rows) {
              hiddenIds.add(row.id);
              eligible--;
              if (matchesDimension && row.embedding_model === model) embedded--;
            }
          }
          // The ranked pool need not visit every cited memory. Qualify coverage
          // separately, including references without an embedding for this model.
          const masks = visibility.sourceMasks(selection.owner);
          const budget = { remaining: MAX_COVERAGE_DENIAL_CHECKS, exhausted: false };
          const delivery = masks?.size ? { ...options, budget } : options;
          if (masks?.size && namespaces.some(ns => masks.has(ns) || masks.has(null))) {
            // Read only the narrow citation keys and one lookahead. No
            // address checks can complete an oversized corpus, so decide
            // that before fetching any archives or retained admissions.
            const { rows } = await visibilityQuery(`SELECT id, core_namespace, embedding_model FROM memories m
              WHERE ${MEMORY_FILTER} AND EXISTS (SELECT 1 FROM core_memory_receipts r
                WHERE r.user_id = m.user_id AND r.memory_id = m.id AND r.forgotten_at IS NULL)
              LIMIT $7`, [...params, MAX_COVERAGE_DENIAL_CHECKS + 1]);
            if (rows.length > MAX_COVERAGE_DENIAL_CHECKS) {
              return { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } };
            }
            const checked = await deliveryRows(visibilityQuery, selection.owner, visibility,
              rows.map(({ id, core_namespace }) => ({
                memory: { id, scope: { owner: selection.owner, namespace: core_namespace === null ? null : JSON.parse(core_namespace) } },
                hidden: hiddenIds.has(id),
              })), delivery, run.visibilityFacts);
            if (budget.exhausted) return { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } };
            for (const [i, { memory, hidden }] of checked.entries()) {
              if (!hidden || hiddenIds.has(memory.id)) continue;
              hiddenIds.add(memory.id);
              eligible--;
              if (matchesDimension && rows[i].embedding_model === model) embedded--;
            }
          }
          // A larger gap may conservatively leave coverage incomplete. Bounding the
          // receipt probes keeps this fallback from making a broad read expensive.
          if (gap > 0 && gap <= MAX_COVERAGE_DENIAL_CHECKS) {
            // FILTER applies the correlated receipt probe only to the uncovered rows.
            // Count denials without sending forgotten-source text for embedding.
            const { rows: [count] } = await query(`SELECT count(*) FILTER (WHERE ${memorySourceDenied("memories")})::text AS denied_unembedded
              FROM memories WHERE ${MEMORY_FILTER}
                AND ($7::boolean AND embedding_model = $8) IS NOT TRUE
                AND id <> ALL ($9::text[])`, [...params, matchesDimension, model, [...hiddenIds]]);
            eligible -= Number(count.denied_unembedded);
          }
          if (!embedded) return { rows: [], coverage: { eligible, embedded, complete: eligible === 0 } };

          // Every page and mode sends the same fact vectors: build their parameters once per request. Binary
          // vectors need a connection that binds a Uint8Array in binary format (see driver.d.mts).
          const binaryCandidates = run.connection.binaryParameters === true && facts.some(({ fact }) =>
            fact.kind === "text" && fact.mode === "full" && fact.text.embedding?.length === VECTOR_DIMENSION);
          const vectorType = binaryCandidates ? await vectorTypeOid(query, run) : null;
          const vectorStats = { covered: 0 };
          const vectorParams = factVectorParams(facts, vectorType, vectorStats);
          const vectorFactsJson = vectorParams?.json ?? null;
          const columns = visibility.candidateColumns(namespaces, { skipEmbedding: true, textMarks });
          const pageSize = Math.min(depth * 4, MAX_VECTOR_OVERFETCH);
          const preferIndex = embedded > pageSize * MAX_VECTOR_PAGES;
          const zeroQuery = values.every(value => value === 0);
          /** @type {Set<string>} */
          const seen = new Set();
          let checkedHidden = 0;
          let zerosExhausted = false;
          let poolRequested = 0;
          let poolReturned = 0;
          /** @type {Awaited<ReturnType<VectorCandidates["vector"]>>["rows"]} */
          const result = [];

          /** @param {"ann" | "exact" | "orthogonal" | "zero"} mode */
          async function collect(mode) {
            const ann = mode === "ann";
            const exact = mode === "exact";
            const size = ann ? ANN_POOL_SIZE : pageSize;
            const distance = ann || exact ? "embedding <=> $8::vector" : "1::float8";
            const filter = ann ? `AND id <> ALL ($10::text[]) AND ${distance} <> 'NaN'::float8`
              : exact ? `AND ($10::float8 IS NULL OR ${distance} > $10)
              AND ${distance} <> 'NaN'::float8` : mode === "zero" ? "AND vector_norm(embedding) = 0" : "";
            // The bare operator drives HNSW. The exact path keeps the entire distance tie group.
            const boundary = ann ? `ORDER BY ${distance} LIMIT $9`
              : exact ? `ORDER BY (${distance}) + 0 FETCH FIRST $9 ROWS WITH TIES`
              : `ORDER BY ${NEWEST} LIMIT $9 OFFSET $10`;
            // The pool's distance is computed from the stored vector. Force a fresh sort of
            // that value because the index can emit candidates out of distance order.
            const rankDistance = ann ? "c.distance + 0" : "c.distance";
            const binaryFacts = vectorParams?.vectors ? `
              UNION ALL
              ${BINARY_FACT_ROWS}` : "";
            const vectorFacts = vectorFactsJson !== null ? `, vector_facts AS MATERIALIZED (
              ${TEXT_FACT_ROWS}${binaryFacts}
            )` : "";
            const suppression = vectorFactsJson !== null ? `EXISTS (
              SELECT 1 FROM vector_facts f
              WHERE f.namespace IS NOT DISTINCT FROM m.core_namespace
                AND NOT (f.exempt_after_us IS NOT NULL AND m.source_kind IN ('mcp', 'web')
                  AND ${CREATED_AT_US} > f.exempt_after_us)
                AND (f.embedding IS NULL OR NOT ((m.embedding <=> f.embedding) > ${SUPPRESSION_CUTOFF}
                  AND (m.embedding <=> f.embedding) <> 'NaN'::float8))
            )` : "false";
            /** @type {number | null} */
            let afterDistance = null;
            for (let page = 0; page < MAX_VECTOR_PAGES; page++) {
              // Under relaxed ordering a distance boundary can skip candidates on extension.
              // Exclude every previously checked ID in the same snapshot, including hidden rows.
              const cursor = ann ? [...seen] : exact ? afterDistance : page * pageSize;
              /** @type {unknown[]} */
              const arguments_ = [...params, model, JSON.stringify(values), size, cursor];
              if (vectorFactsJson !== null) arguments_.push(vectorFactsJson);
              if (vectorParams?.vectors) arguments_.push(vectorParams.namespaces, vectorParams.vectors, vectorParams.exempts);
              if (ann && previousSortOn && !sortDisabled) {
                await query(DISABLE_SORT);
                sortDisabled = true;
              }
              const { rows } = await query(`WITH candidates AS MATERIALIZED (
                  SELECT id, updated_at, ${distance} AS distance FROM memories
                  WHERE ${MEMORY_FILTER} AND embedding_model = $7 AND $8::vector IS NOT NULL ${filter}
                  ${boundary}
                )${vectorFacts}
                SELECT page.*, c.distance FROM candidates c CROSS JOIN LATERAL (
                  SELECT ${columns}, ${suppression} AS vector_hidden, ${memorySourceDenied("m")} AS source_denied
                  FROM memories m WHERE m.id = c.id AND m.user_id = $1
                  OFFSET 0
                ) page ORDER BY ${rankDistance}, c.updated_at DESC, c.id COLLATE "C" DESC`, arguments_);
              if (ann) {
                poolRequested += size;
                poolReturned += rows.length;
              }
              const pending = rows.filter(row => !seen.has(row.id) && Number.isFinite(row.distance));
              const denied = new Set(pending.filter(row => row.source_denied).map(row => row.id));
              const checked = await deliveryRows(visibilityQuery, selection.owner, visibility,
                await visibility.check(pending.map(row => readCandidate(row, selection.owner)), false, denied), delivery, run.visibilityFacts);
              if (budget.exhausted) return false;
              for (const [i, { memory, hidden }] of checked.entries()) {
                seen.add(memory.id);
                if (hidden || pending[i].vector_hidden) {
                  checkedHidden++;
                  if (!hiddenIds.has(memory.id)) {
                    hiddenIds.add(memory.id);
                    eligible--;
                    embedded--;
                  }
                } else {
                  result.push({
                    ref: { type: "memory", id: memory.id, namespace: memory.scope.namespace },
                    updatedAtUs: memory.updatedAtUs, distance: pending[i].distance,
                  });
                }
              }
              result.sort((a, b) => a.distance - b.distance || compareSortKey(b.updatedAtUs, a.updatedAtUs) ||
                compareUtf8(b.ref.id, a.ref.id));
              if (result.length > depth) result.length = depth;
              if (exact) afterDistance = rows.at(-1)?.distance ?? null;
              if (mode === "zero") zerosExhausted = rows.length < size;
              if (rows.length < size || result.length >= depth) return true;
            }
            return false;
          }

          let checkedDepth;
          let annFilled = false;
          let annExhausted = false;
          if (zeroQuery) {
            checkedDepth = await collect("orthogonal");
          } else {
            // Prefer HNSW over sorting a broad owner. For selective scopes the planner can
            // still choose a bounded exact sort on the filtered rows.
            if (batched && preferIndex) {
              const [, { rows: [settings] }] = await queryBatchInRun(run, tx.readOnly, ANN_SETUP_BATCH, ["SET", "SELECT", "SET"]);
              if (settings?.enable_sort !== "on" && settings?.enable_sort !== "off") throw new CoreError("storage_error");
              previousSortOn = sortDisabled = settings.enable_sort === "on";
            } else {
              await query(HNSW_ITERATIVE_SCAN);
              if (preferIndex) {
                const { rows: [settings] } = await query(READ_SORT);
                previousSortOn = settings.enable_sort === "on";
                if (previousSortOn) {
                  await query(DISABLE_SORT);
                  sortDisabled = true;
                }
              }
            }
            try {
              checkedDepth = await collect(preferIndex ? "ann" : "exact");
            } catch (error) {
              // PostgreSQL restores transaction-local settings on rollback after a SQL failure.
              // If only result processing failed, the setting can still be restored here.
              if (batched && sortDisabled && !run.statementFailure) {
                try {
                  await restoreSort();
                } catch {
                  run.failure = toPostgresError(error);
                }
              }
              throw error;
            }
            await restoreSort();
            annFilled = preferIndex && result.length >= depth;
            // Zero vectors have no cosine index entry. They rank at distance 1.
            if (result.length < depth || result[depth - 1].distance >= 1) {
              const checkedNonzero = seen.size - checkedHidden;
              const checkedZeros = await collect("zero");
              checkedDepth &&= checkedZeros;
              if (preferIndex && !annFilled && checkedZeros) {
                const checked = seen.size - checkedHidden;
                let zeros = checked - checkedNonzero;
                // A short zero page accounts for all zeros. If a full page filled depth,
                // count the remaining zeros to distinguish ANN exhaustion from cutoff.
                if (!zerosExhausted && checked !== embedded) {
                  const { rows: [count] } = await query(`SELECT count(*)::text AS zeros FROM memories
                    WHERE ${MEMORY_FILTER} AND embedding_model = $7 AND vector_norm(embedding) = 0
                    AND id <> ALL ($8::text[])`, [...params, model, [...hiddenIds]]);
                  zeros = Number(count.zeros);
                }
                annExhausted = checkedNonzero === embedded - zeros;
              }
            }
          }
          const complete = !budget.exhausted && eligible === embedded && (preferIndex && !zeroQuery
            ? annFilled || annExhausted
            : checkedDepth && result.length >= Math.min(depth, embedded));
          return {
            coverage: {
              eligible, embedded, complete,
              ...(poolRequested > 0 && { pool: { requested: poolRequested, returned: poolReturned } }),
              ...(vectorStats.covered > 0 && { coveredFacts: vectorStats.covered }),
            },
            rows: result,
          };
        });
      },
    },
  };
}
