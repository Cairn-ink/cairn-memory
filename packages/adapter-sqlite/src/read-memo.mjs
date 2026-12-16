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

/** @param {Connection} db */
export function readMemoConnection(db) {
  return activeMemos.has(db) ? db : undefined;
}

/** @param {Connection} db @param {object} lookup */
function tableFor(db, lookup) {
  const memo = activeMemos.get(db);
  if (!memo) return;
  let table = memo.get(lookup);
  if (!table) memo.set(lookup, table = new Map());
  return table;
}

/** The input is already serialized. Keep exactly one digest per key and
 * input for this read, without serializing the full message a second time.
 * @param {Connection} db @param {string} storeKey @param {string} input @param {() => string} compute
 */
export function memoReadProofTag(db, storeKey, input, compute) {
  const table = tableFor(db, memoReadProofTag);
  if (!table) return compute();
  const key = storeKey + ":" + input;
  const hit = /** @type {string | undefined} */ (table.get(key));
  if (hit !== undefined) return hit;
  const tag = compute();
  table.set(key, tag);
  return tag;
}

/** Keep the complete content as a string key so only misses serialize it.
 * @param {Connection} db @param {string} storeKey @param {string} messageTag
 * @param {string} content @param {() => string} compute
 */
export function memoReadContentTag(db, storeKey, messageTag, content, compute) {
  const table = tableFor(db, memoReadContentTag);
  if (!table) return compute();
  const key = storeKey + ":" + messageTag;
  let tags = /** @type {Map<string, string> | undefined} */ (table.get(key));
  if (!tags) table.set(key, tags = new Map());
  const hit = tags.get(content);
  if (hit !== undefined) return hit;
  const tag = compute();
  tags.set(content, tag);
  return tag;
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
