import { CoreError } from "../../core/src/index.mjs";
import { guardOwner, pgText } from "./memory-input.mjs";
import { query, requireLiveRun } from "./uow.mjs";

/** @import { ContextReadSet, ContextReadStore, Tx } from "../../core/src/ports/index.d.ts" */

/** @param {Tx} tx @param {ContextReadSet} readSet @returns {Promise<never>} */
async function unavailableIndex(tx, readSet) {
  guardOwner(tx, readSet);
  throw new CoreError("index_unavailable");
}

/**
 * The host configures this port and the contextRead capability together.
 * @param {{ storeId: string, cursorKey: Uint8Array }} config
 * @returns {ContextReadStore}
 */
export function createPostgresContextReadStore(config) {
  const { storeId, cursorKey } = config ?? {};
  if (!pgText(storeId) || !storeId || !(cursorKey instanceof Uint8Array) || cursorKey.byteLength < 32) {
    throw new CoreError("invalid_input");
  }
  const signingKey = new Uint8Array(cursorKey);
  const identity = () => ({ storeId, cursorKey: signingKey.slice() });

  return {
    maintenanceAvailable: false,
    async identity(tx) {
      requireLiveRun(tx);
      return identity();
    },
    async identityForFind() { return identity(); },
    async snapshotState(tx, readSet, types) {
      guardOwner(tx, readSet);
      if (!tx.readOnly) throw new CoreError("internal_error");
      if (readSet.namespaces.length !== 1 || readSet.namespaces[0] !== null || types.includes("card")) {
        throw new CoreError("capability_unavailable");
      }
      const { rows: [row] } = await query(tx, "SELECT index_revision::text FROM core_owner_state WHERE user_id = $1", [tx.owner]);
      const memory = Number(row?.index_revision ?? "0");
      if (!Number.isSafeInteger(memory) || memory < 0) throw new CoreError("internal_error");
      return [{ memory }];
    },
    observeIndex: unavailableIndex,
    lexical: unavailableIndex,
    async evidence(tx, readSet) {
      guardOwner(tx, readSet);
      throw new CoreError("capability_unavailable");
    },
  };
}
