import { entryError } from "./entry.mjs";

/** @import {OwnerId, Tx, UnitOfWork} from "../ports/index.d.ts" */

const MAX_ATTEMPTS = 3;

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
