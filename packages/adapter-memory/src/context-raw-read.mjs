import { compareUtf8, rankScores, scoreBM25, termFrequencies, tokenizeT1 } from "@cairn-ink/core";
import { currentMemoryReceipts } from "./context-read.mjs";
import { rawId } from "./raw.mjs";
import { receiptAddressKey, sourceDenied } from "./receipt-read-safety.mjs";

/** @import { ContextEvidenceRow, ContextMemoryRef, ContextRawReadStore, ContextRawTurn, ContextReadSet, ContextReadStore,
 * DocumentCardSourceMessage, Receipt, Scope } from "@cairn-ink/core/ports" */
/** @import { RawEntry, RawLineageOptions, RawReadRequest, QueueMaskCheck, SourceMaskCheck } from "./raw.mjs" */
/** @import { StoredReceipt } from "./receipt-read-safety.mjs" */
/** @import { State } from "./unit-of-work.mjs" */
/** @typedef {Extract<ContextEvidenceRow, { type: "memory" }>["receipts"][number]} QualifiedReceipt */
/** @typedef {ReturnType<typeof import("./raw.mjs").createRawPorts>} Archive */

const MAX_INVENTORY = 4096;
const MAX_RECEIPT_SCAN = 16_384;
const MAX_TEXT_UNITS = 4 * 1024 * 1024;
const MAX_CAPTURE_LINKS = 1024;
const encoder = new TextEncoder();

/** @param {RawEntry} row */
const conversation = ({ client, sessionId }) => JSON.stringify([client, sessionId]);

/** @param {Scope} scope @param {RawEntry} row @returns {Promise<ContextRawTurn>} */
async function rawTurn(scope, row) {
  const { role, messageId, occurredAtMs, content } = row;
  const turn = { scope, conversationId: conversation(row), messageId, role, occurredAtMs,
    ranges: [{ start: 0, text: content }] };
  const value = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(turn)));
  const witness = Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");
  return { ...turn, witness };
}

/** @param {Scope} scope @param {Pick<Receipt, "client" | "sessionId" | "messageId">} source */
const sourceSlot = ({ namespace }, { client, sessionId, messageId }) => JSON.stringify([namespace, client, sessionId, messageId]);

/** @param {State} state @param {ContextMemoryRef} ref @param {StoredReceipt} receipt @param {RawEntry} raw */
function exactLineage(state, { scope, id }, receipt, raw) {
  if (!receipt.captureEventId) return false;
  const claim = state.claims.get(JSON.stringify([receipt.client, receipt.captureEventId]));
  if (claim?.status !== "finished" || claim.key.scope.namespace !== scope.namespace ||
      claim.key.sessionId !== receipt.sessionId || !claim.result.memories.some(memory => memory.id === id)) return false;
  const admitted = claim.messages?.find(message => message.id === receipt.messageId);
  return Boolean(admitted?.content && admitted.content === raw.content && admitted.role === raw.role && raw.role === receipt.role);
}

/** @param {State} state @param {Scope} scope @param {string} memoryId @param {Receipt} receipt @param {RawEntry} row */
export function exactReceiptTurn(state, scope, memoryId, receipt, row) {
  if (row.role !== receipt.role || !row.content) return false;
  const captures = [];
  for (const capture of state.claims.values()) {
    const { key } = capture;
    if (capture.status !== "finished" || key.scope.owner !== scope.owner || key.scope.namespace !== scope.namespace ||
        key.client !== receipt.client || key.sessionId !== receipt.sessionId) continue;
    captures.push({ eventKey: JSON.stringify(key.eventId), capture });
  }
  // The scoped capture lookup visits the encoded event keys in byte order.
  captures.sort((a, b) => compareUtf8(a.eventKey, b.eventKey));
  for (const { capture } of captures.slice(0, MAX_CAPTURE_LINKS)) {
    if (!capture.messages) continue;
    if (!capture.result.memories.some(memory => memory.id === memoryId)) continue;
    const admitted = capture.messages.find(message => message.id === receipt.messageId);
    if (admitted?.content === row.content && admitted.role === row.role) return true;
  }
  return false;
}

/** @param {State} state @param {Pick<ContextReadSet, "owner" | "namespaces">} readSet
 * @param {Set<string> | undefined} candidates @param {() => boolean} expired */
function receiptLinks(state, readSet, candidates, expired) {
  /** @type {Map<string, { ref: ContextMemoryRef, receipt: StoredReceipt }[]>} */
  const links = new Map();
  let scanned = 0;
  for (const namespace of readSet.namespaces) {
    const scope = { owner: readSet.owner, namespace };
    for (const { row, receipts } of state.rows.get(namespace)?.values() ?? []) {
      scanned += 1 + receipts.length;
      if (scanned > MAX_RECEIPT_SCAN || expired()) return null;
      for (const receipt of receipts) {
        const slot = sourceSlot(scope, receipt);
        if (candidates && !candidates.has(slot)) continue;
        const matches = links.get(slot) ?? [];
        matches.push({ ref: { type: "memory", scope, id: row.id, revision: row.revision }, receipt });
        links.set(slot, matches);
      }
    }
  }
  return links;
}

/** @param {State} state @param {NonNullable<ReturnType<typeof receiptLinks>>} links
 * @param {Archive["sourceLineageVisible"]} sourceLineageVisible
 * @param {(ref: ContextMemoryRef, options?: { queueMaskCheck: QueueMaskCheck, receiptId: string }) => Promise<readonly QualifiedReceipt[]>} readQualified
 * @param {(ref: ContextMemoryRef, receipt: StoredReceipt) => boolean} [retainsAddress]
 * @param {RawLineageOptions} [options] */
function checkLineage(state, links, sourceLineageVisible, readQualified, retainsAddress, options) {
  /** @type {Map<string, readonly QualifiedReceipt[]>} */
  const qualified = new Map();
  /** @param {Scope} scope @param {RawEntry} row @param {QueueMaskCheck} [queueMaskCheck] */
  return async (scope, row, queueMaskCheck) => {
    if (!row.content ||
        sourceDenied(state, scope.namespace, row, true) ||
        !await sourceLineageVisible(state, scope, row, { ...options, queueMaskCheck })) return false;
    // A possible receipt link must still point to a qualified current Memory.
    // Missing ancestry is a denial.
    for (const { ref, receipt } of links.get(sourceSlot(scope, row)) ?? []) {
      if (!receipt.id) {
        if (!retainsAddress || !exactLineage(state, ref, receipt, row) || !retainsAddress(ref, receipt)) return false;
        continue;
      }
      if (!exactLineage(state, ref, receipt, row)) return false;
      const key = JSON.stringify([ref.scope.namespace, ref.id]);
      let receipts = queueMaskCheck ? undefined : qualified.get(key);
      if (!receipts) {
        receipts = await readQualified(ref, queueMaskCheck && { queueMaskCheck, receiptId: receipt.id });
        if (!queueMaskCheck) qualified.set(key, receipts);
      }
      if (!receipts.some(source => source.id === receipt.id)) return false;
    }
    return true;
  };
}

/** @param {State} state @param {Scope} scope
 * @param {DocumentCardSourceMessage} source @param {boolean} hasRow */
function addressMarkersWithhold(state, scope, source, hasRow) {
  if (state.rawConflicts.has(rawId(scope, source, source.messageId))) return true;
  const { namespace } = scope;
  if (!state.cardReceiptWithdrawals.size ||
      !state.cardReceiptWithdrawals.has(receiptAddressKey(namespace, source))) return false;
  if (!hasRow) return true;
  for (const { receipts } of state.rows.get(namespace)?.values() ?? []) {
    if (receipts.some(receipt => receipt.client === source.client && receipt.sessionId === source.sessionId &&
        receipt.messageId === source.messageId)) return false;
  }
  return true;
}

/** @param {State} state @param {Scope} scope @param {RawEntry} row */
function markersWithhold(state, scope, row) {
  return addressMarkersWithhold(state, scope, row, true);
}

/** @param {Archive} archive
 * @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts
 * @param {Parameters<typeof currentMemoryReceipts>[3]} receiptReadSafety */
export function createCardRawSourceChecks({ findVisibleSource, findOriginalSource, sourceLineageVisible, lineageRootAddresses, appliedRows,
  retainedCardMask },
  matchFacts, receiptReadSafety) {
  /** @param {State} state @param {Scope} scope @param {RawEntry} row @param {QueueMaskCheck} [queueMaskCheck] */
  async function lineageVisible(state, scope, row, queueMaskCheck) {
    const links = receiptLinks(state, { owner: scope.owner, namespaces: [scope.namespace] },
      new Set([sourceSlot(scope, row)]), () => false);
    if (!links) return false;
    const policy = matchFacts(state.facts, scope, state.forgottenSources);
    const current = checkLineage(state, links, sourceLineageVisible,
      (ref, options) => currentMemoryReceipts(state, ref, policy, options
        ? (state, scope, receipt, key, policy) => receiptReadSafety(state, scope, receipt, key, policy,
          { queueMaskCheck: receipt.id === options.receiptId ? options.queueMaskCheck : () => {} })
        : receiptReadSafety),
      ({ id, revision }, receipt) => {
        const entry = state.rows.get(scope.namespace)?.get(id);
        return entry?.row.revision === revision && !entry.row.historical && !policy.hides(entry) &&
          entry.receipts.some(source => source.client === receipt.client && source.sessionId === receipt.sessionId &&
            source.messageId === receipt.messageId && source.captureEventId === receipt.captureEventId);
      }, { cardRootWithheld: markersWithhold });
    return current(scope, row, queueMaskCheck);
  }

  /** @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source
   * @param {{ masksOnly?: boolean }} [options] */
  async function sourceVisible(state, scope, source, { masksOnly = false } = {}) {
    /** @type {SourceMaskCheck[]} */
    const checks = [];
    /** @type {QueueMaskCheck} */
    const queueMaskCheck = check => { checks.push(check); };
    if (masksOnly) {
      return async () => {
        const outcome = await retainedCardMask(state, scope, source, MAX_RECEIPT_SCAN);
        return outcome === "clear" ? undefined : outcome === "masked" ? /** @type {const} */ ("masked-only") : outcome;
      };
    }
    const row = await findVisibleSource(state, scope, source, { queueMaskCheck });
    const qualified = !!row && !markersWithhold(state, scope, row) &&
      await lineageVisible(state, scope, row, queueMaskCheck) &&
      (await appliedRows(state, scope.owner, [row], queueMaskCheck)).length === 1;
    if (!qualified) return false;
    if (!checks.length) return qualified;
    return async () => {
      for (const check of checks) {
        const outcome = await check();
        if (outcome === "unavailable") return /** @type {const} */ ("unavailable");
        if (outcome === "masked") return /** @type {const} */ ("masked-only");
      }
    };
  }

  /** @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source */
  async function sentenceSourceMarked(state, scope, source) {
    if (addressMarkersWithhold(state, scope, source, true)) return true;
    // Marker discovery uses original visibility so it runs on both read lanes.
    const row = await findOriginalSource(state, scope, source);
    if (!row) return addressMarkersWithhold(state, scope, source, false);
    for await (const { target, source: root, hasRow } of lineageRootAddresses(state, scope, row)) {
      if (sourceDenied(state, target.namespace, root) || addressMarkersWithhold(state, target, root, hasRow)) return true;
    }
    return false;
  }
  return { sourceVisible, lineageVisible, sentenceSourceMarked };
}

/** @param {Archive} archive */
export function createContextRawEvidence({ findVisibleSource }) {
  /** @param {State} state @param {RawReadRequest} request @param {(ContextEvidenceRow | null)[]} rows */
  return function evidence(state, request, rows) {
    return Promise.all(rows.map(async row => {
      if (row?.type !== "memory" || row.sourceAccess !== "available") return row;
      const { scope, id } = row.ref;
      const stored = state.rows.get(scope.namespace)?.get(id)?.receipts;
      const receipts = await Promise.all(row.receipts.map(async receipt => {
        // Only enrich a receipt already qualified by the evidence store.
        const slot = sourceSlot(scope, receipt);
        const source = stored?.find(source => source.id === receipt.id && sourceSlot(scope, source) === slot);
        if (!source?.captureEventId) return receipt;
        const visible = await findVisibleSource(state, scope, receipt, { request });
        if (!visible || !exactLineage(state, row.ref, source, visible)) return receipt;
        return { ...receipt, rawTurns: [{ scope, conversationId: conversation(visible), messageId: visible.messageId }],
          ...(visible.occurredAtMs !== null && { sourceTimesMs: [visible.occurredAtMs] }) };
      }));
      return { ...row, receipts };
    }));
  };
}

/** @param {ReturnType<typeof import("./unit-of-work.mjs").createUnitOfWork>} work
 * @param {Archive} archive @param {ContextReadStore} store
 * @param {Parameters<typeof createCardRawSourceChecks>[1]} matchFacts
 * @param {Parameters<typeof createCardRawSourceChecks>[2]} receiptReadSafety
 * @param {{ raw: boolean, amendmentLineage?: ReturnType<typeof createCardRawSourceChecks>["lineageVisible"] }} options
 * @returns {ContextReadStore} */
export function withContextRawRead({ port }, { createRawReadRequest, findVisibleSource, sourceLineageVisible, amendmentSource, appliedRows },
  store, matchFacts, receiptReadSafety,
  { raw: rawEnabled, amendmentLineage }) {
  /** @type {ContextReadStore} */
  const context = amendmentLineage ? {
    ...store,
    async documentCardAmendmentSource(tx, readSet, scope, { sourceMessage, quote }) {
      if (scope.owner !== readSet.owner || !readSet.namespaces.includes(scope.namespace)) return null;
      return port(tx, scope, false, state => amendmentSource(state, scope, sourceMessage, quote,
        async row => !markersWithhold(state, scope, row) && await amendmentLineage(state, scope, row)));
    },
  } : store;
  if (!rawEnabled) return context;

  /** @param {State} state @param {NonNullable<ReturnType<typeof receiptLinks>>} links @param {RawReadRequest} request */
  function currentLineage(state, links, request) {
    const readQualified = (/** @type {ContextMemoryRef} */ ref) =>
      currentMemoryReceipts(state, ref, matchFacts(state.facts, ref.scope),
        (state, scope, receipt, key, policy) => receiptReadSafety(state, scope, receipt, key, policy, { request }));
    return checkLineage(state, links, sourceLineageVisible, readQualified, undefined, { request });
  }
  /** @type {ContextRawReadStore} */
  const raw = {
    async search(tx, readSet, query, { limit, deadlineAtMs, signal }) {
      return port(tx, readSet, false, async state => {
        const request = createRawReadRequest(readSet.owner);
        const expired = () => signal?.aborted || performance.now() >= (deadlineAtMs ?? Infinity);
        /** @type {ReturnType<ContextRawReadStore["search"]> extends Promise<infer T> ? T : never} */
        const partial = { turns: [], coverage: "partial" };
        /** @type {ReturnType<typeof currentLineage> | undefined} */
        let current;
        /** @type {{ref: RawEntry["ref"], row: RawEntry, scope: Scope, tokens: ReturnType<typeof termFrequencies>}[]} */
        const documents = [];
        const df = new Map(), terms = tokenizeT1(query);
        let textUnits = 0, complete = true, totalLength = 0;
        /** @type {RawEntry[]} */
        const batch = [];
        async function appendVisible() {
          const shown = await appliedRows(state, readSet.owner, batch.splice(0), undefined, request);
          for (const { original, text } of shown) {
            if (expired()) return false;
            textUnits += text.length;
            if (documents.length >= MAX_INVENTORY || textUnits > MAX_TEXT_UNITS) return false;
            const row = { ...original, content: text };
            const scope = { owner: readSet.owner, namespace: row.ref.namespace };
            const tokens = termFrequencies(text);
            totalLength += tokens.length;
            for (const term of tokens.frequencies.keys()) df.set(term, (df.get(term) ?? 0) + 1);
            documents.push({ ref: row.ref, row, scope, tokens });
          }
          return true;
        }
        for (const row of state.rawRows.values()) {
          if (expired()) return partial;
          if (!readSet.namespaces.includes(row.ref.namespace)) continue;
          const scope = { owner: readSet.owner, namespace: row.ref.namespace };
          const visible = await findVisibleSource(state, scope, row, { request });
          if (!visible) continue;
          if (!current) {
            const links = receiptLinks(state, readSet, undefined, expired);
            if (!links) return partial;
            current = currentLineage(state, links, request);
          }
          if (!await current(scope, visible)) continue;
          batch.push(visible);
          if (batch.length >= 128 && !await appendVisible()) {
            complete = false;
            break;
          }
        }
        if (complete && batch.length) complete = await appendVisible();
        const ranked = [];
        for (const doc of documents) {
          if (expired()) return partial;
          const score = scoreBM25(terms, doc.tokens, { N: documents.length, totalLength, df });
          if (score !== null) ranked.push({ ...doc, score });
        }
        const rows = rankScores(ranked).slice(0, limit), matched = ranked.length;
        /** @type {ContextRawTurn[]} */
        const turns = [];
        for (const { row, scope } of rows) {
          if (expired()) break;
          turns.push(await rawTurn(scope, row));
        }
        return { turns, coverage: complete && turns.length === matched && !expired() ? "included" : "partial" };
      });
    },
    async revalidate(tx, readSet, turns) {
      return port(tx, readSet, false, async state => {
        const request = createRawReadRequest(readSet.owner);
        const requested = [];
        for (const turn of turns) {
          if (turn.scope.owner !== readSet.owner || !readSet.namespaces.includes(turn.scope.namespace)) return false;
          const session = JSON.parse(turn.conversationId);
          if (!Array.isArray(session) || session.length !== 2 || !session.every(value => typeof value === "string")) return false;
          const [client, sessionId] = session;
          const source = { client, sessionId, messageId: turn.messageId };
          requested.push({ turn, source, slot: sourceSlot(turn.scope, source) });
        }
        const links = receiptLinks(state, readSet, new Set(requested.map(({ slot }) => slot)), () => false);
        if (!links) return false;
        const current = currentLineage(state, links, request);
        const originals = [];
        for (const { turn, source } of requested) {
          const row = await findVisibleSource(state, turn.scope, source, { request });
          if (!row || !await current(turn.scope, row)) return false;
          originals.push(row);
        }
        const visible = await appliedRows(state, readSet.owner, originals, undefined, request);
        const byId = new Map(visible.map(({ original, text }) => [original.ref.id, { ...original, content: text }]));
        for (const [index, { turn }] of requested.entries()) {
          const row = byId.get(originals[index].ref.id);
          if (!row || JSON.stringify(await rawTurn(turn.scope, row)) !== JSON.stringify(turn)) return false;
        }
        return true;
      });
    },
  };
  return { ...context, raw };
}
