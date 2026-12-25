import { compareSortKey, compareUtf8 } from "../../core/src/index.mjs";
import { readCandidate, storageHash } from "./memory-rows.mjs";
import { DISABLE_SORT, HNSW_ITERATIVE_SCAN, READ_SORT, RESTORE_SORT } from "./statement-batches.mjs";

/** @import { DuplicateQuery, MemoryMatch, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { CandidateEntry, Query } from "./memory-rows.mjs" */
/** @import { readVisibility } from "./memory-visibility.mjs" */

/** @typedef {Awaited<ReturnType<typeof readVisibility>>} Visibility */

// Bound transfer and privacy checks per incoming vector.
const NEAR_CANDIDATE_LIMIT = 32;
// Overfetch 4× so relaxed scans can recover the closest rows and resolve ties before the final limit.
const NEAR_INDEX_LIMIT = 4 * NEAR_CANDIDATE_LIMIT;
// The vector index is shared by all owners. The scan passes the entries of other owners until it has filled the limit
// above. For an owner with few rows that is its tuple cap, tens of thousands of page reads. Owners with up to this many
// rows get an exact read of their own rows instead. In a table of tens of thousands of rows, a small part of them the
// owner's, that costs less than the scan at this size too. A host that knows its table can set another limit.
const OWN_ROWS_LIMIT = 2_000;

/** @param {number} excluded @param {number} hashes */
const nearFilter = (excluded, hashes) => `AND ($${excluded}::text IS NULL OR id <> $${excluded}) AND text_hash <> ALL($${hashes}::text[])
          AND currentness IS DISTINCT FROM 'historical'`;
const NEAR_FILTER = nearFilter(4, 5);

/** @param {string | null} columns */
const exactNearSql = columns => `SELECT ${columns},
        embedding <=> $3::vector AS distance FROM memories
        WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2
          ${NEAR_FILTER}
        ORDER BY embedding <=> $3::vector, updated_at DESC, id COLLATE "C" DESC LIMIT $6`;

// The same rows in the same order, always from a read of the owner's rows. The planner could take the HNSW index for
// the first sort key and finish with an incremental sort. Adding zero gives an order the index cannot supply.
// The inner read picks the rows first. Otherwise the columns, such as a vector as text, are computed for every row.
/** @param {string | null} columns */
const ownNearSql = columns => `SELECT ${columns}, distance FROM (
        SELECT *, embedding <=> $3::vector AS distance FROM memories
        WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2
          ${NEAR_FILTER}
        ORDER BY (embedding <=> $3::vector) + 0, updated_at DESC, id COLLATE "C" DESC LIMIT $6
      ) AS memories ORDER BY distance, updated_at DESC, id COLLATE "C" DESC`;

// Counts the owner's rows an approximate read could return, up to a limit. It reads no vectors.
const ELIGIBLE_NEAR_ROWS = `SELECT count(*)::int AS eligible FROM (SELECT 1 FROM memories
        WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2
          ${nearFilter(3, 4)}
        LIMIT $5) AS eligible_rows`;

// Counts all rows of the owner, also historical ones and other namespaces, so it needs no column outside the index.
const OWN_ROWS = "SELECT count(*)::int AS own FROM (SELECT 1 FROM memories WHERE user_id = $1 LIMIT $2) AS own_rows";

/** @param {DuplicateQuery} query */
export function exactHashes({ textHash, legacyHash }) {
  return legacyHash === undefined ? [storageHash(textHash)] : [storageHash(textHash), storageHash(legacyHash)];
}

/** @param {Query} query @param {string} owner @param {string} columns
 * @param {readonly string[]} hashes @param {string | undefined} excluded */
export async function exactCandidates(query, owner, columns, hashes, excluded) {
  if (!hashes.length) return [];
  const { rows } = await query(`SELECT ${columns} FROM memories
    WHERE user_id = $1 AND text_hash = ANY($2::text[]) AND ($3::text IS NULL OR id <> $3)`, [owner, hashes, excluded ?? null]);
  return rows;
}

/** @param {DuplicateQuery["embedding"]} embedding */
function nearVector(embedding) {
  if (embedding?.length !== 1536) return null;
  const vector = embedding.map(Math.fround);
  return vector.every(Number.isFinite) && vector.some(value => value !== 0) ? JSON.stringify(vector) : null;
}

/** @param {Query} query */
async function setupNearIndexScan(query) {
  // Parsing the vector literal loads pgvector on a fresh connection. Older versions omit this setting.
  const { rows: [iterative] } = await query(`SELECT setting FROM pg_settings
    WHERE name = 'hnsw.iterative_scan' AND '[1]'::vector IS NOT NULL`);
  if (iterative && iterative.setting !== "relaxed_order") await query(HNSW_ITERATIVE_SCAN);
  const { rows: [settings] } = await query(READ_SORT);
  const sortWasOn = settings?.enable_sort === "on";
  if (sortWasOn) await query(DISABLE_SORT);
  return sortWasOn;
}

/** @param {Query} query @param {Scope} scope @param {string | null} ns @param {Visibility} visibility
 * @param {DuplicateQuery[]} batch @param {boolean} near @param {number} threshold @param {string | undefined} excluded
 * @param {boolean} [approximateNear] @param {boolean} [textMarks] @param {number} [maxOwnRows] */
export async function duplicateMatches(query, scope, ns, visibility, batch, near, threshold, excluded, approximateNear = false, textMarks = false,
  maxOwnRows = OWN_ROWS_LIMIT) {
  const hashes = batch.map(exactHashes);
  const exactRows = await exactCandidates(query, scope.owner,
    visibility.candidateColumns([scope.namespace], { textMarks, exact: true, distance: batch.some(item => item.embedding?.length === 1536) }),
    [...new Set(hashes.flat())], excluded);
  const exact = new Map(exactRows.map(row => [storageHash(row.logical_hash), readCandidate(row, scope.owner)]));
  const nearColumns = near ? visibility.candidateColumns([scope.namespace], { textMarks }) : null;

  /** @type {Map<string, CandidateEntry>} */
  const entries = new Map();
  /** @param {CandidateEntry} entry @param {"exact" | "near"} match @param {number} cosine @returns {MemoryMatch} */
  function stored(entry, match, cosine) {
    const { id, revision, updatedAtUs } = entry.memory;
    entries.set(id, entry);
    return { kind: "stored", match, distance: cosine, id, revision, writeTimeUs: updatedAtUs };
  }

  /** @type {MemoryMatch[][]} */
  const matches = [];
  /** @type {boolean | undefined} */
  let restoreSort;
  /** @type {boolean | undefined} */
  let compareAll;
  for (const [i, item] of batch.entries()) {
    const key = hashes[i];
    const result = [...new Set(key)].flatMap(hash => {
      const entry = exact.get(hash);
      return entry ? [stored(entry, "exact", distance(item.embedding, entry.memory.embedding?.vector) ?? 0)] : [];
    });

    const vector = near ? nearVector(item.embedding) : null;
    if (vector !== null) {
      if (approximateNear && compareAll === undefined) {
        const { rows: [{ own }] } = await query(OWN_ROWS, [scope.owner, maxOwnRows + 1]);
        compareAll = own <= maxOwnRows;
      }
      const useIndex = approximateNear && !compareAll;
      if (useIndex && restoreSort === undefined) restoreSort = await setupNearIndexScan(query);
      const params = [scope.owner, ns, vector, excluded ?? null, key];
      // The explicit null branch lets the planner estimate the namespace using column statistics.
      let { rows } = useIndex
        ? await query(`SELECT ${nearColumns}, embedding <=> $3::vector AS distance FROM memories
        WHERE user_id = $1 AND (($2::text IS NULL AND core_namespace IS NULL) OR core_namespace = $2)
          ${NEAR_FILTER}
        ORDER BY embedding <=> $3::vector LIMIT $6`, [...params, NEAR_INDEX_LIMIT])
        : await query(compareAll ? ownNearSql(nearColumns) : exactNearSql(nearColumns), [...params, NEAR_CANDIDATE_LIMIT]);
      // A graph scan can stop without reaching the owner's nearest rows, for example when the vector sits
      // among hundreds of identical index entries. It then returns no rows or very few. Fewer rows than the
      // candidate limit are complete only if the owner has no more eligible rows. Otherwise an exact read
      // decides. A scan that ends at its tuple cap with more rows than that is left as it is: owners with a
      // small share of the table end there routinely, and their nearest rows come first.
      if (useIndex && rows.length < NEAR_CANDIDATE_LIMIT) {
        const { rows: [{ eligible }] } = await query(ELIGIBLE_NEAR_ROWS,
          [scope.owner, ns, excluded ?? null, key, NEAR_CANDIDATE_LIMIT]);
        if (eligible > rows.length) {
          ({ rows } = await query(ownNearSql(nearColumns), [...params, NEAR_CANDIDATE_LIMIT]));
        }
      }
      const withinThreshold = rows.filter(row => Number.isFinite(row.distance) && row.distance <= threshold);
      const ranked = useIndex ? withinThreshold.sort((a, b) => a.distance - b.distance ||
        compareSortKey(BigInt(b.updated_us), BigInt(a.updated_us)) || compareUtf8(b.id, a.id)).slice(0, NEAR_CANDIDATE_LIMIT)
        : withinThreshold;
      for (const row of ranked) {
        result.push(stored(entries.get(row.id) ?? readCandidate(row, scope.owner), "near", row.distance));
      }
    }
    for (let j = 0; j < i; j++) {
      const prior = key.includes(hashes[j][0]);
      if (!prior && !near) continue;
      const cosine = distance(item.embedding, batch[j].embedding);
      if (prior || (cosine !== undefined && cosine <= threshold)) {
        result.push({ kind: "prior", match: prior ? "exact" : "near", distance: cosine ?? 0, batchIndex: j });
      }
    }
    matches.push(result.sort(matchOrder));
  }
  // Restore sorting before visibility reads. The relaxed scan setting lasts until the transaction ends.
  if (restoreSort) await query(RESTORE_SORT);
  const scoped = [...entries.values()].filter(({ memory }) => memory.scope.namespace === scope.namespace);
  const visible = new Set((await visibility.check(scoped)).filter(entry => !entry.hidden).map(({ memory }) => memory.id));
  return { matches, visible };
}

/** @param {ArrayLike<number> | null | undefined} a @param {ArrayLike<number> | null | undefined} b */
function distance(a, b) {
  if (!a || !b || a.length !== b.length) return undefined;
  let aa = 0;
  let bb = 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    // Compare prior items at the same precision as rows persisted by pgvector.
    const x = Math.fround(a[i]);
    const y = Math.fround(b[i]);
    aa += x * x;
    bb += y * y;
    dot += x * y;
  }
  if (!aa || !bb || !Number.isFinite(dot)) return undefined;
  return 1 - Math.max(-1, Math.min(1, dot / Math.sqrt(aa * bb)));
}

/** @param {MemoryMatch} a @param {MemoryMatch} b */
function matchOrder(a, b) {
  if (a.match !== b.match) return a.match === "exact" ? -1 : 1;
  const byDistance = (a.distance ?? 0) - (b.distance ?? 0);
  if (byDistance) return byDistance;
  if (a.kind === "prior") return b.kind === "prior" ? b.batchIndex - a.batchIndex : -1;
  if (b.kind === "prior") return 1;
  if (a.writeTimeUs !== b.writeTimeUs) return a.writeTimeUs > b.writeTimeUs ? -1 : 1;
  return compareUtf8(b.id, a.id);
}
