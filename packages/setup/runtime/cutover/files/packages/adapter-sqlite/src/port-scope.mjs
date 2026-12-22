// This guard catches accidental outer transaction control in first-party port code.
// Deliberate evasion is out of scope.

import { CoreError } from "../../core/src/index.mjs";

/** @import { DatabaseSync, StatementSync, SQLOutputValue } from "node:sqlite" */
/** @typedef {{ enabled: boolean, statements: Map<string, StatementSync> }} ReaderStatementCache */
/** @typedef {NodeJS.Iterator<Record<string, SQLOutputValue>>} RowIterator */
/** @typedef {StatementSync & {
 *   setReturnArrays(enabled: boolean): void,
 *   close?(): void,
 *   [Symbol.dispose]?(): void,
 * }} PortStatement */

// Private fixed operations per write transaction. The live connection
// receives no reusable statement object, SQL text, or previous bindings.
const insertRowSQL = `INSERT INTO cairn_memories
    (owner_id, namespace_key, id, revision, created_at_ms, updated_at_us, text_hash, legacy_hash, body)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?) RETURNING id`;
/** @typedef {{ memoryInsert?: StatementSync, receipts?: Map<string, StatementSync> }} WriterStatements */
/** @typedef {import("node:sqlite").SQLInputValue} Param */
/** @type {WeakMap<object, (...values: Param[]) => Record<string, SQLOutputValue> | undefined>} */
const scopedInsertions = new WeakMap();

/** @param {Pick<DatabaseSync, "prepare">} db @param {...Param} values */
export function insertMemoryRow(db, ...values) {
  const insert = scopedInsertions.get(db);
  return insert ? insert(...values) : db.prepare(insertRowSQL).get(...values);
}

// Fixed SQL only. No statement, unbound SQL string or old parameter set
// escapes the corresponding storage port operation.
export const MEMORY_COLUMNS =
  "id, revision, historical, created_at_ms, CAST(updated_at_us AS TEXT) AS sort_key, text_hash, legacy_hash, body";

export const LIVE_SCOPE = "owner_id = ? AND namespace_key = ? AND deleted = 0";

/** @param {string} snapshot */
function factsSQL(snapshot) {
  return `WITH scoped AS (
      SELECT fact_id, incarnation, epoch, created_at_ms, action_id, body
      FROM cairn_suppression_facts WHERE owner_id = ? AND namespace_key = ?
      ORDER BY length(epoch), epoch)
    SELECT fact_id, incarnation, epoch, created_at_ms, action_id, body, snapshot_version,
      EXISTS (SELECT 1 FROM cairn_suppression_facts WHERE owner_id = ?
        AND json_extract(body, '$.kind') = 'text'
        AND json_type(body, '$.text.maskedSpans') = 'integer'
        AND json_extract(body, '$.text.maskedSpans') > 0) AS owner_marked
    FROM (${snapshot}) LEFT JOIN scoped ON true
    ORDER BY length(epoch), epoch`;
}

const receiptSQL = {
  fence: `SELECT 1 FROM cairn_raw_fences WHERE owner_id = ? AND namespace_key = ? AND session_hash = ?`,
  anchors: `SELECT DISTINCT namespace_key, session_hash FROM cairn_raw_anchors
      WHERE owner_id = ? AND client_key = ? AND message_tag = ?
        AND (? = '' OR proof = '' OR proof = ?) AND (namespace_key <> ? OR session_hash <> ?)`,
  roots: `SELECT * FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key = ?
      AND client_key = ? AND message_key = ?`,

  raw: `SELECT * FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key = ? AND client_key = ? AND session_key = ? AND message_key = ?`,
  memory: `SELECT ${MEMORY_COLUMNS} FROM cairn_memories WHERE ${LIVE_SCOPE} AND id = ?`,
  turns: `SELECT messages, result
    FROM cairn_capture_claims JOIN cairn_capture_outbox USING (owner_id, client_key, event_key)
    WHERE owner_id = ? AND namespace_key = ? AND client_key = ? AND session_key = ? AND status = 'done'
    LIMIT CAST(? AS INTEGER)`,
  facts: factsSQL("SELECT NULL AS snapshot_version"),
  writerFacts: factsSQL("SELECT data_version AS snapshot_version FROM pragma_data_version"),
  denials: `SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ?
    UNION ALL SELECT 'alias-fence-v1:' || session_hash FROM cairn_raw_fences WHERE owner_id = ? AND namespace_key = ?`,
  select: `SELECT COALESCE(MAX(ordinal), 0) AS last FROM cairn_receipts
    WHERE owner_id = ? AND namespace_key = ? AND memory_id = ?`,
  insert: `INSERT INTO cairn_receipts (owner_id, namespace_key, memory_id, ordinal, source_key, body)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (owner_id, namespace_key, memory_id, source_key) DO NOTHING`,
  insertInspect: `INSERT INTO cairn_inspect_receipts
    (owner_id, namespace_key, memory_id, ordinal, id, excerpt, created_at_us) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  findReceipt: `SELECT i.id, i.excerpt
    FROM cairn_receipts r JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
    WHERE r.owner_id = ? AND r.namespace_key = ? AND r.memory_id = ? AND r.source_key = ?`,
};
/** @typedef {keyof typeof receiptSQL} ReceiptOperation */
/** @typedef {<T>(key: ReceiptOperation, run: (statement: StatementSync, iterate: (args: Param[]) => Iterable<Record<string, SQLOutputValue>>) => T) => T} ReceiptRun */
/** @type {WeakMap<object, ReceiptRun>} */
const scopedReceipts = new WeakMap();

// The same transaction can change either policy. Rebind both scope keys
// and step SQLite every time. Only the prepared statement can survive.
/** @param {Pick<DatabaseSync, "prepare">} db @param {"facts" | "writerFacts" | "denials"} key
 * @param {...Param} args */
export function receiptPolicyRows(db, key, ...args) {
  const call = scopedReceipts.get(db);
  return call ? call(key, statement => statement.all(...args)) : db.prepare(receiptSQL[key]).all(...args);
}

/** @param {Pick<DatabaseSync, "prepare">} db */
export function receiptWriter(db) {
  /** @type {ReceiptRun} */
  const call = scopedReceipts.get(db) ?? ((key, run) => {
    const statement = db.prepare(receiptSQL[key]);
    return run(statement, args => statement.iterate(...args));
  });
  return {
    select: (/** @type {Param[]} */ ...args) => call("select", statement => statement.get(...args)),
    insert: (/** @type {Param[]} */ ...args) => call("insert", statement => statement.run(...args)),
    insertInspect: (/** @type {Param[]} */ ...args) => call("insertInspect", statement => statement.run(...args)),
    findReceipt: (/** @type {Param[]} */ ...args) => call("findReceipt", statement => statement.get(...args)),
  };
}

// Readers retain their existing local statement lifetime. Writers expose only
// bound operations, including scoped iterators for the two short-circuit scans.
/** @param {Pick<DatabaseSync, "prepare">} db @param {"memory" | "fence" | "raw" | "roots" | "anchors" | "turns"} key */
export function visibilityStatement(db, key) {
  const call = scopedReceipts.get(db);
  if (!call) return db.prepare(receiptSQL[key]);
  return {
    get: (/** @type {Param[]} */ ...args) => call(key, statement => statement.get(...args)),
    all: (/** @type {Param[]} */ ...args) => call(key, statement => statement.all(...args)),
    iterate: (/** @type {Param[]} */ ...args) => call(key, (_, iterate) => iterate(args)),
  };
}

const sqlTrivia = String.raw`(?:[\t\n\v\f\r \uFEFF]|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$))`;
const leadingTrivia = new RegExp(`^(?:;|${sqlTrivia})*`);
const outerTransactionControl = /^(?:BEGIN|COMMIT|END|ROLLBACK)\b/i;
// SQLite identifiers can continue with $ or any non-ASCII character.
const rollbackToSavepoint = new RegExp(String.raw`^ROLLBACK${sqlTrivia}+(?:TRANSACTION${sqlTrivia}+)?TO(?![A-Za-z0-9_$\u0080-\uFFFF])`, "i");
const readerStatement = /^(?:SELECT|WITH)(?![A-Za-z0-9_$\u0080-\uFFFF])/i;
const readerStatementLimit = 128;

/** @type {WeakMap<object, Map<PropertyKey, PropertyDescriptor>>} */
const prototypeMembers = new WeakMap();
/** @type {WeakSet<StatementSync>} */
const busyStatements = new WeakSet();

/** @param {object | null} prototype */
function inheritedStatementMembers(prototype) {
  if (!prototype) return new Map();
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
  return statement;
}

/**
 * @param {DatabaseSync} db
 * @param {<T>(operation: () => T) => T} execute
 * @param {ReaderStatementCache} [readerCache]
 * @param {WriterStatements} [writerStatements]
 */
export function sqlitePortScope(db, execute, readerCache, writerStatements) {
  let active = true;
  /** @type {Map<RowIterator, { statement: StatementSync, release: () => void }>} */
  const iterators = new Map();
  const cachedStatements = readerCache?.statements;
  const busy = cachedStatements && busyStatements;

  /** @template T @param {() => T} operation */
  function use(operation) {
    if (!active) throw new CoreError("internal_error");
    return execute(operation);
  }

  function retireReaderCache() {
    if (!readerCache) return;
    readerCache.enabled = false;
    readerCache.statements.clear();
  }

  /** @param {string} sql @param {boolean} [batch] */
  function prepare(sql, batch = false) {
    return use(() => {
      const statement = guardPrepare(sql);
      if (!readerCache?.enabled) return db.prepare(sql);
      if (!readerStatement.test(statement)) {
        // The adapter reads this stamp without changing connection state.
        // Other controls can take effect during prepare, even under EXPLAIN.
        if (sql !== "PRAGMA data_version") retireReaderCache();
        return db.prepare(sql);
      }
      // The caller uses each batch member's native boundary to advance the batch.
      if (batch) return db.prepare(sql);
      const statements = readerCache.statements;
      const cached = statements.get(sql);
      if (cached && busy?.has(cached)) return db.prepare(sql);
      if (cached) {
        // Refresh the entry's position for least-recently-used eviction.
        statements.delete(sql);
        statements.set(sql, cached);
        return cached;
      }
      const prepared = db.prepare(sql);
      // A second statement requires a separator. When present, the native
      // boundary distinguishes trailing SQL from semicolons in literals and comments.
      if (statement.includes(";") && withoutTrivia(sql.slice(prepared.sourceSQL.length))) {
        retireReaderCache();
        return prepared;
      }
      if (statements.size >= readerStatementLimit) {
        const oldest = statements.keys().next();
        if (!oldest.done) statements.delete(oldest.value);
      }
      // An evicted statement may still belong to a wrapper in this scope.
      statements.set(sql, prepared);
      return prepared;
    });
  }

  /**
   * @param {RowIterator} iterator
   * @param {StatementSync} statement
   * @param {Set<RowIterator> | undefined} owned
   * @param {WeakSet<StatementSync>} [leases]
   * @param {() => void} assertNotFinalized
   */
  function scopedIterator(iterator, statement, owned, assertNotFinalized, leases = busy) {
    let done = false;
    /** @type {unknown} */
    let finalValue = null;
    const release = () => {
      leases?.delete(statement);
      owned?.delete(iterator);
      iterators.delete(iterator);
    };
    iterators.set(iterator, { statement, release });
    leases?.add(statement);
    owned?.add(iterator);
    return Object.freeze({
      next() {
        return use(() => {
          assertNotFinalized();
          if (done) return { done: true, value: finalValue };
          const result = iterator.next();
          if (result.done) {
            done = leases !== undefined;
            finalValue = result.value;
            release();
          }
          return result;
        });
      },
      return() {
        return use(() => {
          assertNotFinalized();
          if (done) return { done: true, value: finalValue };
          const result = iterator.return?.() ?? { done: true, value: undefined };
          done = leases !== undefined;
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
    const original = statement;
    let shared = cachedStatements?.get(sql) === statement;
    let finalized = false;
    /** @type {Set<RowIterator> | undefined} */
    let owned;
    /** @type {Map<PropertyKey, unknown[]> | undefined} */
    let settings;
    /** @type {Parameters<StatementSync["iterate"]> | string | undefined} */
    let bindings;
    function preparePrivate() {
      guardPrepare(sql);
      return db.prepare(sql);
    }
    function assertNotFinalized() {
      // The iterator may have borrowed a native statement that is still cached.
      if (finalized) throw Object.assign(new Error("statement has been finalized"), { code: "ERR_INVALID_STATE" });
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
    /** @param {PropertyKey} key @param {PropertyDescriptor} descriptor @param {boolean} own */
    function defineMember(key, descriptor, own) {
      if (key === "constructor" || Object.hasOwn(scoped, key)) return;
      if (descriptor.get) {
        Object.defineProperty(scoped, key, {
          enumerable: descriptor.enumerable,
          get: () => use(() => Reflect.get(statement, key)),
        });
        return;
      }
      const method = descriptor.value;
      if (typeof method !== "function") return;
      const closing = key === "close" || key === Symbol.dispose;
      const setting = typeof key === "string" && key.startsWith("set");
      const iterating = key === "iterate";
      const binds = iterating || key === "get" || key === "all" || key === "run";
      Object.defineProperty(scoped, key, {
        enumerable: descriptor.enumerable,
        value: (/** @type {unknown[]} */ ...args) => use(() => {
          // Native settings and finalization must stay local to the wrapper.
          if (shared && (setting || closing || !readerCache?.enabled)) {
            statement = preparePrivate();
            shared = false;
          }
          let target = statement;
          if (!closing && !setting && busy?.has(target)) {
            // Two wrappers can be acquired before either starts an iterator.
            target = preparePrivate();
            if (settings) {
              for (const [settingKey, values] of settings) {
                Reflect.apply(Reflect.get(target, settingKey), target, values);
              }
            }
          }
          const invoke = own && target !== original ? Reflect.get(target, key) : method;
          const result = Reflect.apply(invoke, target, args);
          if (binds && cachedStatements) {
            if (shared || target !== statement) {
              // Named parameters and buffers can be changed after the call.
              bindings = args.some(value => value !== null && typeof value === "object") ? target.expandedSQL
                : /** @type {Parameters<StatementSync["iterate"]>} */ (args);
            } else {
              bindings = undefined;
            }
          }
          if (iterating) {
            return scopedIterator(result, target, cachedStatements ? owned ??= new Set() : undefined, assertNotFinalized);
          }
          if (setting && cachedStatements) (settings ??= new Map()).set(key, args);
          if (closing) {
            finalized = true;
            bindings = undefined;
            // Release this wrapper's leases, including iterators using a shared statement.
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
    for (const key of Reflect.ownKeys(statement)) {
      const descriptor = Object.getOwnPropertyDescriptor(statement, key);
      if (descriptor) defineMember(key, descriptor, true);
    }
    for (const [key, descriptor] of inheritedStatementMembers(Object.getPrototypeOf(statement))) {
      defineMember(key, descriptor, false);
    }
    return /** @type {PortStatement} */ (Object.freeze(scoped));
  }

  const connection = Object.freeze({
    prepare: (/** @type {string} */ sql) => scopedStatement(sql, prepare(sql)),
    exec(/** @type {string} */ sql) {
      use(() => {});
      // SQLite parses statement boundaries, including semicolons in strings and triggers.
      while (withoutTrivia(sql)) {
        const source = prepare(sql, true).sourceSQL;
        use(() => db.exec(source));
        sql = sql.slice(source.length);
      }
    },
    get isTransaction() { return use(() => db.isTransaction); },
  });

  if (writerStatements) {
    scopedReceipts.set(connection, (key, run) => use(() => {
      const fixed = writerStatements.receipts ??= new Map();
      let statement = fixed.get(key);
      if (!statement) {
        guardPrepare(receiptSQL[key]);
        statement = db.prepare(receiptSQL[key]);
        fixed.set(key, statement);
      }
      const target = busyStatements.has(statement) ? db.prepare(receiptSQL[key]) : statement;
      return run(target, args => /** @type {Iterable<Record<string, SQLOutputValue>>} */ (
        scopedIterator(target.iterate(...args), target, undefined, () => {}, busyStatements)));
    }));
    scopedInsertions.set(connection, (...values) => use(() => {
      if (!writerStatements.memoryInsert) {
        guardPrepare(insertRowSQL);
        writerStatements.memoryInsert = db.prepare(insertRowSQL);
      }
      return writerStatements.memoryInsert.get(...values);
    }));
  }

  return {
    connection,
    revoke() {
      active = false;
      if (writerStatements) {
        scopedInsertions.delete(connection);
        scopedReceipts.delete(connection);
      }
      for (const [iterator, { release }] of iterators) {
        try { iterator.return?.(); }
        finally { release(); }
      }
    },
  };
}
