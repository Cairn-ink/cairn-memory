import { assertOutsideHostWriteHook } from "../../core/src/service/entry.mjs";
import { CoreError } from "../../core/src/index.mjs";
import { attachSaveVisibility } from "../../core/src/privacy/withholds.mjs";
import { toPostgresError } from "./errors.mjs";
import { isReadStatement } from "./read-only.mjs";
import { LOCAL_LOCK_TIMEOUT, LOCAL_STATEMENT_TIMEOUT, LOCK_TIMEOUT, READ_BEGIN, READ_START_BATCH, WRITE_START_BATCH } from "./statement-batches.mjs";

/** @import { OwnerId, Tx } from "../../core/src/index.mjs" */
/** @import { PostgresRunOptions, PostgresUnitOfWork } from "./index.mjs" */
/** @import { Connection, ConnectionSource } from "./driver.mjs" */
/** @import { PreparedVisibilityFacts, SharedVisibilityFacts, VisibilityFactsCache } from "./memory-visibility.mjs" */
/** @import { RawFingerprintMemo } from "./raw-text-fingerprints.mjs" */
/** @typedef {{ connection: Connection, pending: Set<Promise<unknown>>, operationTail?: Promise<unknown>,
 * failure?: CoreError, statementFailure?: CoreError, refusedImportDenialFailure?: CoreError,
 * mapError?: typeof toPostgresError,
 * importDenialIneligibleNamespaces?: Set<string | null>, pauseLock: boolean, indexStart?: bigint,
 * visibilityFacts?: VisibilityFactsCache, preparedVisibilityFacts: PreparedVisibilityFacts,
 * sharedVisibilityFacts?: SharedVisibilityFacts,
 * forgetFingerprints?: RawFingerprintMemo }} Run */

// Match the hosted service so both implementations serialize on the same locks.
const PAUSE_LOCK_KEY = "hashtextextended('cairn:memory-pause:' || $1, 0)";
const PAUSE_LOCK = `SELECT pg_advisory_xact_lock(${PAUSE_LOCK_KEY})`;
const SHARED_PAUSE_LOCK = `SELECT pg_advisory_lock_shared(${PAUSE_LOCK_KEY})`;
const SHARED_PAUSE_UNLOCK = `SELECT pg_advisory_unlock_shared(${PAUSE_LOCK_KEY}) AS value`;
const OWNER_LOCK = "SELECT pg_advisory_xact_lock(hashtext('w3:' || $1))";
// The same key as OWNER_LOCK. OWNER_LOCK stays a plain literal because a lock-order test reads it from this file.
const OWNER_LOCK_KEY = "hashtext('w3:' || $1)";

/** In the caller's transaction, take the pause lock first, then the owner lock.
 * @param {Connection["query"]} query @param {string} owner */
export async function lockOwnerForWrite(query, owner) {
  await query(PAUSE_LOCK, [owner]);
  await query(OWNER_LOCK, [owner]);
}

/** @param {Connection["query"]} query @param {string} owner */
export async function requireOwnerLocks(query, owner) {
  // Single-bigint advisory keys occupy classid and objid, with objsubid 1.
  const { rows } = await query(`SELECT 1 FROM pg_catalog.pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND mode = 'ExclusiveLock'
      AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint)
        IN (${PAUSE_LOCK_KEY}, ${OWNER_LOCK_KEY}::bigint)`, [owner]);
  if (rows.length !== 2) throw new CoreError("invalid_state");
}

/** @type {WeakMap<Tx, Run>} */
const liveRuns = new WeakMap();

/** @param {Tx} tx @param {boolean} [write] */
export function requireLiveRun(tx, write = false) {
  const run = liveRuns.get(tx);
  if (!run || (write && tx.readOnly)) throw new CoreError("internal_error");
  return run;
}

/** @template T @param {Run} run @param {Promise<T>} pending */
function trackPending(run, pending) {
  run.pending.add(pending);
  // Observe rejections even when fn drops the returned promise.
  const forget = () => run.pending.delete(pending);
  void pending.then(forget, forget);
  return pending;
}

/** @template T @param {Run} run @param {boolean} readOnly @param {string} text
 * @param {() => Promise<T>} execute @param {boolean} [checkAfterFailure] @param {boolean} [allowBatch]
 * @param {typeof toPostgresError} [mapError] */
async function statementInRun(run, readOnly, text, execute, checkAfterFailure = false, allowBatch = false,
  mapError = run.mapError ?? toPostgresError) {
  // Logical write failures leave PostgreSQL usable for precondition reads. The
  // transaction still rolls back with the first failure and issues no further writes.
  if (run.failure && (!checkAfterFailure || run.statementFailure || !isReadStatement(text, allowBatch))) throw run.failure;
  try {
    if (readOnly && !isReadStatement(text, allowBatch)) throw new CoreError("internal_error");
    return await execute();
  } catch (error) {
    // A failed statement can leave the transaction aborted even if fn catches it.
    run.statementFailure ??= mapError(error);
    run.failure ??= run.statementFailure;
    throw run.failure;
  }
}

/** @param {Run} run @param {boolean} readOnly @param {string} text
 * @param {unknown[]} [values] @param {boolean} [checkAfterFailure] @param {typeof toPostgresError} [mapError] */
function queryInRun(run, readOnly, text, values, checkAfterFailure, mapError) {
  return statementInRun(run, readOnly, text, () => run.connection.query(text, values), checkAfterFailure, false, mapError);
}

/** @param {Connection} connection @param {string} text @param {readonly string[]} commands */
async function executeBatch(connection, text, commands) {
  const results = await connection.queryBatch?.(text);
  if (!Array.isArray(results) || results.length !== commands.length ||
      commands.some((command, i) => results[i]?.command !== command)) {
    throw new CoreError("storage_error");
  }
  return results;
}

/** @param {Run} run @param {boolean} readOnly @param {string} text @param {readonly string[]} commands */
export function queryBatchInRun(run, readOnly, text, commands) {
  return statementInRun(run, readOnly, text, () => executeBatch(run.connection, text, commands), false, true);
}

/**
 * @param {Tx} tx
 * @param {string} text
 * @param {unknown[]} [values]
 */
export function query(tx, text, values) {
  assertOutsideHostWriteHook();
  const run = liveRuns.get(tx);
  if (!run) return Promise.reject(new CoreError("internal_error"));
  // Keep direct queries outside the ANN operation's temporary planner settings.
  if (run.connection.queryBatch) return runOperation(tx, (query) => query(text, values));
  return trackPending(run, queryInRun(run, tx.readOnly, text, values));
}

/**
 * Keep a multi-statement operation on the captured connection until it settles.
 * @template T
 * @param {Tx} tx
 * @param {(query: Connection["query"], run: Run) => Promise<T>} body
 * @param {boolean} [checkAfterFailure] Allow read-only precondition checks after a logical failure.
 * @returns {Promise<T>}
 */
export function runOperation(tx, body, checkAfterFailure = false) {
  assertOutsideHostWriteHook();
  return enqueueOperation(tx, body, checkAfterFailure);
}

/** @type {typeof runOperation} */
export const runHostOperation = enqueueOperation;

/** @template T @param {Tx} tx
 * @param {(query: Connection["query"], run: Run) => Promise<T>} body @param {AbortSignal} [signal] */
export function runIndexOperation(tx, body, signal) {
  assertOutsideHostWriteHook();
  // Map the first failure before the UoW records it and rolls back.
  return enqueueOperation(tx, body, false, contextReadErrorMapper(signal));
}

/** @param {AbortSignal | undefined} signal */
function contextReadErrorMapper(signal) {
  return (/** @type {unknown} */ error) => {
    const mapped = toPostgresError(error);
    const cancelled = signal?.aborted || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
    return mapped.code === "statement_timeout" || mapped.code === "lock_timeout" || cancelled
      ? new CoreError("index_unavailable") : mapped;
  };
}

/** @template T @param {Tx} tx
 * @param {(query: Connection["query"], run: Run) => Promise<T>} body @param {boolean} [checkAfterFailure]
 * @param {typeof toPostgresError} [mapError] */
function enqueueOperation(tx, body, checkAfterFailure, mapError) {
  const run = liveRuns.get(tx);
  if (!run) return Promise.reject(new CoreError("internal_error"));
  const map = mapError ?? run.mapError ?? toPostgresError;

  const start = async () => {
    try {
      if (run.failure && (!checkAfterFailure || run.statementFailure)) throw run.failure;
      return await body((text, values) => queryInRun(run, tx.readOnly, text, values, checkAfterFailure, map), run);
    } catch (error) {
      const mapped = map(error);
      run.failure ??= mapped;
      throw mapped;
    }
  };
  const pending = (run.operationTail ?? Promise.resolve()).then(start, start);
  run.operationTail = pending;
  return trackPending(run, pending);
}

/** @param {Connection} connection @param {OwnerId} owner */
async function unlockSharedPause(connection, owner) {
  try {
    const { rows } = await connection.query(SHARED_PAUSE_UNLOCK, [owner]);
    return Boolean(rows[0]?.value);
  } catch {
    // The caller discards the session and preserves the transaction outcome.
    return false;
  }
}

/** @param {Connection} connection @param {boolean} reusable */
async function releaseConnection(connection, reusable) {
  // Reset reusable sessions outside the transaction.
  if (reusable) {
    try {
      // The server tag is "DISCARD ALL"; some drivers report only the first word.
      const { command } = await connection.query("DISCARD ALL");
      if (command === "DISCARD ALL" || command === "DISCARD") {
        await connection.release();
        return;
      }
    } catch {
      // Preserve the committed result and try to discard the connection.
    }
  }
  try {
    await connection.release(true);
  } catch {
    // Preserve the transaction outcome if the driver cannot discard it.
  }
}

/**
 * Production hosts should use a source that opens a fresh client on connect for
 * each run and ends it on release. This prevents session state from carrying
 * across runs at this layer. DISCARD ALL is the backstop for pooled sources.
 * Pool rules for hosts (DISCARD ALL does not cover these): adapter SQL never reads custom
 * (dotted) settings, so a placeholder left registered by an earlier session cannot change it;
 * and the driver contract carries no statement names, so the adapter never creates named
 * protocol statements. A host must not share a pooled source with code that uses named
 * statements or custom settings.
 * DISCARD ALL leaves the pseudorandom state set by setseed intact. Owner data
 * and transaction correctness are independent of that state.
 * @param {ConnectionSource} source
 * @returns {PostgresUnitOfWork}
 */
export function createPostgresUnitOfWork(source) {
  return {
    run,
    async runContextRead(owner, signal, read) {
      // Record the mapped failure in the transaction, even if the read catches a failed statement.
      const active = () => {
        if (signal?.aborted) throw new CoreError("index_unavailable");
      };
      active();
      const result = await run(owner, { readOnly: true }, async tx => {
        active();
        const result = await read(tx);
        active();
        return result;
      }, contextReadErrorMapper(signal));
      active();
      return result;
    },
  };

  /**
   * The core contract forbids nested runs for the same owner.
   * @template T
   * @param {OwnerId} owner
   * @param {PostgresRunOptions} options
   * @param {(tx: Tx) => Promise<T>} fn
   * @param {typeof toPostgresError} [mapError]
   */
  async function run(owner, { pauseLock, readOnly = false, lockTimeoutMs }, fn, mapError) {
    assertOutsideHostWriteHook();
    if (lockTimeoutMs !== undefined &&
        (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 5000)) {
      throw new CoreError("invalid_input");
    }
    const callbackFailure = { caught: false, error: /** @type {unknown} */ (undefined) };
    try {
      const connection = await source.connect();
      /** @type {Run} */
      const state = {
        connection, pending: new Set(), pauseLock: pauseLock === true, mapError,
        // Only repeatable-read, read-only runs can reuse their statement's facts.
        visibilityFacts: readOnly ? new Map() : undefined,
        preparedVisibilityFacts: new Map(),
        sharedVisibilityFacts: readOnly ? new Map() : undefined,
      };
      let committed = false;
      let sharedPauseHeld = false;
      try {
        if (readOnly && pauseLock) {
          // Acquire the session lock before BEGIN so the snapshot follows the wait.
          const { rows: [{ value: previousTimeout }] } = await connection.query("SELECT current_setting('lock_timeout') AS value");
          await connection.query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
          await connection.query(SHARED_PAUSE_LOCK, [owner]);
          sharedPauseHeld = true;
          await connection.query("SELECT set_config('lock_timeout', $1, false)", [previousTimeout]);
        }
        let result;
        try {
          if (connection.queryBatch) {
            await executeBatch(connection, readOnly ? READ_START_BATCH : WRITE_START_BATCH, ["BEGIN", "SET", "SET"]);
          } else {
            await connection.query(readOnly ? READ_BEGIN : "BEGIN");
            await connection.query(LOCAL_LOCK_TIMEOUT);
            await connection.query(LOCAL_STATEMENT_TIMEOUT);
          }
          if (lockTimeoutMs !== undefined) {
            await connection.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
          }
          if (!readOnly) {
            if (pauseLock) await connection.query(PAUSE_LOCK, [owner]);
            await connection.query(OWNER_LOCK, [owner]);
          }

          const tx = Object.freeze(attachSaveVisibility({ owner, readOnly, __adapter: undefined }));
          liveRuns.set(tx, state);
          try {
            result = await fn(tx);
          } catch (error) {
            callbackFailure.caught = true;
            callbackFailure.error = error;
            throw error;
          } finally {
            liveRuns.delete(tx);
            await Promise.allSettled(state.pending);
            state.visibilityFacts?.clear();
            state.preparedVisibilityFacts.clear();
            state.sharedVisibilityFacts?.clear();
            if (state.failure) {
              const refusal = callbackFailure.error;
              // A failure after inserting a denial must roll back. The refused-import
              // callback can report its earlier refusal for that write.
              if (state.failure !== state.refusedImportDenialFailure || !callbackFailure.caught ||
                  !(refusal instanceof CoreError) || (refusal.code !== "ineligible" && refusal.code !== "capture_disabled")) {
                throw state.failure;
              }
            }
          }
        } catch (error) {
          try {
            await connection.query("ROLLBACK");
          } catch {
            // Keep the original failure. The connection will be discarded.
          }
          throw error;
        }

        let command;
        try {
          command = (await connection.query("COMMIT"))?.command;
        } catch (error) {
          const failure = mapError?.(error);
          if (failure?.code === "index_unavailable") throw failure;
          // Without a recognized command tag, the caller must reconcile the outcome.
        }
        if (command === "ROLLBACK") {
          throw state.failure ?? new CoreError("storage_error");
        }
        if (command !== "COMMIT") throw new CoreError("commit_outcome_unknown");
        committed = true;
        return result;
      } finally {
        const unlocked = !sharedPauseHeld || await unlockSharedPause(connection, owner);
        await releaseConnection(connection, committed && unlocked);
      }
    } catch (error) {
      const contextError = mapError?.(error);
      if (contextError?.code === "index_unavailable") throw contextError;
      // Port and driver failures have their own mapping. Preserve an explicit
      // callback rejection so callers can distinguish their rollback signal.
      if (callbackFailure.caught && Object.is(error, callbackFailure.error)) throw error;
      throw toPostgresError(error);
    }
  }
}
