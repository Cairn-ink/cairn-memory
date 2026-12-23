import { compareSortKey, compareUtf8, CoreError } from "@cairn-ink/core";
import { eraseContextDocuments } from "./context-lexical.mjs";
import { readCardVectorCheck, recheckReceipts } from "./document-card-rows.mjs";
import { attachReceipts, clearReceipts, decodeEntry, insertMemory, LIVE_SCOPE, MEMORY_COLUMNS, readEntry, receiptSourceAddresses, suppressReceiptSources } from "./memory-rows.mjs";
import { clearProceduralTag, deleteProceduralTag } from "./procedural-tags.mjs";
import { readMaskedProjection } from "./masked-read.mjs";
import { recordTextReplacement, scopedSuppression } from "./suppressions.mjs";
import {
  copyReceipts, encodeContent, invalidInput, scopeKey, validateBatch, validateId, validateMerge, validateSource, writeTime,
} from "./storage-values.mjs";

/** @import { DuplicateMerge, DuplicateQuery, MemoryMatch, MemoryStore, Receipt, Scope, SourceRef, Tx } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { Entry } from "./memory-rows.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @typedef {MemoryMatch & { distance: number }} ExactMatch */

const maxSqlInteger = 9223372036854775807n;

/** @param {bigint} time @param {string} id */
function encodeCursor(time, id) {
  return Buffer.from(JSON.stringify([time.toString(), id])).toString("base64url");
}

/** @param {string} token */
function decodeCursor(token) {
  try {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]+$/u.test(token)) throw new Error();
    const [time, id, ...extra] = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(token, "base64url")));
    if (extra.length || typeof time !== "string" || !/^(0|[1-9][0-9]*)$/u.test(time) ||
        typeof id !== "string" || !id || token !== encodeCursor(BigInt(time), id)) throw new Error();
    return { time: BigInt(time), id };
  } catch {
    throw new CoreError("invalid_cursor");
  }
}

/** The reference distance is a tie-breaker even for exact matches.
 * @param {readonly number[] | null | undefined} a
 * @param {readonly number[] | Float32Array | null | undefined} b
 */
function exactDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  const scaleA = a.reduce((scale, value) => Math.max(scale, Math.abs(value)), 0);
  let scaleB = 0;
  for (const value of b) scaleB = Math.max(scaleB, Math.abs(value));
  if (!scaleA || !scaleB) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    const x = a[index] / scaleA;
    const y = b[index] / scaleB;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return 1 - Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB)));
}

/** @param {ExactMatch} a @param {ExactMatch} b */
function matchOrder(a, b) {
  if (a.distance !== b.distance) return a.distance - b.distance;
  if (a.kind === "prior") return b.kind === "prior" ? b.batchIndex - a.batchIndex : -1;
  if (b.kind === "prior") return 1;
  return compareSortKey(b.writeTimeUs, a.writeTimeUs) || compareUtf8(b.id, a.id);
}

/** @param {boolean} includeStoredLegacy */
export function exactCandidatesSql(includeStoredLegacy) {
  const exact = `SELECT ${MEMORY_COLUMNS} FROM cairn_memories INDEXED BY cairn_memory_exact
    WHERE ${LIVE_SCOPE} AND text_hash IN (?, ?)`;
  if (!includeStoredLegacy) return exact;
  return `${exact}
    UNION
    SELECT ${MEMORY_COLUMNS} FROM cairn_memories INDEXED BY cairn_memory_legacy
    WHERE ${LIVE_SCOPE} AND legacy_hash IN (?, ?)`;
}

/** @param {Connection} db @param {Scope} scope @param {boolean} [includeStoredLegacy] */
function exactCandidates(db, scope, includeStoredLegacy = false) {
  const select = db.prepare(exactCandidatesSql(includeStoredLegacy));
  const keys = scopeKey(scope);
  /** @param {string} canonical @param {string | undefined | null} legacy */
  return (canonical, legacy) => {
    const bindings = [...keys, canonical, legacy ?? null];
    const rows = includeStoredLegacy ? select.all(...bindings, ...bindings) : select.all(...bindings);
    return rows.map(row => decodeEntry(scope, row));
  };
}

/**
 * @param {Connection} db @param {Scope} scope @param {ReturnType<typeof validateBatch>} batch
 * @param {ReturnType<typeof scopedSuppression>} policy @param {string | undefined} excludeId
 * @param {Set<string> | null} hiddenIds
 */
function duplicateMatches(db, scope, batch, policy, excludeId, hiddenIds) {
  const candidates = exactCandidates(db, scope);
  return batch.map((query, index) => {
    /** @type {ExactMatch[]} */
    const matches = [];
    for (const entry of candidates(query.textHash, query.legacyHash)) {
      const { row } = entry;
      if (row.id === excludeId) continue;
      if (policy.hides(entry)) {
        if (!hiddenIds) continue;
        hiddenIds.add(row.id);
      }
      matches.push({
        kind: "stored", match: "exact", id: row.id, revision: row.revision, writeTimeUs: row.updatedAtUs,
        distance: exactDistance(query.embedding, row.embedding?.vector),
      });
    }
    for (let i = 0; i < index; i++) {
      const prior = batch[i];
      if (prior.textHash === query.textHash || prior.textHash === query.legacyHash) {
        matches.push({ kind: "prior", match: "exact", batchIndex: i, distance: exactDistance(query.embedding, prior.embedding) });
      }
    }
    return matches.sort(matchOrder);
  });
}

/** @param {Connection} db @param {Scope} scope @param {readonly DuplicateQuery[]} input
 * @param {SourceRef} source @param {"hash" | "full"} mode @param {SessionHasher} hashSession
 * @param {string} [editId]
 * @param {ReadonlyArray<readonly Receipt[]>} [receiptsByPosition]
 */
export function readWritePolicy(db, scope, input, source, mode, hashSession, editId, receiptsByPosition) {
  const batch = validateBatch(input);
  validateSource(source);
  if ((mode !== "hash" && mode !== "full") || (editId !== undefined && typeof editId !== "string")) invalidInput();
  const policy = scopedSuppression(db, scope, hashSession);
  const hidden = new Set();
  const matches = duplicateMatches(db, scope, batch, policy, editId, hidden);
  const edit = editId === undefined ? undefined : readEntry(db, scope, editId)?.row;
  const sourceMemory = edit && { id: edit.id, createdAtMs: edit.createdAtMs };
  const blockedPositions = [];
  for (const [i, query] of batch.entries()) {
    if (policy.blocks(query, mode, sourceMemory) || policy.blocksReceipts(receiptsByPosition?.[i])) {
      blockedPositions.push(i);
    }
  }
  return {
    matches, hiddenIds: [...hidden].sort(compareUtf8), blockedPositions,
    blockedSession: policy.blocksSession(source.client, source.sessionId),
  };
}

/** @param {Connection} db @param {Scope} scope @param {string} id @param {readonly Receipt[]} receipts
 * @param {DuplicateMerge} merge @param {number} nowMs @param {boolean} [checkReplay]
 * @param {Parameters<MemoryStore["touchDuplicate"]>[6]} [captureTime]
 */
export function touchDuplicate(db, scope, id, receipts, merge, nowMs, checkReplay = false, captureTime) {
  validateId(id);
  validateMerge(merge);
  const evidence = copyReceipts(receipts);
  let { updatedAtUs } = writeTime(nowMs);
  const entry = readEntry(db, scope, id);
  if (!entry) throw new CoreError("memory_not_found");
  const { row } = entry;
  if (captureTime) {
    const { sourceTimeMs } = captureTime;
    if (sourceTimeMs !== undefined && !Number.isSafeInteger(sourceTimeMs)) invalidInput();
    const sourceKey = sourceTimeMs === undefined ? 0n : writeTime(Math.min(Math.max(sourceTimeMs, 0), nowMs)).updatedAtUs;
    updatedAtUs = sourceKey > row.updatedAtUs ? sourceKey : row.updatedAtUs;
  }
  const confidence = row.historical ? row.confidence : merge.confidence;
  const kind = row.historical ? row.kind : merge.kind ?? row.kind;
  const origin = row.historical ? row.origin : merge.origin ?? row.origin;
  const { receiptIds, added } = attachReceipts(db, scope, id, evidence, nowMs, checkReplay);
  const changed = added !== 0 || confidence !== row.confidence || kind !== row.kind || origin !== row.origin;
  const revision = row.revision + Number(changed);
  db.prepare(`UPDATE cairn_memories SET revision = ?, updated_at_us = ?,
    body = json_set(body, '$.confidence', ?, '$.kind', ?, '$.origin', ?) WHERE ${LIVE_SCOPE} AND id = ?`)
    .run(revision, updatedAtUs, confidence, kind, origin, ...scopeKey(scope), id);
  return /** @satisfies {Awaited<ReturnType<MemoryStore["touchDuplicate"]>>} */ ({
    outcome: changed ? "changed" : "touched", revision, receiptIds,
  });
}

/** @param {Port} port @param {SessionHasher} hashSession
 * @param {ReturnType<typeof import("./index-revisions.mjs").createIndexRevisions>} index
 * @param {import("./inspect.mjs").ReceiptReadSafety} receiptReadSafety
 * @param {ReturnType<typeof import("./placement-visibility.mjs").createTitleScrubber>} [scrubTitles]
 * @param {ReturnType<typeof import("./document-cards.mjs").createDocumentCards>["purgeErasedMemory"]} [purgeCardSources]
 * @param {ReturnType<typeof import("./document-card-visibility.mjs").createCardVisibility>["recordReceiptWithdrawals"]} [recordReceiptWithdrawals]
 * @param {(db: Connection, owner: string) => void} [eraseWithheldSourceVectors]
 * @returns {MemoryStore}
 */
export function createMemoryStore(port, hashSession, index, receiptReadSafety, scrubTitles, purgeCardSources, recordReceiptWithdrawals,
  eraseWithheldSourceVectors) {
  /** @param {Tx} tx @param {Scope} scope @param {string} id */
  function liveRow(tx, scope, id) {
    return port(tx, scope?.owner, {}, db => {
      validateId(id);
      return readEntry(db, scope, id)?.row ?? null;
    });
  }

  return {
    indexRevision: index.indexRevision,
    committedIndexRevision: index.committedIndexRevision,

    findDuplicates(tx, scope, input, options) {
      return port(tx, scope?.owner, {}, db => {
        if (!options || !Number.isFinite(options.nearDistance) || options.nearDistance < 0 ||
            (options.excludeId !== undefined && typeof options.excludeId !== "string")) invalidInput();
        const batch = validateBatch(input);
        return duplicateMatches(db, scope, batch, scopedSuppression(db, scope, hashSession), options.excludeId, null);
      });
    },

    readWritePolicy(tx, scope, input, source, mode, editId) {
      return port(tx, scope?.owner, {}, db => readWritePolicy(db, scope, input, source, mode, hashSession, editId));
    },

    insert(tx, scope, row, receipts, nowMs) {
      return port(tx, scope?.owner, { write: true }, db => {
        const content = encodeContent(row);
        const evidence = copyReceipts(receipts);
        if (evidence.length && scopedSuppression(db, scope, hashSession).blocksReceipts(evidence)) {
          throw new CoreError("suppressed");
        }
        const inserted = insertMemory(db, scope, { ...content, createdAtMs: row.createdAtMs ?? undefined,
          sourceTimeMs: row.sourceTimeMs }, evidence, nowMs);
        recheckReceipts(db, scope.owner, evidence);
        index.markDirty(db, tx);
        return inserted;
      });
    },

    touchDuplicate(tx, scope, id, receipts, merge, nowMs, captureTime) {
      return port(tx, scope?.owner, { write: true }, db => {
        const result = touchDuplicate(db, scope, id, receipts, merge, nowMs, true, captureTime);
        recheckReceipts(db, scope.owner, receipts);
        index.markDirty(db, tx);
        return result;
      });
    },

    get: liveRow,

    receiptSourcesForForget(tx, scope, id) {
      return port(tx, scope?.owner, { write: true, pauseLock: true }, db => {
        validateId(id);
        const withdrawn = readEntry(db, scope, id)?.withdrawnRawSpans ?? [];
        return [...receiptSourceAddresses(db, scope, id, hashSession),
          ...withdrawn.map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId,
            sessionKeyHash: hashSession(scope, client, sessionId), messageKey: messageId }))];
      });
    },

    async readRevision(tx, scope, id) {
      const row = await liveRow(tx, scope, id);
      return row && { revision: row.revision, textHash: row.textHash };
    },

    replaceContent(tx, scope, id, expectedRevision, next, receipts, nowMs) {
      return port(tx, scope?.owner, { write: true }, db => {
        const { body, textHash, legacyHash } = encodeContent(next);
        const { updatedAtUs } = writeTime(nowMs);
        const evidence = receipts === null ? null : copyReceipts(receipts);
        validateId(id);
        if (!Number.isInteger(expectedRevision)) invalidInput();
        const entry = readEntry(db, scope, id);
        if (!entry) throw new CoreError("memory_not_found");
        const { row } = entry;
        if (row.revision !== expectedRevision) throw new CoreError("revision_conflict");
        if (row.historical) throw new CoreError("memory_historical");
        if (row.textHash === textHash) return { outcome: "unchanged", revision: row.revision };

        const policy = scopedSuppression(db, scope, hashSession);
        // Replacement collision checks also consider stored legacy digests.
        const candidates = exactCandidates(db, scope, true)(textHash, legacyHash);
        if (candidates.some(other => other.row.id !== id && !policy.hides(other))) throw new CoreError("memory_conflict");
        // The rules about the old text hide the pages of this memory only while it still has that text.
        index.settleHiding(db, tx);
        const revision = row.revision + 1;
        const textVersions = recordTextReplacement(db, tx, entry, policy.facts);
        const withdrawnRawSpans = evidence === null ? entry.withdrawnRawSpans : undefined;
        db.prepare(`UPDATE cairn_memories SET revision = ?, updated_at_us = ?, text_hash = ?, legacy_hash = ?, body = ?
          WHERE ${LIVE_SCOPE} AND id = ?`)
          .run(revision, updatedAtUs, textHash, legacyHash,
            JSON.stringify({ ...body, textVersions, withdrawnRawSpans }), ...scopeKey(scope), id);
        clearProceduralTag(db, scope, id);
        if (evidence !== null) {
          recordReceiptWithdrawals?.(db, scope, id);
          clearReceipts(db, scope, id);
          attachReceipts(db, scope, id, evidence, nowMs);
          recheckReceipts(db, scope.owner, evidence);
        }
        // The rule for the old text can hide older cards. Check them here, so that the next saved turn does not.
        if (!readCardVectorCheck(db, scope.owner)?.done) eraseWithheldSourceVectors?.(db, scope.owner);
        index.markDirty(db, tx);
        return { outcome: "changed", revision };
      });
    },

    erase(tx, callerScope, id) {
      return port(tx, callerScope?.owner, { write: true }, db => {
        const scope = { owner: tx.owner, namespace: callerScope.namespace };
        validateId(id);
        const entry = readEntry(db, scope, id);
        if (!entry) return false;
        purgeCardSources?.(db, tx, scope, id);
        db.prepare(`UPDATE cairn_memories
          SET deleted = 1, body = NULL, text_hash = NULL, legacy_hash = NULL, revision = revision + 1
          WHERE ${LIVE_SCOPE} AND id = ?`).run(...scopeKey(scope), id);
        // Memory IDs are allocated as UUIDs or preserved from the legacy global primary key.
        eraseContextDocuments(db, scopeKey(scope)[1], id);
        suppressReceiptSources(db, scope, id, entry.row.text);
        scrubTitles?.(db, scope);
        deleteProceduralTag(db, scope, id);
        clearReceipts(db, scope, id);
        eraseWithheldSourceVectors?.(db, scope.owner);
        index.markDirty(db, tx);
        return true;
      });
    },

    exportPage(tx, scope, { cursor, limit }) {
      return readMaskedProjection(maskedRead => port(tx, scope?.owner, {}, db => {
        if (!Number.isSafeInteger(limit) || limit < 1) invalidInput();
        const key = cursor === null ? null : decodeCursor(cursor);
        const bounds = key && key.time <= maxSqlInteger ? [key.time, key.id] : [];
        const policy = scopedSuppression(db, scope, hashSession);
        const rows = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM cairn_memories WHERE ${LIVE_SCOPE}
          ${bounds.length ? "AND (updated_at_us, id) < (?, ?)" : ""} ORDER BY updated_at_us DESC, id DESC`);
        /** @type {Entry["row"][]} */
        const items = [];
        let nextCursor = null;
        for (const record of receiptReadSafety.deliveryRows(db, scope, policy, rows.iterate(...scopeKey(scope), ...bounds), row => String(row.id))) {
          const entry = decodeEntry(scope, record);
          if (policy.hides(entry) || receiptReadSafety.deliveryHidden(db, scope, policy, entry.row.id, maskedRead)) continue;
          if (items.length === limit) {
            const last = items[items.length - 1];
            nextCursor = encodeCursor(last.updatedAtUs, last.id);
            break;
          }
          items.push(entry.row);
        }
        return { items, nextCursor };
      }));
    },
  };
}
