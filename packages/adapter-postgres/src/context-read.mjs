import { CoreError } from "../../core/src/index.mjs";
import { copyReadScope, copyRefs, guardOwner, pgText } from "./memory-input.mjs";
import { visibleRefs } from "./memory-read.mjs";
import { canonicalReceiptId, readReceipts } from "./memory-rows.mjs";
import { visibilityFactReader } from "./memory-visibility.mjs";
import { storedReceiptAddressVisible } from "./receipt-source.mjs";
import { query, requireLiveRun, runOperation } from "./uow.mjs";

/** @import { ContextEvidenceRow, ContextReadSet, ContextReadStore, Tx } from "../../core/src/ports/index.d.ts" */
/** @import { FactMatchPolicy } from "../../core/src/index.mjs" */
/** @typedef {Extract<ContextEvidenceRow, { type: "memory" }>} MemoryEvidence */

const receiptLimit = 16;

/** @param {Tx} tx @param {ContextReadSet} readSet @returns {Promise<never>} */
async function unavailableIndex(tx, readSet) {
  guardOwner(tx, readSet);
  throw new CoreError("index_unavailable");
}

/**
 * The host configures this port and the contextRead capability together.
 * @param {{ storeId: string, cursorKey: Uint8Array } & Pick<FactMatchPolicy, "hashSessionKey">} config
 * @returns {ContextReadStore}
 */
export function createPostgresContextReadStore(config) {
  const { storeId, cursorKey, hashSessionKey } = config ?? {};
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
    async evidence(tx, readSet, refs, intent) {
      guardOwner(tx, readSet);
      const selection = copyReadScope(tx.owner, readSet);
      const requested = refs.map(({ type, scope, id }) => type === "memory" && scope.owner === tx.owner &&
        readSet.namespaces.includes(scope.namespace) ? { type, id, namespace: scope.namespace } : null);
      const references = copyRefs(requested.filter(ref => ref !== null));
      return runOperation(tx, async (query, run) => {
        const readFact = visibilityFactReader(tx, run);
        const visible = await visibleRefs(query, selection, references, intent === "history", hashSessionKey, undefined, readFact);
        const memories = new Map(visible.map(({ memory }) => [memory.id, memory]));
        const sources = await readReceipts(query, tx.owner, [...memories.keys()]);
        /** @type {Map<string, MemoryEvidence>} */
        const evidence = new Map();
        for (const [id, { scope, revision, text, historical, kind, origin, confidence, createdAtMs }] of memories) {
          const stored = sources.get(id) ?? [];
          /** @type {MemoryEvidence["receipts"][number][]} */
          const receipts = [];
          if (!historical) {
            for (const receipt of stored) {
              if (receipts.length === receiptLimit) break;
              if (!await storedReceiptAddressVisible(query, scope, receipt, hashSessionKey, readFact)) continue;
              receipts.push({ ...receipt, id: await canonicalReceiptId(scope.owner, scope.namespace, id, receipt),
                eventId: receipt.messageId, excerpt: null, createdAtMs });
            }
          }
          const exhausted = stored.length > receiptLimit;
          const withheld = stored.length - receipts.length;
          evidence.set(id, {
            type: "memory", ref: { type: "memory", scope, id, revision }, text,
            metadata: { state: historical ? "historical" : "active", reviewState: "none",
              filing: { status: "unfiled" }, kind, origin, confidence },
            qualification: null, attribution: { status: "unassessed", commitment: "unknown" },
            sourceAccess: historical ? "unavailable-for-noncurrent-memory" : "available",
            receiptCoverage: { status: exhausted || withheld ? "budget_exhausted" : "complete",
              included: receipts.length, omitted: exhausted ? null : withheld }, receipts,
          });
        }
        return requested.map(ref => ref === null ? null : evidence.get(ref.id) ?? null);
      });
    },
  };
}
