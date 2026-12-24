import { visibilityStatement } from "./port-scope.mjs";
import { decodeJson } from "./memory-rows.mjs";
import { memoRead } from "./read-memo.mjs";
import { invalidInput, scopeKey } from "./storage-values.mjs";

/** @import { CaptureKey, CaptureMessage, RawSegment, Scope } from "@cairn-ink/core/ports" */
/** @import { Connection } from "./storage-values.mjs" */
/** @typedef {Pick<CaptureKey, "client" | "sessionId">} Session */
/** @typedef {Session & { message: CaptureMessage }} RawRow */

export const rawScopeWhere = "owner_id = ? AND namespace_key = ?";
export const rawSessionWhere = rawScopeWhere + " AND client_key = ? AND session_key = ?";

/** @param {Session} session @returns {Session} */
export function copySession(session) {
  if (!session || typeof session !== "object") invalidInput();
  const { client, sessionId } = session;
  if (typeof client !== "string" || !client || typeof sessionId !== "string" || !sessionId) invalidInput();
  return { client, sessionId };
}

/** @param {Scope} scope @param {Session} session */
export function rawSessionKey(scope, { client, sessionId }) {
  return [...scopeKey(scope), JSON.stringify(client), JSON.stringify(sessionId)];
}

/** @param {Scope} scope @param {RawRow} row @param {number} score @returns {RawSegment} */
export function rawSegment(scope, { client, sessionId, message }, score) {
  const { owner, namespace } = scope;
  const { id: messageId, role, content, occurredAtMs } = message;
  const ref = { type: /** @type {const} */ ("raw"), namespace,
    id: JSON.stringify([owner, namespace, client, sessionId, messageId]) };
  return { ref, client, sessionId, messageId, role, content, occurredAtMs, score };
}

/** @param {Record<string, import("node:sqlite").SQLOutputValue>} row @returns {RawRow} */
export function decodeRawRow(row) {
  return {
    client: decodeJson(row.client_key), sessionId: decodeJson(row.session_key),
    message: {
      id: decodeJson(row.message_key), role: /** @type {CaptureMessage["role"]} */ (row.role),
      content: decodeJson(row.content), occurredAtMs: row.occurred_at_ms === null ? null : Number(row.occurred_at_ms),
    },
  };
}

/** @param {Connection} db @param {Scope} scope @param {Session} session @param {string} id */
export function readRawRow(db, scope, session, id) {
  const keys = [...rawSessionKey(scope, session), JSON.stringify(id)];
  return memoRead(db, readRawRow, keys, () => {
    const row = visibilityStatement(db, "raw").get(...keys);
    return row && decodeRawRow(row);
  });
}

/** @param {Connection} db @param {Scope} scope */
export function rawRows(db, scope) {
  return db.prepare(`SELECT * FROM cairn_raw_messages WHERE ${rawScopeWhere}`).iterate(...scopeKey(scope));
}

/** @typedef {[number | null, string, string, string]} RawPosition */

/** The scope's Raw rows, newest first. Rows without a time come last, and rows with the same time keep primary-key
 * order. No index covers the time, so SQLite sorts before the first row comes back; it sorts only the keys and then
 * reads each row by its primary key, so the sort does not hold or spill the scope's text.
 * @param {Connection} db @param {Scope} scope @param {RawPosition} [after] */
export function* rawRowsNewestFirst(db, scope, after) {
  const key = scopeKey(scope);
  const byKey = db.prepare(`SELECT * FROM cairn_raw_messages
    WHERE ${rawScopeWhere} AND client_key = ? AND session_key = ? AND message_key = ?`);
  // IS treats two NULL times as a tie. Only a timed cursor can advance into the NULL group.
  const seek = after ? `AND (occurred_at_ms < ? OR (? IS NOT NULL AND occurred_at_ms IS NULL)
    OR (occurred_at_ms IS ? AND (client_key, session_key, message_key) > (?, ?, ?)))` : "";
  const params = after ? [...key, after[0], after[0], ...after] : key;
  const newest = db.prepare(`SELECT client_key, session_key, message_key FROM cairn_raw_messages WHERE ${rawScopeWhere} ${seek}
    ORDER BY occurred_at_ms DESC, client_key, session_key, message_key`);
  for (const { client_key, session_key, message_key } of newest.iterate(...params)) {
    const row = byKey.get(...key, client_key, session_key, message_key);
    if (row) yield row;
  }
}

/** Whether any of the scopes of one owner holds a saved message. Reads no text.
 * @param {Connection} db @param {readonly Scope[]} scopes */
export function hasRawRows(db, scopes) {
  const keys = scopes.map(scopeKey);
  return db.prepare(`SELECT 1 FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key IN (${keys.map(() => "?").join()}) LIMIT 1`)
    .get(keys[0][0], ...keys.map(([, namespace]) => namespace)) !== undefined;
}

/** @param {Connection} db @param {Scope} scope @param {Session} session */
export function rawWriter(db, scope, session) {
  const stmt = db.prepare(`INSERT INTO cairn_raw_messages
    (owner_id, namespace_key, client_key, session_key, message_key, role, content, occurred_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const keys = rawSessionKey(scope, session);
  return (/** @type {CaptureMessage} */ { id, role, content, occurredAtMs }) =>
    stmt.run(...keys, JSON.stringify(id), role, JSON.stringify(content), occurredAtMs).changes !== 0;
}
