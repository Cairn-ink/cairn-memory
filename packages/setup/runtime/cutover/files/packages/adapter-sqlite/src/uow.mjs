import { observeAliases, reservedSessionKey } from "./alias-removal.mjs";
// port is scoped to accidental misuse in first-party adapter code.
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { types } from "node:util";
import { CoreError } from "../../core/src/index.mjs";
import { isNativeSqliteError, toSqliteError } from "./errors.mjs";
import { assertMigrationComplete, assertServingFilename } from "./migrate/guard.mjs";
import { sqlitePortScope } from "./port-scope.mjs";
import { attachReadMemo } from "./read-memo.mjs";
import { sha256 } from "./storage-values.mjs";
import { vectorCacheEpoch } from "./retrieval-snapshot.mjs";

/** @import { OwnerId, Tx, UnitOfWork } from "@cairn-ink/core/ports" */
/** @typedef {{ db: DatabaseSync, pauseLock: boolean, failure?: CoreError, transactionEnded?: boolean, executing?: boolean,
 * aliases?: import("./alias-removal.mjs").Changes,
 * memo?: import("./read-memo.mjs").ReadMemo,
 * statements?: import("./port-scope.mjs").WriterStatements,
 * arrivalRefusal?: (db: PortConnection) => void }} LiveRun */
/** @typedef {ReturnType<typeof sqlitePortScope>["connection"]} PortConnection */

/** @type {AsyncLocalStorage<Tx>} */
const runContext = new AsyncLocalStorage();

export const regroupReadOptions = Object.freeze({ readOnly: true });
/** @type {WeakMap<Tx, string>} */
const regroupReadVersions = new WeakMap();

/** @param {Tx} tx */
export function regroupReadVersion(tx) {
  return regroupReadVersions.get(tx);
}

/** Read the storage version on the same writer connection across transactions.
 * @param {{ prepare(sql: string): { get(): Record<string, unknown> | undefined } }} db */
export function regroupStorageVersion(db) {
  try {
    const version = db.prepare("PRAGMA main.data_version").get()?.data_version;
    const changes = db.prepare("SELECT CAST(total_changes() AS TEXT) AS changes").get()?.changes;
    const schema = db.prepare("PRAGMA main.schema_version").get()?.schema_version;
    if (typeof version === "number" && typeof changes === "string" && typeof schema === "number") {
      return `${version}:${changes}:${schema}`;
    }
  } catch (error) {
    if (!isNativeSqliteError(error)) throw error;
  }
}

// Wait out one background write slice from another local process.
const WRITE_LOCK_BACKOFF_MS = 25;
const WRITE_LOCK_BUDGET_MS = 250;

/** @param {DatabaseSync} db */
async function beginWrite(db) {
  const deadline = performance.now() + WRITE_LOCK_BUDGET_MS;
  for (;;) {
    try {
      db.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      const { errcode } = /** @type {{ errcode?: unknown }} */ (error ?? {});
      const remaining = deadline - performance.now();
      if (typeof errcode !== "number" || ![5, 6].includes(errcode & 0xff) || remaining <= 0) throw error;
      await setTimeout(Math.min(WRITE_LOCK_BACKOFF_MS, remaining));
    }
  }
}

class Mutex {
  #tail = Promise.resolve();

  async acquire() {
    const previous = this.#tail;
    /** @type {() => void} */
    let release = () => {};
    this.#tail = new Promise((resolve) => { release = resolve; });
    await previous;
    return release;
  }
}

/** @param {string} path */
function fileIdentity(path) {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new CoreError("invalid_input");
  return `${file.dev}:${file.ino}`;
}

/** @param {string} identity */
function reserveFile(identity) {
  // Named shared-memory databases are shared by SQLite connections across Workers.
  // This transaction reserves the physical file without locking its WAL writer.
  const reservation = new DatabaseSync(`file:cairn-sqlite-owner-${identity}?mode=memory&cache=shared`);
  try {
    if (reservation.prepare("SELECT sqlite_compileoption_used('OMIT_SHARED_CACHE') AS omitted").get()?.omitted !== 0) {
      throw new CoreError("storage_error");
    }
    reservation.exec("BEGIN IMMEDIATE");
    return reservation;
  } catch (error) {
    reservation.close();
    throw error;
  }
}

/** @param {string} path */
export function reserveSqliteFile(path) {
  return reserveFile(fileIdentity(path));
}

/** @param {unknown} value */
function hasThenableResult(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  // Accessors and proxies can supply a callable then during Promise resolution.
  for (let object = value; object; object = Object.getPrototypeOf(object)) {
    if (types.isProxy(object)) return true;
    const then = Object.getOwnPropertyDescriptor(object, "then");
    if (then) return !Object.hasOwn(then, "value") || typeof then.value === "function";
  }
  return false;
}

/**
 * Own the reader and writer for a provisioned database file. The host routes
 * owners to files and keeps the canonical path stable for the lifetime of the store.
 * @param {string} filename
 */
export function openSqliteUnitOfWork(filename) {
  const { uow, port, close } = openAdapterUnitOfWork(filename);
  return { uow, port, close };
}

/** @param {string} filename @param {(db: PortConnection, changes:import("./alias-removal.mjs").Changes) => void | (()=>void)} [beforeCommit] */
export function openAdapterUnitOfWork(filename, beforeCommit) {
  return openUnitOfWork(filename, false, beforeCommit);
}

/** @param {string} filename */
export function openMigrationUnitOfWork(filename) {
  return openUnitOfWork(filename, true);
}

/** @param {() => void} work */
export function scheduleVectorWarmup(work) {
  // The warm-up owns its transactions even when a read detects invalidation.
  runContext.exit(() => {
    AbortSignal.timeout(1).addEventListener("abort", work, { once: true });
  });
}

/** @param {string} filename @param {boolean} migration @param {(db: PortConnection, changes:import("./alias-removal.mjs").Changes) => void | (()=>void)} [beforeCommit] */
function openUnitOfWork(filename, migration, beforeCommit) {
  if (typeof filename !== "string" || !filename || filename === ":memory:") throw new CoreError("invalid_input");
  if (runContext.getStore()) throw new CoreError("internal_error");

  /** @type {DatabaseSync | undefined} */
  let openingWriter;
  /** @type {DatabaseSync | undefined} */
  let openingReader;
  /** @type {DatabaseSync | undefined} */
  let reservation;
  let migratedRaw = false;
  try {
    if (!migration) assertServingFilename(filename);
    const path = realpathSync(filename);
    if (!migration) assertServingFilename(path);
    const identity = fileIdentity(path);
    reservation = reserveFile(identity);
    const uri = pathToFileURL(path);
    uri.searchParams.set("mode", "rw");
    openingWriter = new DatabaseSync(uri.href);
    if (beforeCommit) openingWriter.function("cairn_reserved", { deterministic: true, directOnly: true },
      reservedSessionKey);
    if (beforeCommit) openingWriter.function("cairn_alias_stamp", { deterministic: true, directOnly: true },
      (fences, denials) => sha256(JSON.stringify([fences, denials])));
    if (migration) openingWriter.exec("PRAGMA main.secure_delete = ON");
    if (!migration) assertMigrationComplete(openingWriter);
    if (openingWriter.prepare("PRAGMA main.journal_mode = WAL").get()?.journal_mode !== "wal") {
      throw new CoreError("storage_error");
    }
    openingReader = new DatabaseSync(path, { readOnly: true });
    openingReader.exec("PRAGMA query_only = ON");
    if (fileIdentity(path) !== identity) throw new CoreError("storage_error");
    migratedRaw = Boolean(openingWriter.prepare("SELECT 1 FROM sqlite_schema WHERE name='cairn_migration'").get());
  } catch (error) {
    try {
      closeConnections(openingReader, openingWriter, reservation);
    } catch {
      // Keep the startup failure and reserve the file if a handle could not close.
    }
    throw toSqliteError(error);
  }
  /** @type {import("./alias-removal.mjs").RecoveryState} */
  const aliasState = new Map();
  const writer = openingWriter;
  const reader = openingReader;
  const writerLock = new Mutex();
  const readerLock = new Mutex();
  /** @type {Map<OwnerId, { lock: Mutex, users: number }>} */
  const pauseLocks = new Map();
  /** @type {WeakMap<Tx, LiveRun>} */
  const live = new WeakMap();
  /** @type {Set<Promise<unknown>>} */
  const pending = new Set();
  /** @type {import("./port-scope.mjs").ReaderStatementCache} */
  const readerCache = { enabled: true, statements: new Map() };
  /** @type {import("node:sqlite").StatementSync | undefined} */
  let readSchemaVersion;
  /** @type {number | undefined} */
  let readerSchemaVersion;
  /** @type {Promise<void> | undefined} */
  let closing;
  let unusable = false;
  /** @type {((db: PortConnection, epoch: bigint) => () => void) | undefined} */
  let prepareVectorChange;

  const uow = /** @satisfies {UnitOfWork} */ ({
    run(owner, options, fn) {
      if (typeof owner !== "string" || !owner || !options || typeof options !== "object" || typeof fn !== "function") {
        return Promise.reject(new CoreError("invalid_input"));
      }
      if (closing || unusable || runContext.getStore()) return Promise.reject(new CoreError("internal_error"));
      let pauseLock;
      let readOnly;
      try {
        pauseLock = options.pauseLock === true;
        readOnly = options.readOnly === true;
      } catch (error) {
        return Promise.reject(error);
      }
      if (closing || unusable) return Promise.reject(new CoreError("internal_error"));
      const work = Promise.resolve().then(() => execute(owner, pauseLock, readOnly, fn, options === regroupReadOptions));
      pending.add(work);
      const settled = () => pending.delete(work);
      void work.then(settled, settled);
      return work;
    },
  });

  /** @template T @param {OwnerId} owner @param {boolean} pauseLock @param {boolean} readOnly @param {(tx: Tx) => Promise<T>} fn
   * @param {boolean} trackRegroupRead */
  async function execute(owner, pauseLock, readOnly, fn, trackRegroupRead) {
    const db = readOnly ? reader : writer;
    const pause = pauseLock ? pauseLocks.get(owner) ?? { lock: new Mutex(), users: 0 } : undefined;
    if (pause) {
      pause.users++;
      pauseLocks.set(owner, pause);
    }
    const releasePause = await pause?.lock.acquire();
    const releaseConnection = await (readOnly ? readerLock : writerLock).acquire();
    try {
      if (unusable) throw new CoreError("internal_error");
      const tx = Object.freeze({ owner, readOnly, __adapter: undefined });
      const run = /** @type {LiveRun} */ ({ db, pauseLock, memo: readOnly ? new Map() : undefined });
      if (beforeCommit && !readOnly) run.aliases = {state:aliasState, owner, clients:new Set(), sessions:new Set(), addresses:new Map()};
      let callbackFailed = false;
      const protectArrival = migratedRaw && pauseLock && !readOnly;
      /** @type {bigint | null} */
      let vectorEpoch = null;
      try {
        // Sample before and after pinning the read transaction. A local writer
        // with uncommitted changes cannot certify the reader's snapshot.
        const before = trackRegroupRead && !writer.isTransaction ? regroupStorageVersion(writer) : undefined;
        if (readOnly) db.exec("BEGIN");
        else await beginWrite(db);
        if (!readOnly && prepareVectorChange) vectorEpoch = vectorCacheEpoch(db);
        if (protectArrival) db.exec("SAVEPOINT capture_arrival");
        if (readOnly) {
          // Reading the schema cookie pins the main database snapshot after BEGIN.
          readSchemaVersion ??= db.prepare("PRAGMA main.schema_version");
          const version = readSchemaVersion.get()?.schema_version;
          if (typeof version !== "number") throw new CoreError("storage_error");
          if (version !== readerSchemaVersion) {
            // Refresh SQLite's parsed schema before preparing any new statements.
            db.prepare("SELECT rootpage FROM main.sqlite_schema LIMIT 1").get();
            readerCache.statements.clear();
            readerSchemaVersion = version;
          }
          if (!readerCache.enabled) {
            // Pin each attached snapshot and refresh its parsed schema. On
            // older Node versions, even a fresh prepare can use stale metadata
            // until SQLite steps a statement against that schema.
            for (const { name } of db.prepare("PRAGMA database_list").all()) {
              if (typeof name !== "string" || name === "main") continue;
              db.prepare(`SELECT rootpage FROM "${name.replaceAll('"', '""')}".sqlite_schema LIMIT 1`).get();
            }
          }
          if (before !== undefined && !writer.isTransaction && regroupStorageVersion(writer) === before) {
            regroupReadVersions.set(tx, before);
          }
        }
        live.set(tx, run);
        let result;
        try {
          result = await runContext.run(tx, fn, tx);
        } catch (error) {
          callbackFailed = true;
          throw error;
        } finally {
          live.delete(tx);
          if (trackRegroupRead) regroupReadVersions.delete(tx);
        }
        if (run.failure) throw run.failure;
        if (run.transactionEnded || !db.isTransaction) throw new CoreError("internal_error");
        commit(db, vectorEpoch, run.aliases);
        return result;
      } catch (error) {
        const refusal = protectArrival && db.isTransaction && !run.transactionEnded && run.arrivalRefusal;
        try {
          if (refusal) {
            // Discard every ordinary write. Only the privacy refusal survives,
            // under the original writer lock, before the error reaches core.
            db.exec("ROLLBACK TO capture_arrival");
            const scope = sqlitePortScope(db, operation => operation());
            if (run.aliases) {
              run.aliases.addresses.clear();
              run.aliases.clients.clear();
              run.aliases.sessions.clear();
              observeAliases(scope.connection, run.aliases);
            }
            try { refusal(scope.connection); }
            finally { scope.revoke(); }
            commit(db, vectorEpoch, run.aliases);
          } else if (db.isTransaction) db.exec("ROLLBACK");
        } catch (cleanupError) {
          unusable = true;
          try { if (db.isOpen) db.close(); } catch { /* Retry cleanup during shutdown. */ }
          if (refusal) throw toSqliteError(cleanupError);
        }
        throw callbackFailed && !isNativeSqliteError(error) ? error : toSqliteError(error);
      }
    } finally {
      releaseConnection();
      releasePause?.();
      if (pause && --pause.users === 0) pauseLocks.delete(owner);
    }
  }

  /**
   * Observe real visibility changes, including writes made through the storage
   * port, without cooling the cache for unrelated sidecar maintenance.
   * @param {DatabaseSync} db @param {bigint | null} before @param {LiveRun["aliases"]} aliases
   */
  function commit(db, before, aliases) {
    let publishAliases;
    if (aliases && beforeCommit) {
      const scope = sqlitePortScope(db, operation => operation());
      try { publishAliases = beforeCommit(scope.connection, aliases); }
      finally { scope.revoke(); }
    }
    const after = before === null ? null : vectorCacheEpoch(db);
    let publish;
    if (after !== null && after !== before && prepareVectorChange) {
      const scope = sqlitePortScope(db, operation => operation());
      try { publish = prepareVectorChange(scope.connection, after); }
      finally { scope.revoke(); }
    }
    db.exec("COMMIT");
    publishAliases?.();
    publish?.();
  }

  /** @param {NonNullable<typeof prepareVectorChange>} listener */
  function watchVectorChanges(listener) {
    prepareVectorChange = listener;
  }

  /** @param {Tx} tx @param {NonNullable<LiveRun["arrivalRefusal"]>} effect */
  function preserveArrivalRefusal(tx, effect) {
    const run = live.get(tx);
    if (!run || !migratedRaw || !run.pauseLock || tx.readOnly) throw new CoreError("internal_error");
    assertTransaction(tx, run);
    run.arrivalRefusal ??= effect;
  }

  /** @param {Tx} tx @param {LiveRun} run */
  function assertTransaction(tx, run) {
    if (live.get(tx) !== run || runContext.getStore() !== tx || unusable || run.executing) {
      throw new CoreError("internal_error");
    }
    if (run.transactionEnded || !run.db.isTransaction) {
      run.transactionEnded = true;
      throw new CoreError("internal_error");
    }
  }

  /**
   * Adapter-private access for a trusted, synchronous storage operation. Bodies
   * only use the supplied connection for statements and return materialized data.
   * @template T
   * @param {Tx} tx
   * @param {OwnerId} owner
   * @param {{ write?: boolean, pauseLock?: boolean }} options
   * @param {(db: PortConnection) => T} body
   * @returns {Promise<Awaited<T>>}
   */
  function port(tx, owner, { write = false, pauseLock = false }, body) {
    const run = live.get(tx);
    if (!run || runContext.getStore() !== tx || owner !== tx.owner || (write && tx.readOnly) ||
        (pauseLock && !run.pauseLock) || unusable) {
      return Promise.reject(new CoreError("internal_error"));
    }
    try {
      assertTransaction(tx, run);
      if (types.isAsyncFunction(body) || types.isGeneratorFunction(body)) throw new CoreError("internal_error");
      const scope = sqlitePortScope(run.db, operation => {
        assertTransaction(tx, run);
        run.executing = true;
        try {
          return operation();
        } finally {
          run.executing = false;
          // SQLite can end the transaction before surfacing a statement error.
          if (!run.db.isTransaction) run.transactionEnded = true;
        }
      }, tx.readOnly ? readerCache : undefined, tx.readOnly ? undefined : (run.statements ??= {}));
      if (run.aliases) observeAliases(scope.connection, run.aliases);
      const detachMemo = run.memo && attachReadMemo(scope.connection, run.memo);
      let result;
      try {
        result = body(scope.connection);
      } finally {
        detachMemo?.();
        scope.revoke();
      }
      if (types.isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
      if (result === scope.connection || types.isPromise(result) || hasThenableResult(result)) {
        throw new CoreError("internal_error");
      }
      return Promise.resolve(result);
    } catch (error) {
      const mapped = toSqliteError(error);
      if (write) run.failure ??= mapped;
      const rejected = Promise.reject(mapped);
      // The transaction still checks the poison if its caller drops this promise.
      if (write) void rejected.catch(() => {});
      return rejected;
    }
  }

  function close() {
    if (runContext.getStore()) return Promise.reject(new CoreError("internal_error"));
    closing ??= Promise.allSettled(pending).then(() => {
      readerCache.statements.clear();
      closeConnections(reader, writer, reservation);
    });
    return closing;
  }

  return { uow, port, close, preserveArrivalRefusal, watchVectorChanges };
}

/** @param {DatabaseSync | undefined} reader @param {DatabaseSync | undefined} writer @param {DatabaseSync | undefined} reservation */
function closeConnections(reader, writer, reservation) {
  try {
    try {
      try {
        if (reader?.isOpen) reader.close();
      } finally {
        if (writer?.isOpen) writer.close();
      }
    } finally {
      if (reservation?.isOpen && !reader?.isOpen && !writer?.isOpen) reservation.close();
    }
  } catch (error) {
    throw toSqliteError(error);
  }
}
