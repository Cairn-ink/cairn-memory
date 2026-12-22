import { withMaskRead } from "./masked-read.mjs";
import { decodeJson, readEntry } from "./memory-rows.mjs";
import { hasRawFence } from "./raw-lineage.mjs";
import { scopeKey } from "./storage-values.mjs";
import { isReceiptCorrection, scopedSuppression } from "./suppressions.mjs";

/** @import { MemoryRow, Scope } from "@cairn-ink/core/ports" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { StoredReceipt } from "./receipt-identity.mjs" */
/** @import { ReceiptMaskRead } from "./receipt-read-safety.mjs" */
/** @import { RegroupReceiptTextChecks } from "./masked-read.mjs" */
/** @typedef {ReturnType<typeof createPlacementVisibility>} PlacementVisibility */
/** @typedef {(id: string, readMask?: ReceiptMaskRead) => MemoryRow | undefined} ScopedVisibility */
/** @typedef {{(id: string): MemoryRow | undefined | Promise<MemoryRow | undefined>; (id: string, readMask: ReceiptMaskRead): MemoryRow | undefined}} DefaultVisibility */

export const exactScope = "owner_id = ? AND namespace_key = ?";

/** @param {SessionHasher} hashSession
 * @param {ReturnType<typeof import("./receipt-read-safety.mjs").createReceiptReadSafety>} receiptReadSafety
 * @param {MigratedRawPolicy} [migratedRaw]
 */
export function createPlacementVisibility(hashSession, receiptReadSafety, migratedRaw) {
  /** @param {Connection} db @param {Scope} scope @param {ReturnType<typeof scopedSuppression>} [policy]
   * @template {ReceiptMaskRead | undefined} [M=undefined]
   * @param {{ deniedSources?: Set<string>, marker?: { ownerMarked: boolean }, allowCorrectedReceipts?: boolean, maskedRead?: M, reuseOriginal?: boolean, regroupText?: RegroupReceiptTextChecks }} [options]
   * @returns {M extends undefined ? DefaultVisibility : ScopedVisibility} */
  return (db, scope, policy = scopedSuppression(db, scope, hashSession), { marker, deniedSources, allowCorrectedReceipts = false, maskedRead, reuseOriginal = false, regroupText } = {}) => {
    if (marker) marker.ownerMarked = policy.ownerMarked;
    /** @type {Map<string, MemoryRow | undefined>} */
    const seen = new Map();
    /** @type {Map<string, MemoryRow | undefined> | undefined} */
    const original = reuseOriginal ? new Map() : undefined;
    const keys = scopeKey(scope);
    const receipts = db.prepare(`SELECT r.body, r.legacy_receipt_key, i.excerpt
      FROM cairn_receipts r LEFT JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
      WHERE r.owner_id = ? AND r.namespace_key = ? AND r.memory_id = ?`);
    /** @param {string} id @param {ReceiptMaskRead} readMask */
    function read(id, readMask) {
      const cached = readMask === maskedRead;
      if (cached && seen.has(id)) return seen.get(id);
      if (readMask === false && original?.has(id)) return original.get(id);
      const entry = readEntry(db, scope, id);
      let row = entry && !policy.hides(entry, deniedSources) ? entry.row : undefined;
      if (row) {
        /** @type {Parameters<import("./masked-read.mjs").MaskRead>[]} */
        const pending = [];
        /** @type {ReceiptMaskRead} */
        const collect = readMask ? (...args) => {
          pending.push(args);
          return false;
        } : false;
        const { client, sessionId } = row.source;
        const fenced = client !== null && sessionId !== null && hasRawFence(db, scope, hashSession(scope, client, sessionId));
        const withheld = fenced || receipts.all(...keys, id).some(({ body, legacy_receipt_key, excerpt }) => {
          const stored =
            /** @type {StoredReceipt} */ (decodeJson(body));
          const { client, sessionId, messageId, role, occurredAtMs, receiptKey } = stored;
          const legacyKey = typeof legacy_receipt_key === "string" ? legacy_receipt_key : undefined;
          const receipt = { client, sessionId, messageId, role, occurredAtMs, excerpt: typeof excerpt === "string" ? excerpt : undefined };
          const position = { id: messageId, occurredAtMs };
          if (migratedRaw?.blocks(db, scope, receipt, [position]) || migratedRaw?.blocksSpan(db, scope, receipt, messageId)) return true;
          const key = receiptKey ?? legacyKey;
          if (!allowCorrectedReceipts || !entry) {
            return !receiptReadSafety(db, scope, policy, receipt, key, legacyKey, stored, id, undefined, undefined, undefined, collect, regroupText);
          }
          return receiptReadSafety.withholdReason(db, scope, policy, receipt, key, legacyKey, stored, id,
            fact => isReceiptCorrection(fact, entry.row, receipt, hashSession), collect, regroupText) === "withheld";
        });
        if (withheld) row = undefined;
        // Both lanes use this projection's same original receipt and lineage evidence.
        original?.set(id, row);
        if (row && readMask && (receiptReadSafety.deliveryHidden(db, scope, policy, id, readMask) ||
            pending.some(args => readMask(...args)))) row = undefined;
      }
      if (cached) seen.set(id, row);
      return row;
    }
    /** @param {string} id @param {ReceiptMaskRead} [readMask] */
    const scoped = (id, readMask = maskedRead) => withMaskRead(readMask, mode => read(id, mode), undefined, true);
    return /** @type {M extends undefined ? DefaultVisibility : ScopedVisibility} */ (scoped);
  };
}

/** A retired title keeps only its digest for canonical-title collision checks.
 * @param {PlacementVisibility} visibility @param {SessionHasher} hashSession
 */
export function createTitleScrubber(visibility, hashSession) {
  /** @param {Connection} db @param {Scope} scope */
  return (db, scope) => {
    const keys = scopeKey(scope);
    const sources = db.prepare(`SELECT s.topic_id, s.memory_id, s.revision
      FROM cairn_topic_sources s JOIN cairn_topics t
      ON t.owner_id = s.owner_id AND t.namespace_key = s.namespace_key AND t.id = s.topic_id
      WHERE s.owner_id = ? AND s.namespace_key = ? AND t.title IS NOT NULL`).all(...keys);
    if (!sources.length) return;
    const visible = visibility(db, scope, scopedSuppression(db, scope, hashSession, undefined, true), { maskedRead: false });
    const retired = new Set();
    for (const { topic_id, memory_id, revision } of sources) {
      const row = visible(String(memory_id));
      if (!row || row.historical || row.revision !== revision) retired.add(String(topic_id));
    }
    // Visibility can change before the same transaction invalidates the
    // Memory. The membership/source invalidation owns the revision advance.
    const update = db.prepare(`UPDATE cairn_topics SET title = NULL WHERE ${exactScope} AND id = ?`);
    for (const id of retired) update.run(...keys, id);
  };
}

/** @param {import("./storage-values.mjs").Port} port */
export function placementPort(port) {
  /**
   * @template T
   * @param {import("@cairn-ink/core/ports").Tx} tx @param {Scope} scope @param {{write?: boolean}} options
   * @param {(db: Connection, scope: Scope) => T} work
   */
  return (tx, scope, options, work) => port(tx, scope?.owner, options, db =>
    work(db, { owner: tx.owner, namespace: scope.namespace }));
}
