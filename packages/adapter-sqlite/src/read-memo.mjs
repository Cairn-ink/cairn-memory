import { createHmac } from "node:crypto";

/** @import { Connection } from "./storage-values.mjs" */
/** @typedef {Map<object, Map<string, unknown>>} ReadMemo */

/** @type {WeakMap<Connection, ReadMemo>} */
const activeMemos = new WeakMap();
const lookupLimit = 4096;
const rowsPerLookupLimit = 32;

/** @param {Connection} db @param {ReadMemo} memo */
export function attachReadMemo(db, memo) {
  activeMemos.set(db, memo);
  return () => activeMemos.delete(db);
}

/** @param {Connection} db @param {object} lookup */
function tableFor(db, lookup) {
  const memo = activeMemos.get(db);
  if (!memo) return;
  let table = memo.get(lookup);
  if (!table) memo.set(lookup, table = new Map());
  return table;
}

/** @template T @param {T} value @returns {T} */
function freezeReadValue(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeReadValue(child);
    Object.freeze(value);
  }
  return value;
}

/** Memoize materialized SQLite data or a pure predicate over that data.
 * @template T @param {Connection} db @param {object} lookup @param {readonly string[]} keys
 * @param {() => T} read
 */
export function memoRead(db, lookup, keys, read) {
  const table = tableFor(db, lookup);
  if (!table) return read();
  const key = JSON.stringify(keys);
  if (table.has(key)) return /** @type {T} */ (table.get(key));
  const value = read();
  if (table.size >= lookupLimit) return value;
  table.set(key, freezeReadValue(value));
  return value;
}

/** Keep short, fully consumed scans. A consumer may stop on the first denial.
 * @template T @param {Connection} db @param {object} lookup @param {readonly string[]} keys
 * @param {() => Iterable<T>} read
 */
export function* memoReadRows(db, lookup, keys, read) {
  const table = tableFor(db, lookup);
  if (!table) {
    yield* read();
    return;
  }
  const key = JSON.stringify(keys);
  const cached = /** @type {T[] | undefined} */ (table.get(key));
  if (cached) {
    yield* cached;
    return;
  }
  if (table.size >= lookupLimit) {
    yield* read();
    return;
  }
  /** @type {T[] | undefined} */
  let rows = [];
  for (const row of read()) {
    if (rows?.length === rowsPerLookupLimit) rows = undefined;
    if (rows) rows.push(freezeReadValue(row));
    yield row;
  }
  if (rows && table.size < lookupLimit) table.set(key, Object.freeze(rows));
}

// One synchronous card visibility port body may reuse HMAC results. Only that
// body's own adapter code may see them: run every callback it receives through
// outsideCardMemo. The previous frame is restored even on re-entry or failure,
// before any await. Never attach a read memo to a writer.
/** @type {Map<string, Map<string, string>> | undefined} */
let cardHashes;

/** @template T @param {boolean} enabled @param {() => T} read */
export function withCardMemo(enabled, read) {
  const previous = cardHashes;
  cardHashes = enabled ? new Map() : undefined;
  try { return read(); }
  finally { cardHashes = previous; }
}

/** Run code that does not belong to the check, such as a caller's callback, without its memo.
 * @template T @param {() => T} call */
export function outsideCardMemo(call) {
  return withCardMemo(false, call);
}

/** @param {Buffer} secret @param {string} input */
export function cardHmac(secret, input) {
  const digest = () => createHmac("sha256", secret).update(input).digest("hex");
  if (!cardHashes) return digest();
  const key = secret.toString("hex");
  let entries = cardHashes.get(key);
  if (!entries) cardHashes.set(key, entries = new Map());
  let result = entries.get(input);
  if (result === undefined) entries.set(input, result = digest());
  return result;
}
