import { CoreError, RAW_FIND_DEPTH, tokenizeT1 } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { originalRaw, visibleRawCorrectionBatch } from "../../core/src/service/raw-correction-verdict.mjs";
import { copyReadScope, guardOwner, inputText, invalid, pgText } from "./memory-input.mjs";
import { sourceAddressClientPredicates, timestampUs } from "./memory-rows.mjs";
import { createRawVisibility } from "./raw-visibility.mjs";
import { readPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { decode, encode, readStateToken, validateToken } from "./read-snapshot.mjs";
import { runOperation } from "./uow.mjs";

/** @import { ListRawMessages, RawAppliedRef, RawCandidates, RawSegment, RawVersionMatch } from "../../core/src/ports/index.d.ts" */
/** @import { RawReadOptions } from "./raw-visibility.mjs" */
/** @import { Query } from "./memory-rows.mjs" */
/** @typedef {ReturnType<typeof copyReadScope>} ReadSet */

const BATCH_SIZE = 128;
const OCCURRED_US = "(EXTRACT(EPOCH FROM r.occurred_at) * 1000000)::bigint";
const COLUMNS = `r.id, r.client, r.session_id, r.message_id, r.role, r.content, ${OCCURRED_US}::text AS occurred_us`;
const SELECTED = `r.user_id = $1 AND ($2::text[] IS NULL OR r.client = ANY($2))
  AND (NOT $3::boolean OR r.occurred_at IS NOT NULL)
  AND ($4::bigint IS NULL OR r.occurred_at >= ${timestampUs("($4::bigint * 1000)")})
  AND ($5::bigint IS NULL OR r.occurred_at < ${timestampUs("($5::bigint * 1000)")})`;
const TOMBSTONE_CLIENT = sourceAddressClientPredicates("r.client", "m.client", "r.session_id").join(" OR ");
const DENIED_ADDRESSES = sourceAddressClientPredicates("r.client", "d.client", "r.session_id")
  .map(client => `SELECT 1 FROM core_forgotten_sources d
    WHERE d.user_id = r.user_id AND d.session_id = r.session_id AND d.message_id = r.message_id
      AND COALESCE(':' || d.core_namespace, '') = '' AND ${client}`)
  .join("\n    UNION ALL\n    ");
// Tuple membership lets Postgres hash the withheld set as a filter on the timeline index scan.
const FILTER = `${SELECTED}
  AND r.client <> ALL($6::text[])
  AND (r.client, r.session_id) NOT IN (
    SELECT f.client, f.session_id FROM jsonb_to_recordset($7::jsonb) AS f(client text, session_id text))
  AND NOT EXISTS (SELECT 1 FROM core_memory_receipts m
    WHERE m.user_id = r.user_id AND m.session_id = r.session_id AND m.message_id = r.message_id
      AND m.forgotten_at IS NOT NULL AND (${TOMBSTONE_CLIENT}))
  AND NOT EXISTS (
    ${DENIED_ADDRESSES}
  )`;

const APPLIED_ADDRESS = "a.user_id = r.user_id AND a.raw_id = r.id";
const SEARCH_ORDER = 'score DESC, occurred_at DESC NULLS LAST, id COLLATE "C" DESC';
const RANKED_RAW = `
  WITH originals AS (
    SELECT ${COLUMNS}, r.occurred_at, r.xmin::text AS xmin, 0 AS applied_version,
      pgroonga_score(r.tableoid, r.ctid) AS score
    FROM raw_messages r WHERE ${FILTER} AND r.content &@~ pgroonga_query_escape($8)
      AND NOT EXISTS (SELECT 1 FROM core_raw_applied_text a WHERE ${APPLIED_ADDRESS})
    ORDER BY ${SEARCH_ORDER} LIMIT $9 OFFSET $10
  ), corrected AS (
    SELECT ${COLUMNS}, r.occurred_at, r.xmin::text AS xmin, a.version AS applied_version,
      pgroonga_score(a.tableoid, a.ctid) AS score
    FROM core_raw_applied_text a JOIN raw_messages r ON ${APPLIED_ADDRESS}
    WHERE ${FILTER} AND a.applied_text &@~ pgroonga_query_escape($8)
    ORDER BY ${SEARCH_ORDER} LIMIT $9 OFFSET $10
  )
  SELECT * FROM (
    SELECT *, 0 AS arm, row_number() OVER (ORDER BY ${SEARCH_ORDER}) AS rank FROM originals
    UNION ALL
    SELECT *, 1 AS arm, row_number() OVER (ORDER BY ${SEARCH_ORDER}) AS rank FROM corrected
  ) AS arms ORDER BY rank, arm`;

/** @param {string} xmin @param {number} version */
function rawWitness(xmin, version) {
  return JSON.stringify([xmin, version]);
}

/** @param {Query} query @param {string} owner @param {readonly Omit<RawSegment, "score">[]} originals
 * @param {Pick<Awaited<ReturnType<ReturnType<typeof createRawVisibility>>>, "visible">} visibility */
export function visiblePostgresRawCorrections(query, owner, originals, visibility) {
  const scope = { owner, namespace: null };
  return visibleRawCorrectionBatch(originals, addresses => readPostgresCorrectionHistory(query, scope, addresses), visibility.visible);
}

/** @param {ReadSet} scope @param {{withheldClients: string[], sessions: string}} visibility */
function params({ owner, clients, hasWindow, since, until }, { withheldClients, sessions }) {
  return [owner, clients, hasWindow, since, until, withheldClients, sessions];
}

/** @param {any} row @returns {RawSegment} */
function segment(row) {
  return { ref: { type: "raw", id: row.id, namespace: null }, client: row.client, sessionId: row.session_id,
    messageId: row.message_id, role: row.role, content: row.content,
    occurredAtMs: row.occurred_us === null ? null : Number(row.occurred_us) / 1000, score: row.score ?? 0 };
}

/** @param {string} cursor */
function pageAfter(cursor) {
  const [token, us, id, ...extra] = decode(cursor);
  if (extra.length || typeof token !== "string" || !pgText(id) || !id ||
      (us !== null && (typeof us !== "string" || !/^(?:0|-?[1-9][0-9]{0,18})$/u.test(us) ||
        BigInt(us) < -210866803200000000n || BigInt(us) > 9223372036854775807n))) {
    throw new CoreError("invalid_cursor");
  }
  validateToken(token, true);
  return { token, us, id };
}

/** @param {RawReadOptions} options */
export function createPostgresRawReads(options) {
  // What is brought along unasked says nothing forgotten, not even a document.
  const [readVisibility, unaskedVisibility] = [options.wholeDocuments, false].map(wholeDocuments =>
    createRawVisibility({ ...options, wholeDocuments }));

  /** @type {RawCandidates["raw"]} */
  async function raw(tx, scope, queryText, intent, options) {
    guardOwner(tx, scope);
    const selection = copyReadScope(tx.owner, scope, true);
    const text = inputText(queryText);
    const limit = options?.limit;
    const start = options?.offset;
    if (intent !== "search" && intent !== "context" || !Number.isSafeInteger(limit) || limit < 1) invalid();
    if (start !== undefined && (!Number.isSafeInteger(start) || start < 0)) invalid();
    const coverage = { complete: true };
    /** @param {RawSegment[]} pool @param {string} [version] */
    async function page(pool, version) {
      if (start === undefined) return { segments: pool, coverage };
      const state = await sha256Hex(JSON.stringify([version, pool]));
      return { segments: pool.slice(start, start + limit), coverage, page: { state, hasMore: start + limit < pool.length } };
    }
    if (!selection.keys.includes(null) || !tokenizeT1(text).length) return page([]);
    return runOperation(tx, async query => {
      const visibility = await (intent === "context" ? unaskedVisibility : readVisibility)(query, selection.owner, selection.clients);
      const segments = [];
      /** @type {Map<string, string>} */
      const witnesses = new Map();
      const depth = start === undefined ? limit : RAW_FIND_DEPTH;
      const batchSize = Math.min(BATCH_SIZE, depth);
      for (let offset = 0; segments.length < depth; offset += batchSize) {
        const { rows } = await query(RANKED_RAW, [...params(selection, visibility), text, batchSize, offset]);
        const byId = new Map(rows.map(row => [row.id, row]));
        const originals = [];
        for (const row of rows.map(segment)) {
          if (await visibility.visible(row)) originals.push(row);
        }
        const checked = await visiblePostgresRawCorrections(query, selection.owner, originals, visibility);
        for (const { original, text: content, appliedVersion } of checked) {
          const stored = byId.get(original.ref.id);
          if (stored.applied_version !== appliedVersion) continue;
          witnesses.set(original.ref.id, rawWitness(stored.xmin, appliedVersion));
          segments.push({ ...original, content, score: stored.score });
          if (segments.length === depth) break;
        }
        const originalsCount = rows.filter(row => row.arm === 0).length;
        if (originalsCount < batchSize && rows.length - originalsCount < batchSize) break;
      }
      let version;
      if (start !== undefined && (start > 0 || segments.length > limit)) {
        // Include rows outside the top 100 without sorting or materializing
        // the owner's Raw index. The ranked pool also tracks visibility changes.
        const { rows: [row] } = await query(`SELECT count(*)::text || ':' ||
          COALESCE(bit_xor(hashtextextended(r.id || ':' || r.xmin::text, 0)), 0)::text AS version
          FROM raw_messages r WHERE ${SELECTED}`, params(selection, visibility).slice(0, 5));
        version = row.version;
      }
      return { ...await page(segments, version), witnesses };
    });
  }

  /** @type {ListRawMessages["listRaw"]} */
  async function listRaw(tx, scope, page) {
    guardOwner(tx, scope);
    const selection = copyReadScope(tx.owner, scope, true);
    if (!page || !Number.isSafeInteger(page.limit) || page.limit < 1) invalid();
    const { cursor, limit } = page;
    const start = cursor === null ? null : pageAfter(cursor);
    return runOperation(tx, async (query, run) => {
      const token = await readStateToken(query, selection, run);
      if (start && start.token !== token) throw new CoreError("cursor_stale");
      if (!selection.keys.includes(null)) return { items: [], nextCursor: null };
      const visibility = await readVisibility(query, selection.owner, selection.clients);
      const items = [];
      const batchSize = Math.min(BATCH_SIZE, limit + 1);
      let nextCursor = null;
      // Separate the NULL tail so dated continuations are always a single index range.
      for (const unknown of [false, true]) {
        if (unknown ? selection.hasWindow : start?.us === null) continue;
        let after = start && (start.us === null) === unknown ? start : null;
        for (;;) {
          const values = [...params(selection, visibility), batchSize];
          let continuation = "";
          if (after) {
            if (unknown) {
              continuation = 'AND r.id COLLATE "C" > $9';
              values.push(after.id);
            } else {
              continuation = `AND (r.occurred_at, r.id COLLATE "C") > (${timestampUs("$9")}, $10::text COLLATE "C")`;
              values.push(after.us, after.id);
            }
          }
          const { rows } = await query(`SELECT ${COLUMNS} FROM raw_messages r WHERE ${FILTER}
            AND r.occurred_at IS ${unknown ? "" : "NOT "}NULL ${continuation}
            ORDER BY r.occurred_at, r.id COLLATE "C" LIMIT $8`, values);
          const checked = await visibility.visibleBatch(rows.map(segment));
          const byId = new Map(rows.map(row => [row.id, row]));
          for (const item of checked) {
            if (items.length === limit) return { items, nextCursor };
            items.push(item);
            if (items.length === limit) nextCursor = encode([token, byId.get(item.ref.id).occurred_us, item.ref.id]);
          }
          if (rows.length < batchSize) break;
          const last = rows.at(-1);
          after = { token, us: last.occurred_us, id: last.id };
        }
      }
      return { items, nextCursor: null };
    });
  }

  return { raw, listRaw };
}

/** @param {RawReadOptions} options */
export function createRawRefReader(options) {
  const readVisibility = createRawVisibility(options);
  /** @param {Query} query @param {ReadSet} scope @param {string[]} ids @param {RawVersionMatch} [matchesVersion] */
  return async function visibleRawRows(query, scope, ids, matchesVersion) {
    /** @type {Map<string, RawSegment>} */
    const visible = new Map();
    if (!scope.keys.includes(null) || !ids.length) return visible;
    const visibility = await readVisibility(query, scope.owner, scope.clients);
    const { rows } = await query(`SELECT ${COLUMNS}, r.xmin::text AS witness
      FROM raw_messages r WHERE ${FILTER} AND r.id = ANY($8::text[])`,
      [...params(scope, visibility), ids]);
    const witnesses = matchesVersion && new Map(rows.map(row => [row.id, rawWitness(row.witness, 0)]));
    for (const item of await visibility.visibleBatch(rows.map(segment))) {
      const { id } = item.ref;
      if (!matchesVersion || matchesVersion(item, witnesses?.get(id))) visible.set(id, item);
    }
    return visible;
  };
}

/** @param {RawReadOptions} options */
export function createRawAppliedRefReader(options) {
  const readVisibility = createRawVisibility(options);
  /** @param {Query} query @param {ReadSet} scope @param {readonly RawAppliedRef[]} refs @param {boolean} corrections */
  return async function readApplied(query, scope, refs, corrections) {
    if (!scope.keys.includes(null) || !refs.length) return [];
    const visibility = await readVisibility(query, scope.owner, scope.clients);
    const ids = refs.filter(ref => typeof ref === "string");
    const addresses = refs.filter(ref => typeof ref !== "string");
    const { rows } = await query(`SELECT ${COLUMNS}, r.xmin::text AS xmin
      FROM raw_messages r WHERE ${FILTER} AND (r.id = ANY($8::text[]) OR
        (r.client, r.session_id, r.message_id) IN (SELECT a.client, a."sessionId", a."messageId"
          FROM jsonb_to_recordset($9::jsonb) AS a(client text, "sessionId" text, "messageId" text)))`,
    [...params(scope, visibility), ids, JSON.stringify(addresses)]);
    const originals = await visibility.visibleBatch(rows.map(segment));
    const visible = corrections ? await visiblePostgresRawCorrections(query, scope.owner, originals, visibility)
      : originals.map(originalRaw);
    const byId = new Map(rows.map(row => [row.id, row.xmin]));
    const delivered = [];
    for (const row of visible) {
      // Applied reads and export can deliver both sides of any correction independently of the whole turn.
      if (row.steps.length && !await visibility.maskedClear(row.steps.flatMap(({ start, end, after }) =>
        [after, row.original.content.slice(start, end)]))) continue;
      delivered.push({ ...row, witness: rawWitness(byId.get(row.original.ref.id), row.appliedVersion) });
    }
    return delivered;
  };
}

export { COLUMNS as RAW_READ_COLUMNS, FILTER as RAW_READ_FILTER, segment as decodeRawSegment };
