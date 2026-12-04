// This guard catches accidental outer transaction control in first-party port code.
// Deliberate evasion is out of scope.

import { CoreError } from "@cairn-ink/core";

/** @import { DatabaseSync, StatementSync, SQLOutputValue } from "node:sqlite" */
/** @typedef {NodeJS.Iterator<Record<string, SQLOutputValue>>} RowIterator */
/** @typedef {StatementSync & {
 *   setReturnArrays(enabled: boolean): void,
 *   close?(): void,
 *   [Symbol.dispose]?(): void,
 * }} PortStatement */

const sqlTrivia = String.raw`(?:[\t\n\v\f\r \uFEFF]|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$))`;
const leadingTrivia = new RegExp(`^(?:;|${sqlTrivia})*`);
const outerTransactionControl = /^(?:BEGIN|COMMIT|END|ROLLBACK)\b/i;
// SQLite identifiers can continue with $ or any non-ASCII character.
const rollbackToSavepoint = new RegExp(String.raw`^ROLLBACK${sqlTrivia}+(?:TRANSACTION${sqlTrivia}+)?TO(?![A-Za-z0-9_$\u0080-\uFFFF])`, "i");
const readerStatementLimit = 128;

/** @type {WeakMap<object, Map<PropertyKey, PropertyDescriptor>>} */
const prototypeMembers = new WeakMap();
/** @type {WeakSet<StatementSync>} */
const busyReaderStatements = new WeakSet();

/** @param {StatementSync} statement */
function statementMembers(statement) {
  const prototype = Object.getPrototypeOf(statement);
  let members = prototypeMembers.get(prototype);
  if (members) return members;
  members = new Map();
  // Node versions expose different methods, including symbol keys.
  for (let object = prototype; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
    for (const key of Reflect.ownKeys(object)) {
      if (key === "constructor" || members.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor && (typeof descriptor.value === "function" || descriptor.get)) members.set(key, descriptor);
    }
  }
  prototypeMembers.set(prototype, members);
  return members;
}

/** @param {string} sql */
function withoutTrivia(sql) {
  if (typeof sql !== "string" || sql.includes("\0")) throw new CoreError("internal_error");
  return sql.replace(leadingTrivia, "");
}

/** @param {string} sql */
function guardPrepare(sql) {
  const statement = withoutTrivia(sql);
  // The outer transaction starts with BEGIN. A RELEASE can only remove nested savepoints.
  if (outerTransactionControl.test(statement) && !rollbackToSavepoint.test(statement)) {
    throw new CoreError("internal_error");
  }
}

/**
 * @param {DatabaseSync} db
 * @param {<T>(operation: () => T) => T} execute
 * @param {Map<string, StatementSync>} [cachedStatements]
 */
export function sqlitePortScope(db, execute, cachedStatements) {
  let active = true;
  /** @type {Map<RowIterator, { statement: StatementSync, release: () => void }>} */
  const iterators = new Map();
  const busy = cachedStatements && busyReaderStatements;

  /** @template T @param {() => T} operation */
  function use(operation) {
    if (!active) throw new CoreError("internal_error");
    return execute(operation);
  }

  /** @param {string} sql */
  function prepare(sql) {
    return use(() => {
      guardPrepare(sql);
      const cached = cachedStatements?.get(sql);
      if (cached && busy?.has(cached)) return db.prepare(sql);
      if (cached) {
        // Refresh the entry's position for least-recently-used eviction.
        cachedStatements?.delete(sql);
        cachedStatements?.set(sql, cached);
        return cached;
      }
      const prepared = db.prepare(sql);
      if (cachedStatements) {
        if (cachedStatements.size >= readerStatementLimit) {
          const oldest = cachedStatements.keys().next();
          if (!oldest.done) cachedStatements.delete(oldest.value);
        }
        // An evicted statement may still belong to a wrapper in this scope.
        cachedStatements.set(sql, prepared);
      }
      return prepared;
    });
  }

  /** @param {RowIterator} iterator @param {StatementSync} statement @param {Set<RowIterator> | undefined} owned */
  function scopedIterator(iterator, statement, owned) {
    let done = false;
    /** @type {unknown} */
    let finalValue = null;
    const release = () => {
      if (busy) done = true;
      busy?.delete(statement);
      owned?.delete(iterator);
      iterators.delete(iterator);
    };
    iterators.set(iterator, { statement, release });
    busy?.add(statement);
    owned?.add(iterator);
    return Object.freeze({
      next() {
        return use(() => {
          if (done) return { done: true, value: finalValue };
          const result = iterator.next();
          if (result.done) {
            finalValue = result.value;
            release();
          }
          return result;
        });
      },
      return() {
        return use(() => {
          if (done) return { done: true, value: finalValue };
          const result = iterator.return?.() ?? { done: true, value: undefined };
          finalValue = result.value;
          release();
          return result;
        });
      },
      [Symbol.iterator]() { return this; },
    });
  }

  /** @param {string} sql @param {StatementSync} statement */
  function scopedStatement(sql, statement) {
    const scoped = {};
    let shared = cachedStatements?.get(sql) === statement;
    /** @type {Set<RowIterator> | undefined} */
    let owned;
    /** @type {Map<Function, unknown[]> | undefined} */
    let settings;
    /** @type {Parameters<StatementSync["iterate"]> | string | undefined} */
    let bindings;
    function preparePrivate() {
      guardPrepare(sql);
      return db.prepare(sql);
    }
    Object.defineProperties(scoped, {
      sourceSQL: { enumerable: true, get: () => use(() => statement.sourceSQL) },
      expandedSQL: { enumerable: true, get: () => use(() => {
        if (!shared && bindings === undefined) return statement.expandedSQL;
        // A shared statement can carry bindings from a different wrapper.
        if (typeof bindings === "string") return bindings;
        const copy = preparePrivate();
        try {
          if (bindings) copy.iterate(...bindings).return?.();
          return copy.expandedSQL;
        } finally {
          /** @type {PortStatement} */ (copy).close?.();
        }
      }) },
    });
    for (const [key, descriptor] of statementMembers(statement)) {
      if (descriptor.get) {
        Object.defineProperty(scoped, key, {
          enumerable: descriptor.enumerable,
          get: () => use(() => Reflect.get(statement, key)),
        });
        continue;
      }
      const method = descriptor.value;
      const closing = key === "close" || key === Symbol.dispose;
      const setting = typeof key === "string" && key.startsWith("set");
      const iterating = key === "iterate";
      const binds = iterating || key === "get" || key === "all" || key === "run";
      Object.defineProperty(scoped, key, {
        enumerable: descriptor.enumerable,
        value: (/** @type {unknown[]} */ ...args) => use(() => {
          // Native settings and finalization must stay local to the wrapper.
          if (shared && (setting || closing)) {
            statement = preparePrivate();
            shared = false;
          }
          let target = statement;
          if (!closing && !setting && busy?.has(target)) {
            // Two wrappers can be acquired before either starts an iterator.
            target = preparePrivate();
            if (settings) for (const [configure, values] of settings) Reflect.apply(configure, target, values);
          }
          const result = Reflect.apply(method, target, args);
          if (binds && cachedStatements) {
            if (shared || target !== statement) {
              // Named parameters and buffers can be changed after the call.
              bindings = args.some(value => value !== null && typeof value === "object") ? target.expandedSQL
                : /** @type {Parameters<StatementSync["iterate"]>} */ (args);
            } else {
              bindings = undefined;
            }
          }
          if (iterating) return scopedIterator(result, target, cachedStatements ? owned ??= new Set() : undefined);
          if (setting && cachedStatements) (settings ??= new Map()).set(method, args);
          if (closing) {
            bindings = undefined;
            // Finalization invalidates the native iterators immediately.
            for (const [iterator, { statement: source, release }] of iterators) {
              if (source === target) release();
              else if (owned?.has(iterator)) {
                iterator.return?.();
                release();
              }
            }
          }
          return result;
        }),
      });
    }
    return /** @type {PortStatement} */ (Object.freeze(scoped));
  }

  const connection = Object.freeze({
    prepare: (/** @type {string} */ sql) => scopedStatement(sql, prepare(sql)),
    exec(/** @type {string} */ sql) {
      use(() => {});
      // SQLite parses statement boundaries, including semicolons in strings and triggers.
      while (withoutTrivia(sql)) {
        const source = prepare(sql).sourceSQL;
        use(() => db.exec(source));
        sql = sql.slice(source.length);
      }
    },
    get isTransaction() { return use(() => db.isTransaction); },
  });

  return {
    connection,
    revoke() {
      active = false;
      for (const [iterator, { release }] of iterators) {
        try { iterator.return?.(); }
        finally { release(); }
      }
    },
  };
}
