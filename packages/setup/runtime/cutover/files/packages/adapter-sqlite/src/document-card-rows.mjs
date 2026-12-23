import { DOCUMENT_CARD_SEARCH_TEXT_VERSION } from "../../core/src/routing/index.mjs";
import { decodeJson, readSuppressionEpoch } from "./memory-rows.mjs";
import { exactScope } from "./placement-visibility.mjs";
import { copySession, rawSessionWhere } from "./raw-rows.mjs";
import { invalidInput, scopeKey, sha256, validateId } from "./storage-values.mjs";

/** @import { DocumentCardAmendment, DocumentCardEmbedding, DocumentCardStore, DocumentCardSourceMessage, Scope, StoredDocumentCardRecord } from "@cairn-ink/core/ports" */
/** @import { SQLOutputValue } from "node:sqlite" */
/** @import { Connection } from "./storage-values.mjs" */
/** @typedef {Record<string, SQLOutputValue>} Row */
/** @typedef {Parameters<DocumentCardStore<StoredDocumentCardRecord>["put"]>[2]} CardWrite */
/** @typedef {CardWrite["sourceMemories"]} MemoryLinks */
/** @typedef {{ namespace_key: string, card_id: string }} CardKey */
/** @typedef {{ namespace_key: string, memory_id: string }} MemoryKey */
/** @typedef {CardKey | MemoryKey} CheckItem a card, or a memory whose cards are checked if it is hidden */

export const cardWhere = exactScope + " AND card_id = ?";
export const cardColumns = "id, origin, title, body, content_hash, source_at_ms, created_at_ms, " +
  "CAST(updated_at_us AS TEXT) AS sort_key, revision, body_revision, stale, state";

/** @param {DocumentCardSourceMessage} source */
export function copyCardSource(source) {
  const session = copySession(source);
  const { messageId } = source;
  if (typeof messageId !== "string" || !messageId) invalidInput();
  return { ...session, messageId };
}

/** @param {DocumentCardSourceMessage} source */
export function sourceKeys({ client, sessionId, messageId }) {
  return [JSON.stringify(client), JSON.stringify(sessionId), JSON.stringify(messageId)];
}

/** @param {Row} row */
export function readCardSource({ client_key, session_key, message_key }) {
  return { client: decodeJson(client_key), sessionId: decodeJson(session_key), messageId: decodeJson(message_key) };
}

/** @param {Connection} db @param {Scope} scope @param {string} id */
export function readCardRow(db, scope, id) {
  return db.prepare(`SELECT ${cardColumns}
    FROM cairn_document_cards WHERE ${exactScope} AND id = ?`).get(...scopeKey(scope), id);
}

/** @param {Connection} db @param {Scope} scope @param {string} id @returns {MemoryLinks} */
export function readCardLinks(db, scope, id) {
  return db.prepare(`SELECT memory_id, revision FROM cairn_document_card_memories
    WHERE ${cardWhere} ORDER BY ordinal`).all(...scopeKey(scope), id)
    .map(({ memory_id, revision }) => ({ id: String(memory_id), revision: Number(revision) }));
}

/** @param {MemoryLinks} input @param {MemoryLinks} [existing] @returns {MemoryLinks} */
export function unionCardLinks(input, existing = []) {
  if (!Array.isArray(input)) invalidInput();
  const revisions = new Map(existing.map(({ id, revision }) => [id, revision]));
  // Use array slots, including for caller arrays with custom iterators.
  for (let i = 0; i < input.length; i++) {
    const link = input[i];
    if (!link || typeof link !== "object") invalidInput();
    const { id, revision } = link;
    validateId(id);
    if (!Number.isSafeInteger(revision) || revision < 0) invalidInput();
    if (revision > (revisions.get(id) ?? -1)) revisions.set(id, revision);
  }
  return [...revisions].map(([id, revision]) => ({ id, revision }));
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {MemoryLinks} links */
export function writeCardLinks(db, scope, id, links) {
  const keys = [...scopeKey(scope), id];
  db.prepare(`DELETE FROM cairn_document_card_memories WHERE ${cardWhere}`).run(...keys);
  const insert = db.prepare("INSERT INTO cairn_document_card_memories VALUES (?, ?, ?, ?, ?, ?)");
  for (const [ordinal, link] of links.entries()) insert.run(...keys, link.id, ordinal, link.revision);
}

/** @param {Connection} db @param {Scope} scope @param {Row} row @returns {CardWrite} */
export function decodeCard(db, scope, row) {
  const id = String(row.id);
  const sources = db.prepare(`SELECT * FROM cairn_document_card_sources WHERE ${cardWhere} ORDER BY ordinal`)
    .all(...scopeKey(scope), id);
  const primary = sources[0]?.ordinal === 0 ? sources.shift() : undefined;
  return /** @type {CardWrite} */ ({
    id, scope: { ...scope },
    ...(row.origin !== null && { origin: row.origin }),
    title: String(row.title), body: String(row.body), contentHash: String(row.content_hash),
    date: row.source_at_ms === null ? null : Number(row.source_at_ms),
    sourceMessage: primary ? readCardSource(primary) : null,
    sentences: sources.map(source => ({
      start: Number(source.start_utf16), end: Number(source.end_utf16), source: readCardSource(source),
    })),
    sourceMemories: readCardLinks(db, scope, id),
    stale: decodeJson(row.stale),
  });
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {boolean} [includeHidden] */
export function readCardAmendments(db, scope, id, includeHidden = false) {
  return db.prepare(`SELECT * FROM cairn_document_card_amendments WHERE ${cardWhere}
    AND state ${includeHidden ? "!= 'purged'" : "= 'active'"} ORDER BY date, ordinal`).all(...scopeKey(scope), id);
}

/** @param {Row} row @returns {DocumentCardAmendment} */
export function decodeCardAmendment(row) {
  return { amendmentId: String(row.amendment_id), date: String(row.date), sourceMessage: readCardSource(row),
    sentence: String(row.sentence), quote: String(row.quote) };
}

/** @param {Connection} db @param {Scope} scope */
export function readCardGeneration(db, scope) {
  return Number(db.prepare(`SELECT generation FROM cairn_document_card_generations WHERE ${exactScope}`)
    .get(...scopeKey(scope))?.generation ?? 0);
}

/** @param {Connection} db @param {Scope} scope */
export function advanceCardGeneration(db, scope) {
  db.prepare(`INSERT INTO cairn_document_card_generations VALUES (?, ?, 1)
    ON CONFLICT (owner_id, namespace_key) DO UPDATE SET generation = generation + 1`).run(...scopeKey(scope));
}

export { DOCUMENT_CARD_SEARCH_TEXT_VERSION };

const littleEndian = new Uint8Array(new Float32Array([1]).buffer)[3] === 63;

/** @param {DocumentCardEmbedding} embedding */
export function encodeCardVector(embedding) {
  if (!embedding || typeof embedding !== "object") invalidInput();
  const { model, vector } = embedding;
  if (typeof model !== "string" || !model || /[\u0000\uD800-\uDFFF]/u.test(model) ||
      (!Array.isArray(vector) && !(vector instanceof Float32Array) && !(vector instanceof Float64Array))) invalidInput();
  const dimensions = vector.length;
  if (!dimensions) invalidInput();
  const bytes = new Uint8Array(dimensions * 4);
  const coordinates = new DataView(bytes.buffer);
  for (let i = 0; i < dimensions; i++) {
    const value = vector[i];
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) invalidInput();
    coordinates.setFloat32(i * 4, value, true);
  }
  return { model, dimensions, bytes };
}

/** @param {Connection} db @param {Scope} scope @param {string} id */
export function deleteCardVectors(db, scope, id) {
  db.prepare(`DELETE FROM cairn_document_card_vectors WHERE ${cardWhere}`).run(...scopeKey(scope), id);
}

/** @param {string} owner */
const vectorCheckKey = owner => sha256(JSON.stringify(["card-vector-check-v1", owner]));
const MAX_CHECK_QUEUE = 256;

/** The rules that a check depends on. Denials are never removed, and some are written without a new epoch.
 * @param {Connection} db @param {string} owner */
export function vectorCheckFence(db, owner) {
  const denials = db.prepare("SELECT count(*) AS count FROM cairn_legacy_denials WHERE owner_id = ?").get(owner)?.count;
  return JSON.stringify([String(readSuppressionEpoch(db, owner) ?? 0n), Number(denials)]);
}

/** How far the check of the stored card vectors came under the current rules. `queue` lists what a later change can have
 * hidden. `after` is the last card of the current round through all of them. With `again`, another round follows.
 * @typedef {{ done: boolean, queue: CheckItem[], after?: string[], again?: boolean }} VectorCheck */

/** @param {Connection} db @param {string} owner @returns {VectorCheck | undefined} */
export function readCardVectorCheck(db, owner) {
  const row = db.prepare("SELECT last_key, published FROM cairn_context_raw_checkpoints WHERE projection = ? AND fence = ?")
    .get(vectorCheckKey(owner), vectorCheckFence(db, owner));
  return row && { ...decodeJson(row.last_key), done: row.published === 1 };
}

/** @param {Connection} db @param {string} owner @param {VectorCheck} check */
export function recordCardVectorCheck(db, owner, { done, ...place }) {
  db.prepare(`INSERT INTO cairn_context_raw_checkpoints VALUES (?, ?, ?, 0, ?) ON CONFLICT (projection) DO UPDATE SET
    fence = excluded.fence, last_key = excluded.last_key, published = excluded.published`)
    .run(vectorCheckKey(owner), vectorCheckFence(db, owner), JSON.stringify(place), done ? 1 : 0);
}

/** New denials concern only what cites the denied messages. The check of the other cards stays as it was.
 * @param {Connection} db @param {string} owner @param {string} before The fence before the denials. */
export function keepCardVectorCheck(db, owner, before) {
  db.prepare("UPDATE cairn_context_raw_checkpoints SET fence = ? WHERE projection = ? AND fence = ?")
    .run(vectorCheckFence(db, owner), vectorCheckKey(owner), before);
}

/** A change that can hide any card without a new rule: the next saved messages check every vector again.
 * An unfinished round first goes on to its end, so that frequent changes cannot keep it from the last cards.
 * @param {Connection} db @param {string} owner */
export function requireCardVectorCheck(db, owner) {
  const check = readCardVectorCheck(db, owner);
  if (check) recordCardVectorCheck(db, owner, { ...check, done: false, queue: [], again: check.after !== undefined });
}

/** @template {CheckItem} T @param {readonly T[]} items @returns {T[]} */
export const eachOnce = items => [...new Map(items.map(item => [JSON.stringify(item), item])).values()];

/** A change that can hide these cards and memories, and that is complete only at the end of this write: the next saved
 * message checks them.
 * @param {Connection} db @param {string} owner @param {() => readonly CheckItem[]} list */
export function recheckCardVectors(db, owner, list) {
  const check = readCardVectorCheck(db, owner);
  // Without a check, and before a round starts, every card is still to be checked.
  if (!check || (!check.done && (check.again || !check.after))) return;
  const queue = eachOnce([...check.queue, ...list()]);
  if (queue.length > MAX_CHECK_QUEUE) requireCardVectorCheck(db, owner);
  else if (queue.length > check.queue.length) recordCardVectorCheck(db, owner, { ...check, queue });
}

/** The cards and memories that cite one of these messages, in any namespace and conversation.
 * Imported and moved messages can lack an anchor. A receipt whose address cannot be read counts as well.
 * @param {Connection} db @param {string} owner @param {readonly string[]} ids @returns {CheckItem[]} */
export function citations(db, owner, ids) {
  if (!ids.length) return [];
  const cards = db.prepare(`SELECT DISTINCT namespace_key, card_id FROM cairn_document_card_sources
    WHERE owner_id = ? AND message_key IN (SELECT value FROM json_each(?))`);
  const memories = db.prepare(`SELECT DISTINCT namespace_key, memory_id FROM cairn_receipts
    WHERE owner_id = ? AND CASE WHEN json_valid(source_key) THEN source_key ->> 2 IN (SELECT value FROM json_each(?)) ELSE 1 END`);
  return /** @type {CheckItem[]} */ ([...cards.all(owner, JSON.stringify(ids.map(id => JSON.stringify(id)))),
    ...memories.all(owner, JSON.stringify(ids))]);
}

/** A new receipt can hide its memory, and the cards that cite the same message.
 * @param {Connection} db @param {string} owner @param {readonly { messageId: string }[] | null | undefined} receipts */
export function recheckReceipts(db, owner, receipts) {
  if (receipts?.length) recheckCardVectors(db, owner, () => citations(db, owner, receipts.map(({ messageId }) => messageId)));
}

/** The cards that a hidden memory withholds: those linked to it, and those that cite one of its messages.
 * @param {Connection} db @param {string} owner @param {MemoryKey} memory @returns {CardKey[]} */
export function cardsOfMemory(db, owner, { namespace_key, memory_id }) {
  const linked = db.prepare(`SELECT namespace_key, card_id FROM cairn_document_card_memories WHERE ${exactScope} AND memory_id = ?`);
  const receipts = db.prepare(`SELECT source_key -> 0 AS client, source_key -> 1 AS session, source_key -> 2 AS message
    FROM cairn_receipts WHERE ${exactScope} AND memory_id = ? AND json_valid(source_key)`);
  const citing = db.prepare(`SELECT namespace_key, card_id FROM cairn_document_card_sources WHERE ${rawSessionWhere} AND message_key = ?`);
  return /** @type {CardKey[]} */ ([...linked.all(owner, namespace_key, memory_id),
    ...receipts.all(owner, namespace_key, memory_id).flatMap(({ client, session, message }) =>
      citing.all(owner, namespace_key, client, session, message))]);
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {string} hash
 * @param {ReturnType<typeof encodeCardVector>} embedding */
export function putCardVector(db, scope, id, hash, { model, dimensions, bytes }) {
  return db.prepare(`INSERT INTO cairn_document_card_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner_id, namespace_key, card_id, model) DO UPDATE SET
    text_version = excluded.text_version, content_hash = excluded.content_hash,
    dimensions = excluded.dimensions, vector = excluded.vector
    WHERE text_version != excluded.text_version OR content_hash != excluded.content_hash OR
      dimensions != excluded.dimensions OR vector != excluded.vector`)
    .run(...scopeKey(scope), id, model, DOCUMENT_CARD_SEARCH_TEXT_VERSION, hash, dimensions, bytes).changes;
}

/** @param {import("node:sqlite").SQLOutputValue | undefined} bytes @param {number} dimensions */
export function decodeCardVector(bytes, dimensions) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== dimensions * 4) return;
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
  if (littleEndian) return new Float32Array(aligned.buffer, aligned.byteOffset, dimensions);
  const coordinates = new DataView(aligned.buffer, aligned.byteOffset, aligned.byteLength);
  return Float32Array.from({ length: dimensions }, (_, i) => coordinates.getFloat32(i * 4, true));
}
