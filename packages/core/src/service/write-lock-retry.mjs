import { CoreError } from "../errors.mjs";
import { entryError } from "./entry.mjs";

/** @import {OwnerId, Tx, UnitOfWork} from "../ports/index.d.ts" */
/** @import {UnitOfWorkOptions} from "../ports/unit-of-work.d.ts" */
/** @typedef {ReturnType<typeof import("../capture/deadline.mjs").createCaptureDeadline>} CaptureDeadline */

const MAX_ATTEMPTS = 3;
const CAPTURE_LOCK_BUDGET_MS = 30_000;
const MAX_CAPTURE_ATTEMPTS = 8;
const ABORT_CLEANUP_WAIT_MS = 5_000;

/**
 * Each retry starts after the previous run has rolled back and released its locks.
 * @template T
 * @param {UnitOfWork} uow
 * @param {OwnerId} owner
 * @param {(tx: Tx) => Promise<T>} callback
 * @returns {Promise<T>}
 */
export async function runWriteWithLockRetry(uow, owner, callback) {
  for (let attempt = 1; ; attempt++) {
    let entered = false;
    try {
      return await uow.run(owner, { pauseLock: true }, tx => {
        entered = true;
        return callback(tx);
      });
    } catch (error) {
      if (entered || attempt === MAX_ATTEMPTS || entryError(error).code !== "lock_timeout") throw error;
    }
  }
}

/**
 * Share one lock-wait budget across the writes in a capture service call.
 * @param {UnitOfWork} uow
 * @param {OwnerId} owner
 * @param {{monotonicMs(): number}} clock
 * @param {AbortSignal} [signal]
 */
export function captureLockRetry(uow, owner, clock, signal) {
  let spent = 0;

  /**
   * @template T
   * @param {UnitOfWorkOptions} options
   * @param {(tx: Tx) => Promise<T>} callback
   * @param {{deadline?: CaptureDeadline, cleanup?: boolean}} [control]
   */
  return async function run(options, callback, { deadline, cleanup } = {}) {
    const caller = cleanup ? undefined : signal;
    if (caller?.aborted) throw new CoreError("model_cancelled");
    /** @type {number | undefined} */
    let chargedThrough;
    let chargedWait = 0;
    let waiting = true;
    deadline?.beginLockWait();

    /** @param {number} now */
    function charge(now) {
      if (chargedThrough !== undefined) {
        const elapsed = now - chargedThrough;
        spent += elapsed;
        chargedWait += elapsed;
      }
      chargedThrough = now;
    }

    function endWait() {
      if (!waiting) return;
      waiting = false;
      deadline?.endLockWait(chargedWait, chargedThrough ?? 0);
    }

    try {
      for (let attempt = 1; ; attempt++) {
        if (caller?.aborted) throw new CoreError("model_cancelled");
        let entered = false;
        /** @type {AbortSignal | undefined} */
        let cleanupWait;
        let removeAbort = () => {};
        try {
          const pending = uow.run(owner, options, async tx => {
            entered = true;
            if (caller?.aborted || cleanupWait?.aborted) throw new CoreError("model_cancelled");
            removeAbort();
            if (chargedThrough !== undefined) charge(clock.monotonicMs());
            endWait();
            return callback(tx);
          });
          if (!signal || entered) return await pending;
          /** @type {Promise<never>} */
          const aborted = new Promise((_, reject) => {
            const cancelWait = () => {
              if (!entered) reject(new CoreError("model_cancelled"));
            };
            const onAbort = () => {
              if (entered) return;
              if (!cleanup) return cancelWait();
              // Give abandonment one lock wait in total, even if the adapter waits on
              // both the pause and owner locks before entering its callback.
              cleanupWait = AbortSignal.timeout(ABORT_CLEANUP_WAIT_MS);
              cleanupWait.addEventListener("abort", cancelWait, { once: true });
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
            removeAbort = () => {
              signal.removeEventListener("abort", onAbort);
              cleanupWait?.removeEventListener("abort", cancelWait);
            };
          });
          // Keep observing pending if the caller leaves before the callback acquires its lock.
          return await Promise.race([pending, aborted]);
        } catch (error) {
          if (entered || entryError(error).code !== "lock_timeout") throw error;
          if (caller?.aborted) throw new CoreError("model_cancelled");
          // The first timeout starts accounting. A first attempt needs no clock read.
          charge(clock.monotonicMs());
          if (signal?.aborted || spent >= CAPTURE_LOCK_BUDGET_MS || attempt >= MAX_CAPTURE_ATTEMPTS) throw error;
        } finally {
          removeAbort();
        }
      }
    } finally {
      endWait();
    }
  };
}
