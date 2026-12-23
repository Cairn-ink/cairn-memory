import { attachTextMarks } from "./text-marks.mjs";
import { allDigests, CoreError } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { readSourceKind } from "./memory-metadata.mjs";

/** @import { MemoryRow, Receipt } from "../../core/src/ports/index.d.ts" */
/** @import { TextDigest } from "../../core/src/index.mjs" */
/** @import { Run } from "./uow.mjs" */
/** @import { Connection } from "./driver.mjs" */
/** @typedef {Connection["query"]} Query */

export const TEXT_HASH = "'sha256:' || text_hash";
export const CREATED_MS = "COALESCE(core_created_at_ms, floor(EXTRACT(EPOCH FROM created_at) * 1000))";
export const CREATED_AT_US = "trunc(EXTRACT(EPOCH FROM created_at) * 1000000)";
export const WRITE_TIME_US = "(EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint";
export const MATCH_COLUMNS = `id, core_namespace, revision, ${WRITE_TIME_US}::text AS updated_us`;
export const MEMORY_COLUMNS = `${MATCH_COLUMNS}, ${TEXT_HASH} AS logical_hash, core_digests, kind, origin,
  confidence, text, source_kind, source_client, source_session_id, ${CREATED_MS}::text AS created_ms,
  ${CREATED_AT_US}::text AS created_at_us,
  embedding_model, embedding::text, currentness`;

/** @param {string} parameter */
export function timestampUs(parameter) {
  // Split days from the µs remainder before interval multiplication to keep the exact sort key.
  const us = `${parameter}::bigint`;
  return `((TIMESTAMP 'epoch' + (${us} / 86400000000)::integer * INTERVAL '1 day'
    + (${us} % 86400000000) * INTERVAL '1 microsecond') AT TIME ZONE 'UTC')`;
}

// A whole-day boundary within PostgreSQL's timestamp range.
const MIN_TIMESTAMP_MS = -210866716800000;

/** @param {number} ms */
export function timestampParts(ms) {
  if (ms < MIN_TIMESTAMP_MS || !Number.isSafeInteger(ms)) return { us: null, exact: ms };
  return { us: (BigInt(ms) * 1000n).toString(), exact: null };
}

/** @param {number} ms */
function receiptTimestamp(ms) {
  const { us, exact } = timestampParts(ms);
  if (exact === null) return { us, exact };
  const whole = Math.trunc(ms);
  const micros = Math.round((ms - whole) * 1000);
  return Number.isSafeInteger(whole) && ms >= MIN_TIMESTAMP_MS && whole + micros / 1000 === ms
    ? { us: (BigInt(whole) * 1000n + BigInt(micros)).toString(), exact: null } : { us: null, exact };
}

/** @param {bigint} us */
export function floorMillis(us) {
  return Number((us - (us < 0n ? 999n : 0n)) / 1000n);
}

/** @param {any} row @param {string} owner @param {bigint} updatedAtUs */
function readVisibilityFields(row, owner, updatedAtUs) {
  return {
    id: /** @type {string} */ (row.id),
    scope: { owner, namespace: /** @type {string | null} */ (row.core_namespace === null ? null : JSON.parse(row.core_namespace)) },
    textHash: /** @type {string} */ (row.logical_hash),
    revision: /** @type {number} */ (row.revision),
    source: { client: /** @type {string | null} */ (row.source_client ?? null),
      sessionId: /** @type {string | null} */ (row.source_session_id ?? null) },
    createdAtMs: Number(row.created_ms), updatedAtMs: floorMillis(updatedAtUs), updatedAtUs,
  };
}

/** @param {any} row @param {string} owner @returns {MemoryRow} */
export function readMemory(row, owner) {
  const fields = readVisibilityFields(row, owner, BigInt(row.updated_us));
  const kind = readSourceKind(row.source_kind);
  return {
    ...fields,
    kind: row.kind, origin: row.origin ?? (kind === "plugin" ? "inferred" : "explicit"),
    text: row.text, confidence: row.confidence, source: { kind, ...fields.source },
    embedding: { model: row.embedding_model, vector: JSON.parse(row.embedding) },
    historical: row.currentness === "historical",
  };
}

/** @param {any} row @param {string} owner */
export function readEntry(row, owner) {
  const memory = readMemory(row, owner);
  attachTextMarks(memory, row.core_text_marks);
  return { memory, digests: /** @type {TextDigest[] | null} */ (row.core_digests),
    ...physicalSource(row) };
}

/** @param {any} row
 * @returns {{ sourceKind: string | undefined, createdAtUs: bigint | "-Infinity" | "Infinity" | undefined }} */
function physicalSource(row) {
  const us = /** @type {string | null | undefined} */ (row.created_at_us);
  return {
    sourceKind: /** @type {string | undefined} */ (row.source_kind),
    createdAtUs: us === "Infinity" || us === "-Infinity" ? us : us == null ? undefined : BigInt(us),
  };
}

/** @typedef {ReturnType<typeof readEntry>} MemoryEntry */
/** @typedef {ReturnType<typeof readCandidate>} CandidateEntry */

/** @param {any} row @param {string} owner */
export function readCandidate(row, owner) {
  const memory = {
    // Relation reads only need the timestamp when a window fact applies.
    ...readVisibilityFields(row, owner, BigInt(row.updated_us ?? 0)),
    text: /** @type {string | undefined} */ (row.text ?? undefined),
    embedding: row.embedding == null ? undefined : { vector: /** @type {number[]} */ (JSON.parse(row.embedding)) },
  };
  attachTextMarks(memory, row.core_text_marks);
  return { memory, digests: /** @type {TextDigest[] | null} */ (row.core_digests), ...physicalSource(row) };
}

/** @param {boolean} textMarks */
export function visibilityColumns(textMarks) {
  return textMarks ? MEMORY_COLUMNS + ", core_text_marks" : MEMORY_COLUMNS;
}

/** @param {Query} query @param {string} owner @param {string | null} namespace @param {string} id */
export function selectMemory(query, owner, namespace, id) {
  return selectVisibilityMemory(query, owner, namespace, id, false);
}

/** @param {Query} query @param {string} owner @param {string | null} namespace @param {string} id @param {boolean} textMarks */
export async function selectVisibilityMemory(query, owner, namespace, id, textMarks) {
  const { rows: [row] } = await query(`SELECT ${visibilityColumns(textMarks)} FROM memories
    WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2 AND id = $3`, [owner, namespace, id]);
  return row ? readEntry(row, owner) : null;
}

/** @param {Query} query @param {string} owner @param {Run} run @param {{perCall?: boolean}} [options] */
export async function advanceIndex(query, owner, run, { perCall = false } = {}) {
  if (run.indexStart !== undefined && !perCall) return;
  const { rows: [row] } = await query(`INSERT INTO core_owner_state (user_id, index_revision) VALUES ($1, 1)
    ON CONFLICT (user_id) DO UPDATE SET index_revision = core_owner_state.index_revision + 1
    RETURNING index_revision::text`, [owner]);
  run.indexStart ??= BigInt(row.index_revision) - 1n;
}

/** @param {string} ids SQL expression returning the selected memory IDs as text[]. */
function activeReceiptsSql(ids) {
  return `FROM core_memory_receipts WHERE user_id = $1 AND memory_id = ANY(${ids}) AND forgotten_at IS NULL`;
}

/** @param {string} owner @param {string | null} namespace @param {string} memoryId
 * @param {Pick<Receipt, "client" | "sessionId" | "messageId">} receipt */
export function canonicalReceiptId(owner, namespace, memoryId, { client, sessionId, messageId }) {
  return sha256Hex(JSON.stringify([owner, namespace, memoryId, client, sessionId, messageId]));
}

/** @param {string} ids SQL expression returning the selected memory IDs as text[]. */
export function memoryReceiptSourcesSql(ids) {
  return `SELECT memory_id, client, session_id AS "sessionId" ${activeReceiptsSql(ids)}`;
}

/**
 * Two source addresses match when their session and message are equal and either
 * their clients are equal or the session starts with `mcp-save:` and exactly one
 * client is `mcp`, in either direction.
 * Returns the client predicates to use alongside session and message equality.
 * @param {string} rowClient SQL client column for the row being matched.
 * @param {string} otherClient SQL client expression for the other address.
 * @param {string} session SQL session expression for either address.
 */
export function sourceAddressClientPredicates(rowClient, otherClient, session) {
  const explicitSave = `starts_with(${session}, 'mcp-save:')`;
  return [
    `${rowClient} = ${otherClient}`,
    `${explicitSave}
          AND ${otherClient} <> 'mcp' AND ${rowClient} = 'mcp'`,
    `${explicitSave}
          AND ${otherClient} = 'mcp' AND ${rowClient} <> 'mcp'`,
  ];
}

/** @param {string} columns @param {string} address @param {readonly string[]} clients */
function selectForgottenReceipts(columns, address, clients) {
  // Separate branches keep the exact client in the index condition.
  return clients.map(client => `SELECT ${columns} FROM core_memory_receipts forgotten
    WHERE forgotten.forgotten_at IS NOT NULL AND ${address} AND ${client}`).join("\n  UNION ALL\n  ");
}

/** @param {string} receipt SQL alias or table name of the receipt or Raw row.
 * @param {string} [resolved] SQL text array of additional proven conversation clients. */
export function forgottenReceiptAtAddress(receipt, resolved) {
  return selectForgottenReceipts("1", `forgotten.user_id = ${receipt}.user_id
    AND forgotten.session_id = ${receipt}.session_id AND forgotten.message_id = ${receipt}.message_id`,
  [...sourceAddressClientPredicates("forgotten.client", `${receipt}.client`, `${receipt}.session_id`),
    ...(resolved ? [`forgotten.client IN (SELECT unnest(${resolved}))`] : [])]);
}

// Callers collect message IDs in a set across the client branches.
export const FORGOTTEN_MESSAGE_IDS = selectForgottenReceipts("DISTINCT message_id",
  "forgotten.user_id = $1 AND forgotten.session_id = $3 AND forgotten.message_id = ANY($4::text[])",
  sourceAddressClientPredicates("forgotten.client", "$2", "$3"));

/** The messages with these IDs that were forgotten in the other conversations of the client. */
export const FORGOTTEN_ELSEWHERE = selectForgottenReceipts("forgotten.session_id, forgotten.message_id, forgotten.memory_id",
  "forgotten.user_id = $1 AND forgotten.session_id <> $3 AND forgotten.message_id = ANY($4::text[])",
  sourceAddressClientPredicates("forgotten.client", "$2", "$3"));

// The address branches match aliases even when provenance is missing or mixed.
export const FORGOTTEN_RECEIPT = `${selectForgottenReceipts("1",
  "forgotten.user_id = $1 AND forgotten.session_id = $3 AND forgotten.message_id = $4", [
    "forgotten.client = ANY($2::text[])",
    ...sourceAddressClientPredicates("forgotten.client", "$5", "$3"),
  ])}
  LIMIT 1`;

/** @param {string} memory SQL alias for a memory row. */
export function memorySourceDenied(memory) {
  const address = `denied.user_id = receipt.user_id
    AND COALESCE(':' || denied.core_namespace, '') = COALESCE(':' || ${memory}.core_namespace, '')
    AND denied.session_id = receipt.session_id AND denied.message_id = receipt.message_id`;
  const clientMatches = sourceAddressClientPredicates("denied.client", "receipt.client", "receipt.session_id")
    .map(predicate => `SELECT 1 FROM public.core_forgotten_sources denied
        WHERE ${address} AND ${predicate}`)
    .join(`
        UNION ALL
        `);
  return `EXISTS (
    SELECT 1 FROM core_memory_receipts receipt
    WHERE receipt.user_id = ${memory}.user_id AND receipt.memory_id = ${memory}.id AND receipt.forgotten_at IS NULL
      AND EXISTS (
        ${clientMatches}
      )
  )`;
}

/** @param {string} ids SQL expression returning the selected memory IDs as text[]. */
export function deniedMemorySourcesSql(ids) {
  return `SELECT m.id AS memory_id FROM memories m
    WHERE m.user_id = $1 AND m.id = ANY(${ids}) AND ${memorySourceDenied("m")}`;
}

/** @param {string} ids SQL expression returning the selected memory IDs as text[].
 * @param {string} [limit] SQL expression limiting the returned receipts.
 * @param {boolean} [seek] Continue after the previous receipt key.
 * @param {boolean} [delivery] Exclude addresses withdrawn by a forgotten sharer. */
export function memoryReceiptsSql(ids, limit = "NULL", delivery = false, seek = false) {
  return `SELECT memory_id, client, session_id, message_id, role,
      COALESCE(core_occurred_at_ms, EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_ms
    ${activeReceiptsSql(ids)}
    ${seek ? 'AND (memory_id COLLATE "C", client COLLATE "C", session_id COLLATE "C", message_id COLLATE "C") > ($4,$5,$6,$7)' : ""}
    ${delivery ? `AND NOT EXISTS (
      ${forgottenReceiptAtAddress("core_memory_receipts")}
    )` : ""}
    ORDER BY memory_id COLLATE "C", client COLLATE "C", session_id COLLATE "C", message_id COLLATE "C"
    LIMIT ${limit}`;
}

/** @param {any[]} rows */
export function decodeReceipts(rows) {
  /** @type {Map<string, Receipt[]>} */
  const result = new Map();
  for (const row of rows) {
    let receipts = result.get(row.memory_id);
    if (!receipts) result.set(row.memory_id, receipts = []);
    receipts.push({
      client: row.client, sessionId: row.session_id, messageId: row.message_id, role: row.role,
      occurredAtMs: row.occurred_ms === null ? null : Number(row.occurred_ms),
    });
  }
  return result;
}

/** @param {Query} query @param {string} owner @param {readonly string[]} ids */
export async function* receiptPages(query, owner, ids) {
  if (!ids.length) return;
  const size = 512;
  /** @type {string[]} */
  let after = [];
  while (true) {
    const { rows } = await query(memoryReceiptsSql("$2::text[]", "$3", false, after.length > 0),
      [owner, ids, size, ...after]);
    if (rows.length) yield decodeReceipts(rows);
    if (rows.length < size) return;
    const last = rows.at(-1);
    after = [last.memory_id, last.client, last.session_id, last.message_id];
  }
}

/** @param {Query} query @param {string} owner @param {readonly string[]} ids @param {number} [limit] @param {boolean} [delivery]
 * @returns {Promise<Map<string, Receipt[]>>} */
export async function readReceipts(query, owner, ids, limit, delivery) {
  if (ids.length === 0) return new Map();
  const { rows } = await query(memoryReceiptsSql("$2::text[]", "$3", delivery), [owner, ids, limit ?? null]);
  return decodeReceipts(rows);
}

/** @param {Query} query @param {string} owner @param {string} id @param {readonly Receipt[]} receipts */
export async function attachReceipts(query, owner, id, receipts) {
  if (receipts.length === 0) return false;
  const times = receipts.map(({ occurredAtMs }) =>
    occurredAtMs === null ? { us: null, exact: null } : receiptTimestamp(occurredAtMs));
  const result = await query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, occurred_at, core_occurred_at_ms)
    SELECT $1, $2, client, session_id, message_id, role, ${timestampUs("us")}, exact_ms
    FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::double precision[])
      WITH ORDINALITY AS receipt(client, session_id, message_id, role, us, exact_ms, ordinal)
    ORDER BY ordinal ON CONFLICT (user_id, memory_id, client, session_id, message_id) DO NOTHING
    RETURNING memory_id`, [owner, id, receipts.map(r => r.client), receipts.map(r => r.sessionId),
    receipts.map(r => r.messageId), receipts.map(r => r.role), times.map(t => t.us), times.map(t => t.exact)]);
  return result.rows.length > 0;
}

/** @param {Query} query @param {string} owner @param {string} id */
export async function deleteActiveReceipts(query, owner, id) {
  // Marked rows are replay tombstones. Their memory ID is only a storage key.
  await query("DELETE FROM core_memory_receipts WHERE user_id = $1 AND memory_id = $2 AND forgotten_at IS NULL", [owner, id]);
}

/** @param {{text: string, digests?: TextDigest[]}} row */
export async function contentDigests(row) {
  return row.digests ?? await allDigests(row.text);
}

/** @param {string} hash A validated core hash. */
export function storageHash(hash) {
  return hash.slice("sha256:".length);
}

/** @param {unknown} value */
export function readRevisionNumber(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new CoreError("invalid_input");
  }
  return value;
}
