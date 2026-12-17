import { createCaptureDeadline } from "../capture/deadline.mjs";
import { emitDiagnostic } from "../capture/model-call.mjs";
import { CoreError } from "../errors.mjs";
import { plainExtractionSpec, validatePlainExtraction } from "../extraction/extraction.mjs";
import { reconcileLedgerQuantities } from "../ledger/index.mjs";
import { QUANTITY_TEXT_FIELDS } from "../ledger/quantities.mjs";
import { readReceiptNumbers, roundReceiptNumber } from "../ledger/receipt-numbers.mjs";
import { sha256Hex } from "../privacy/fingerprint.mjs";
import { forgetPassageMatcher, prepareMaskedShaRead } from "../privacy/legacy-passages.mjs";
import { hasMaskEvidence } from "../privacy/mask-evidence.mjs";
import { receiptExcerpt, maskMemoryText } from "../privacy/text.mjs";
import { createTextWithholding, prepareCardEvidence, prepareMaskedTextRead } from "../privacy/withholds.mjs";
import {
  buildDocumentCard, buildVerifyRequest, cardPassageTexts, checkChangeCandidates, detectCardAmendments, detectCardExcerpts,
  documentCardEmbeddingPayload, documentCardEmbeddingText, documentCardMemoryLinks, documentCardVisible, routeDocumentMessages,
} from "../routing/index.mjs";
import { redactDocumentText } from "../routing/redaction.mjs";
import { pauseResult } from "./pause.mjs";
import { validWriteEmbedding } from "./writes.mjs";

/** @import {CaptureKey, CaptureMessage, DocumentCardEmbedding, DocumentCardSession, FinishItem, FinishResult, ItemRef,
 * Receipt, Tx} from "../ports/index.d.ts" */
/** @import {ExtractedQuantity, LedgerReceipt} from "../ledger/index.mjs" */
/** @import {DocumentCardVisibilityInput} from "../routing/visibility.mjs" */
/** @typedef {import("./index.d.mts").MemoryServiceDeps} Deps */
/** @typedef {Map<string, DocumentCardEmbedding>} CardVectors */
/** @typedef {Map<string, NonNullable<FinishResult["cards"]>[number]>} WrittenCards */
/** @typedef {ReturnType<typeof validatePlainExtraction>["items"][number] & {quantities?: ExtractedQuantity[]}} ExtractedCandidate */
/** @typedef {Awaited<ReturnType<import("../ports/privacy.d.ts").FingerprintKeyProvider["userKey"]>>} FingerprintKey */
/** @typedef {{status: "failed", code: "fingerprint_key_mismatch"}} KeyMismatch */
/** @typedef {ReturnType<typeof import("./write-lock-retry.mjs").captureLockRetry>} CaptureWrite */
/**
 * @typedef {{
 *   key: CaptureKey,
 *   dispatchPreparation?: object,
 *   messages: CaptureMessage[],
 *   excludedSources: Set<string>,
 *   sourceKey: FingerprintKey | undefined,
 *   readSourcePassages: (tx: Tx, positions: number[]) => Promise<import("../ports/privacy.d.ts").SuppressionSnapshot["passages"]>,
 *   unchangedPositions: (tx: Tx, positions: number[]) => Promise<number[]>,
 *   selectWriteKey: (tx: Tx) => Promise<FingerprintKey>,
 *   filterSources: (tx: Tx | undefined, positions: number[], passages: import("../ports/privacy.d.ts").SuppressionSnapshot["passages"],
 *     writeKey: FingerprintKey, requested?: readonly number[]) => Promise<{allowed: number[], forModel: number[]}>,
 *   abandonKeyMismatch: (tx: Tx) => Promise<KeyMismatch>,
 *   readEligible: (tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[]) => Promise<number[]>,
 *   runAtGeneration: <T>(work: (tx: Tx) => Promise<T>, deadline?: CaptureDeadline) => Promise<T | null>,
 *   finish: (tx: Tx, items: readonly FinishItem[]) => Promise<FinishResult>,
 *   finishHook?: (tx: Tx, result: FinishResult, positions: readonly number[]) => Promise<void>,
 *   assertSendGeneration: (deadline?: CaptureDeadline) => Promise<void>,
 *   generation: number,
 *   signal: AbortSignal | undefined,
 *   writtenCards: WrittenCards | undefined,
 *   run: CaptureWrite,
 * }} CaptureContext
 */
/** @typedef {ReturnType<typeof import("../capture/deadline.mjs").createCaptureDeadline>} CaptureDeadline */

/** @param {number | null} time */
function utcDate(time) {
  if (time === null || Math.abs(time) > 8.64e15) return null;
  const date = new Date(time).toISOString().split("T")[0];
  return date.length === 10 ? date : null;
}

/** @param {CaptureKey} key @param {CaptureMessage} message */
function sourceReceipt({ client, sessionId }, { id: messageId, role, occurredAtMs, content }) {
  return { client, sessionId, messageId, role, occurredAtMs, excerpt: receiptExcerpt(content) };
}

/** @param {Receipt} left @param {Receipt} right */
const sameReceipt = (left, right) =>
  left.client === right.client && left.sessionId === right.sessionId &&
  left.messageId === right.messageId && left.role === right.role && left.occurredAtMs === right.occurredAtMs;

/** @param {CaptureKey["scope"]} scope @param {"memory" | "card"} type @param {string} id @returns {ItemRef} */
const ref = ({ namespace }, type, id) => ({ type, namespace, id });

/** @param {CaptureKey["scope"]} scope */
const readScope = ({ owner, namespace }) => ({ owner, namespaces: [namespace] });

/**
 * @param {Deps} deps
 * @param {<T>(signal: AbortSignal, pending: Promise<T>) => Promise<T>} untilAborted
 * @param {(signal: AbortSignal | undefined, deadline: CaptureDeadline) => {signal: AbortSignal, check(): void}} transportFor
 * @param {(signal: AbortSignal | undefined, deadline?: CaptureDeadline) => void} checkAbort
 */
export function captureDocumentSteps(deps, untilAborted, transportFor, checkAbort) {
  const { storage, config, model, embedder, clock, gate, diagnostics } = deps;
  const { capabilities, uow, suppressions, raw, hydrate, fence, pause, keys } = storage;
  const cards = capabilities.documentCards && config.documentCards?.enabled ? storage.documentCards : undefined;
  const skipExtraction = model === null;
  const ledger = !skipExtraction && capabilities.quantityLedger && config.quantityLedger?.enabled
    ? storage.quantityLedger : undefined;
  if (!cards && !ledger) return;
  const captureUnavailable = skipExtraction ? !cards || capabilities.fingerprintKey === true : embedder === null;
  /** @param {DocumentCardSession} session */
  const sessionKey = session => deps.documentCardSessionKey ? deps.documentCardSessionKey(session) : session.sessionId;

  /**
   * @template T
   * @param {{check(): void}} transport
   * @param {() => Promise<T>} refresh
   */
  async function awaitRefresh(transport, refresh) {
    transport.check();
    try { return await refresh(); }
    finally { transport.check(); }
  }

  /** @param {readonly CaptureMessage[]} messages */
  const extractionSpec = messages => plainExtractionSpec(messages, { quantities: true });

  /** @param {unknown} output @param {{sourceCount: number, itemLimit: number}} policy */
  function validateExtraction(output, policy) {
    const checked = validatePlainExtraction(output, policy, { quantities: true });
    for (let i = 0; i < checked.dropped.invalid_extraction_quantity; i++) {
      emitDiagnostic(diagnostics, "extract", "core_validation", "invalid_extraction_quantity");
    }
    return checked.items.map((item, index) => ({
      ...item, quantities: checked.quantities.filter(quantity => quantity.item === index),
    }));
  }

  /** @param {Tx} tx @param {CaptureKey} key @param {readonly CaptureMessage[]} messages @param {boolean} [beforeArchive] */
  async function screenReceipts(tx, key, messages, beforeArchive = false) {
    const withheld = suppressions.receiptWithheld?.bind(suppressions);
    if (!withheld) return messages;
    const allowed = await Promise.all(messages.map(async message => {
      const receipt = sourceReceipt(key, message);
      return receipt.excerpt !== "" && (beforeArchive
        ? await withheld(tx, key.scope, receipt, message)
        : await withheld(tx, key.scope, receipt)) === false;
    }));
    return messages.filter((_, index) => allowed[index]);
  }

  /**
   * @param {Tx} tx @param {CaptureKey["scope"]} scope
   * @param {{allOrigins?: boolean, card?: boolean, prepared?: object}} [options]
   * @returns {Promise<(texts: readonly string[], legacyTexts?: readonly string[]) => Promise<boolean>>}
   */
  async function readTextWithholding(tx, scope, { allOrigins = false, card = false, prepared } = {}) {
    const textFacts = (await suppressions.snapshot(tx, scope, {})).passages.map(({ fact }) => fact);
    const loadKeys = async () => ({
      fingerprintKey: capabilities.fingerprintKey
        ? await (keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(scope.owner)) : null,
      digesters: await keys.retainedDigesters?.(scope.owner),
    });
    /** @type {ReturnType<typeof loadKeys> | undefined} */
    let loadedKeys;
    const getKeys = () => loadedKeys ??= loadKeys();
    const original = await createTextWithholding(scope, textFacts, getKeys, allOrigins, prepared);
    const forgotten = forgetPassageMatcher(scope, textFacts);
    const withholds = forgotten
      ? async (/** @type {readonly string[]} */ texts, legacyTexts = texts) =>
        texts.some(forgotten) || await original(texts, legacyTexts)
      : original;
    if (!textFacts.some(hasMaskEvidence)) return withholds;
    const masked = await prepareMaskedTextRead(scope, textFacts, getKeys,
      { allOrigins: card || allOrigins, legacyPassages: !card });
    return async (texts, legacyTexts = texts) => {
      if (await withholds(texts, legacyTexts)) return true;
      const { outcome, plan } = await masked(texts, legacyTexts, card);
      return outcome !== "clear" || (card && prepareMaskedShaRead(scope, textFacts,
        { allOrigins: true, fingerprintKey: (await loadedKeys)?.fingerprintKey, plan })(legacyTexts) !== "clear");
    };
  }

  /** @param {{body: string, sentences: readonly {start: number, end: number}[]}} card */
  const sentenceTexts = ({ body, sentences }) => sentences.map(({ start, end }) => body.slice(start, end));

  /**
   * @param {Tx} tx @param {CaptureKey} key @param {readonly CaptureMessage[]} messages
   * @param {readonly FinishItem[]} items @param {FinishResult} result @param {CardVectors | undefined} vectors
   * @param {WeakMap<FinishItem["receipts"], ExtractedQuantity[]> | undefined} quantities
   * @param {Set<string> | undefined} screenedForEmbedding
   * @param {Set<string> | undefined} withheldEmbeddings
   * @param {WrittenCards | undefined} writtenCards
   * @param {object | undefined} prepared
   */
  async function write(tx, key, messages, items, result, vectors, quantities, screenedForEmbedding, withheldEmbeddings, writtenCards, prepared) {
    const { scope, client, sessionId } = key;
    const allowed = await screenReceipts(tx, key, messages);
    if (!allowed.length) return allowed;

    const suppressed = new Set(result.suppressedItems);
    const surviving = items.filter((_, index) => !suppressed.has(index));
    const mapped = suppressed.size === result.suppressedCount && surviving.length === result.memories.length;
    if (!mapped) emitDiagnostic(diagnostics, "extract", "core_finish", "capture_finish_mapping_unavailable");
    const ambiguous = new Set(mapped ? [] : surviving.flatMap(({ receipts }) => receipts.map(({ messageId }) => messageId)));
    const written = (mapped ? surviving : []).map(({ receipts }, index) => ({
      ...result.memories[index], receipts, quantities: quantities?.get(receipts),
    }));
    const canonicalSessionKey = cards && sessionKey({ client, sessionId });
    if (cards && canonicalSessionKey) {
      const cardSources = allowed.filter(({ id }) => !ambiguous.has(id) && (!embedder || screenedForEmbedding?.has(id)));
      const chosen = writtenCards ? cardSources
        : routeDocumentMessages(cardSources).chosen.map(({ position }) => cardSources[position]);
      /** @type {ReturnType<typeof readTextWithholding> | undefined} */
      let textWithholding;
      for (const message of chosen) {
        const { card } = await buildDocumentCard(message, { scope, client, canonicalSessionKey });
        if (!card) continue;
        // Whole-source and extracted-memory checks can miss an exact forget of the title or a sentence.
        const withholds = await (textWithholding ??= readTextWithholding(tx, scope, { card: true, prepared }));
        if (await withholds(cardPassageTexts(card), card.title ? [card.body, card.title] : [card.body])) continue;
        const sourceMessage = { client, sessionId, messageId: message.id };
        const sourceMemories = documentCardMemoryLinks(sourceMessage, written);
        // A card that passes the stored-state checks can still have its embedding withheld.
        const embeddingWithheld = withheldEmbeddings?.has(message.id);
        const embedding = embeddingWithheld ? undefined : vectors?.get(documentCardEmbeddingText(card));
        if (embedder && !embeddingWithheld && !embedding) throw new CoreError("embedding_failed");
        const record = {
          id: card.id, scope, origin: /** @type {const} */ ("router"), title: card.title, body: card.body,
          contentHash: "sha256:" + await sha256Hex(card.body), date: card.date, sourceMessage, sourceMemories,
          sentences: card.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })), stale: [],
        };
        const { status } = embedding ? await cards.put(tx, scope, record, embedding) : await cards.put(tx, scope, record);
        if (status === "inserted" || status === "replaced" || status === "unchanged") {
          writtenCards?.set(message.id, { id: card.id, status });
        }
        if (status === "unchanged" || status === "replaced") {
          await cards.linkMemories(tx, scope, card.id, sourceMemories);
        }
      }
    }
    if (ledger) {
      /** @type {ReturnType<typeof readTextWithholding> | undefined} */
      let textWithholding;
      const byMessage = new Map(allowed.map(message => [message.id, message]));
      const eligible = written.filter(({ quantities, receipts }) => quantities?.length &&
        receipts.every(receipt => {
          const message = byMessage.get(receipt.messageId);
          return message && sameReceipt(receipt, sourceReceipt(key, message));
        }));
      const refs = [...new Set(eligible.map(({ id }) => id))].map(id => ref(scope, "memory", id));
      const hydrated = refs.length ? await hydrate.hydrate(tx, readScope(scope), refs, "recall") : [];
      const byMemory = new Map(hydrated.filter(({ ref }) => ref.type === "memory" && ref.namespace === scope.namespace)
        .map(item => [item.ref.id, item]));
      for (const { id, receipts, quantities: extracted } of eligible) {
        if (!extracted) continue;
        const userReceipts = receipts.filter(({ role }) => role === "user");
        const recordValues = new Map(extracted.some(({ kind }) => kind === "record")
          ? userReceipts.map(({ messageId }) => [messageId, readReceiptNumbers(byMessage.get(messageId)?.content ?? "")])
          : []);
        const receiptValues = [...recordValues.values()];
        const quantities = extracted.filter(({ kind, value }) => {
          if (kind === "goal") return true;
          const rounded = roundReceiptNumber(value);
          if (receiptValues.some(values => values.has(rounded))) return true;
          emitDiagnostic(diagnostics, "extract", "core_validation", "ungrounded_extraction_quantity");
          return false;
        });
        if (!quantities.length || !userReceipts.length) continue;
        const unresolved = () => {
          for (const _ of quantities) emitDiagnostic(diagnostics, "extract", "core_finish", "ledger_receipt_unresolved");
        };
        const row = byMemory.get(id);
        if (row?.memory?.id !== id || row.memory.historical ||
            row.memory.scope.owner !== scope.owner || row.memory.scope.namespace !== scope.namespace) {
          unresolved();
          continue;
        }
        const sources = userReceipts.map(receipt => ({
          ...receipt, excerpt: receiptExcerpt(byMessage.get(receipt.messageId)?.content ?? ""),
        }));
        const ids = storage.capture.retainedReceiptIds
          ? await storage.capture.retainedReceiptIds(tx, scope, id, sources)
          : sources.map(receipt => {
            const ids = new Set(row.receipts?.filter(candidate => candidate.id && sameReceipt(candidate, receipt) &&
              (candidate.excerpt === undefined || candidate.excerpt === receipt.excerpt)).map(candidate => candidate.id));
            return ids.size === 1 ? [...ids][0] : undefined;
          });
        /** @type {LedgerReceipt[]} */
        const citedReceipts = [];
        for (const [index, { messageId, role, occurredAtMs }] of sources.entries()) {
          const receiptId = ids[index];
          if (!receiptId) break;
          citedReceipts.push({ receiptId, messageId, role, occurredAtMs, content: byMessage.get(messageId)?.content ?? "" });
        }
        if (citedReceipts.length !== sources.length) {
          unresolved();
          continue;
        }
        const captureTimeMs = clock.nowMs();
        const existingRows = await ledger.listForMemory(tx, scope, id);
        const rows = reconcileLedgerQuantities({
          memoryId: id, textHash: row.memory.textHash, captureTimeMs, quantities, citedReceipts, existingRows,
        }, recordValues);
        if (!rows.length) continue;
        const withholds = await (textWithholding ??= readTextWithholding(tx, scope));
        const permitted = [];
        for (const quantityRow of rows) {
          const original = QUANTITY_TEXT_FIELDS.map(field => quantityRow[field]);
          const masked = { ...quantityRow,
            measure: maskMemoryText(quantityRow.measure),
            unit: maskMemoryText(quantityRow.unit),
            category: maskMemoryText(quantityRow.category),
          };
          const changed = QUANTITY_TEXT_FIELDS.filter(field => masked[field] !== quantityRow[field]);
          if (await withholds([...original, ...changed.map(field => masked[field])])) {
            emitDiagnostic(diagnostics, "extract", "core_finish", "ledger_text_withheld");
          } else {
            permitted.push(masked);
          }
        }
        if (permitted.length) await ledger.put(tx, scope, permitted);
      }
    }
    return allowed;
  }

  /** @param {Tx} tx @param {CaptureKey["scope"]} scope @param {ItemRef} target
   * @param {DocumentCardVisibilityInput} [newCard] */
  async function visibleWithEvidence(tx, scope, target, newCard) {
    const inputs = await cards?.visibilityInputs?.(tx, scope, [target], { requireRaw: false, newCard });
    const input = inputs?.[0];
    return input?.card?.id === target.id && (await documentCardVisible({ ...input, requestedScope: scope })).visible;
  }

  /** @param {Tx} tx @param {CaptureKey["scope"]} scope @param {string} cardId */
  async function visible(tx, scope, cardId) {
    const target = ref(scope, "card", cardId);
    const shown = await fence.assertVisible(tx, readScope(scope), [target], "read");
    return shown.some(item => item.type === target.type && item.id === target.id && item.namespace === target.namespace) &&
      await visibleWithEvidence(tx, scope, target);
  }

  /**
   * @param {CaptureKey} key @param {readonly CaptureMessage[]} messages @param {number} generation
   * @param {(deadline?: CaptureDeadline) => Promise<void>} assertSendGeneration @param {AbortSignal | undefined} caller
   * @param {(tx: Tx, sources: readonly CaptureMessage[]) => Promise<boolean>} sourcesStillEligible
   * @param {CaptureWrite} run
   */
  async function amend(key, messages, generation, assertSendGeneration, caller, sourcesStillEligible, run) {
    if (!cards || !config.documentCards?.amendments || !model || !messages.some(({ role }) => role === "user")) return;
    const cardStore = cards;
    try {
      const { detectChanges, verifyChange } = model;
      if (typeof detectChanges !== "function" || typeof verifyChange !== "function") return;
      const { scope, client, sessionId } = key;
      const { owner } = scope;
      const timeoutMs = config.deadlines?.extract ?? 30_000;
      const dates = messages.map(({ occurredAtMs }) => utcDate(occurredAtMs)).filter(date => date !== null).sort();
      if (!dates.length) return;
      // A write-scoped key lookup must share the transaction that reads the withholding facts.
      const readOnly = !capabilities.fingerprintKey || !keys.userKeyForWrite;
      /** @param {Tx} tx */
      async function readEarlier(tx) {
        const eligible = [];
        /** @type {ReturnType<typeof readTextWithholding> | undefined} */
        let textWithholding;
        for (const card of await cardStore.list(tx, scope)) {
          const source = card.sourceMessage;
          if (!source || (source.client === client && source.sessionId === sessionId)) continue;
          const date = utcDate(card.date);
          if (date === null || date > dates[0] || !await visible(tx, scope, card.id)) continue;
          const withholds = await (textWithholding ??= readTextWithholding(tx, scope, { allOrigins: true, card: true }));
          if (await withholds([card.body, ...sentenceTexts(card), ...detectCardExcerpts(card)])) continue;
          eligible.push({ ...card, date });
        }
        return eligible;
      }
      checkAbort(caller);
      const earlier = readOnly ? await uow.run(owner, { readOnly }, readEarlier) : await run({ readOnly }, readEarlier);
      const byCard = new Map(earlier.map(card => [card.id, card]));
      const byMessage = new Map(messages.map(message => [message.id, message]));
      /** @type {CaptureMessage[]} */
      let sentMessages = [];
      /** @type {Parameters<typeof checkChangeCandidates>[0]["listedCards"]} */
      let listedCards = [];
      let detectionInvalidated = false;

      /** @param {Tx} tx */
      async function detectionEligible(tx) {
        if (detectionInvalidated || !sentMessages.length || !listedCards.length) return false;
        if (!await sourcesStillEligible(tx, sentMessages) ||
            (capabilities.rawArchive && await raw?.archiveAllowed(tx, key) !== true) ||
            (await screenReceipts(tx, key, sentMessages)).length !== sentMessages.length) {
          detectionInvalidated = true;
          return false;
        }
        const withholds = await readTextWithholding(tx, scope, { allOrigins: true, card: true });
        for (const { id, date, sourceMessage } of listedCards) {
          const card = await cards?.get(tx, scope, id);
          if (!card?.sourceMessage || card.contentHash !== byCard.get(id)?.contentHash || utcDate(card.date) !== date ||
              card.sourceMessage.client !== sourceMessage.client || card.sourceMessage.sessionId !== sourceMessage.sessionId ||
              card.sourceMessage.messageId !== sourceMessage.messageId ||
              !await visible(tx, scope, id) ||
              await withholds([card.body, ...sentenceTexts(card), ...detectCardExcerpts(card)])) {
            detectionInvalidated = true;
            return false;
          }
        }
        return true;
      }

      /** @param {Tx} tx */
      async function refreshDetection(tx) {
        const state = pauseResult(await pause.get(tx, owner));
        if (state.paused || state.generation !== generation) throw new CoreError("capture_paused");
        return detectionEligible(tx);
      }

      /**
       * @template T
       * @param {AbortSignal | undefined} deadline
       * @param {(signal: AbortSignal) => Promise<T>} send
       * @param {{eligible: (deadline: CaptureDeadline) => Promise<boolean>, skip: () => T}} refresh
       */
      async function guarded(deadline, send, refresh) {
        const signal = AbortSignal.any([...(caller ? [caller] : []), ...(deadline ? [deadline] : [])]);
        const refreshDeadline = createCaptureDeadline(timeoutMs, clock);
        const transport = transportFor(caller, refreshDeadline);

        async function stillEligible() {
          const check = () => {
            if (deadline?.aborted) throw new CoreError("model_timeout");
            transport.check();
          };
          return awaitRefresh({ check }, () => refresh.eligible(refreshDeadline));
        }

        signal.throwIfAborted();
        await gate.assertOpen(owner, "pre-send");
        await assertSendGeneration(refreshDeadline);
        signal.throwIfAborted();
        if (!await stillEligible()) return refresh.skip();
        await gate.assertOpen(owner, "dispatch");
        let result;
        try {
          signal.throwIfAborted();
          // A deletion can commit while the dispatch gate is pending.
          if (!await stillEligible()) return refresh.skip();
          signal.throwIfAborted();
          result = await untilAborted(signal, send(signal));
        } finally {
          await gate.assertOpen(owner, "post-send");
        }
        return await stillEligible() ? result : refresh.skip();
      }

      const capture = { scope, client, sessionId, date: dates[0], messages };
      /** @type {readonly unknown[]} */
      let changes = [];
      /** @type {ReturnType<typeof checkChangeCandidates>["candidates"] | undefined} */
      let candidates;
      /** @type {{cardId: string, message: CaptureMessage} | undefined} */
      let target;
      const { amendments, counters } = await detectCardAmendments({
        capture, cards: earlier,
        limits: { timeoutMs },
        onDetectInputs(turns, listed) {
          const included = new Set(turns.map(({ id }) => id));
          sentMessages = messages.filter(({ id }) => included.has(id));
          listedCards = listed;
        },
        async canVerify(id, source) {
          const message = byMessage.get(source.messageId);
          if (!message) return false;
          target = { cardId: id, message };
          return true;
        },
        model: {
          countTokens: model.countTokens.bind(model),
          detectChanges: async (request, options) => {
            const result = await guarded(options?.signal, signal => detectChanges.call(model, request, { signal }), {
              eligible: deadline => run({ pauseLock: true }, refreshDetection, { deadline }),
              skip: () => {
                emitDiagnostic(diagnostics, "amendment", "core_call", "verify_skipped_ineligible");
                return { changes: [] };
              },
            });
            if (!Array.isArray(result?.changes) || !result.changes.length) return result;
            // Keep generated values out of verify request construction and token counting.
            // The dispatch guard below repeats the check on the actual wire spellings.
            const detected = structuredClone(result);
            const allowed = await run({ pauseLock: true }, async tx => {
              if (!await refreshDetection(tx)) return [];
              const withholds = await readTextWithholding(tx, scope, { allOrigins: true, card: true });
              const kept = [];
              for (const change of detected.changes) {
                const [candidate] = checkChangeCandidates({
                  changes: [change], listedCards, captureMessages: messages, captureSession: capture,
                }).candidates;
                if (!candidate || !await withholds([change.new_value, candidate.newValue, candidate.quote])) kept.push(change);
              }
              return kept;
            });
            changes = allowed;
            return { ...detected, changes: allowed };
          },
          verifyChange(request, options) {
            const selected = target;
            target = undefined;
            const card = selected && byCard.get(selected.cardId);
            // Match the validated fields to the wire request so multiline text needs no parsing.
            candidates ??= checkChangeCandidates({
              changes, listedCards, captureMessages: messages, captureSession: capture,
            }).candidates;
            const texts = candidates.filter(candidate => candidate.card.id === selected?.cardId &&
              candidate.sourceMessage.messageId === selected.message.id &&
              buildVerifyRequest({ ...candidate, sessionDate: capture.date }).input === request.input)
              .flatMap(({ quote, newValue }) => [quote, newValue]);
            return guarded(options?.signal, signal => verifyChange.call(model, request, { signal }), {
              eligible: deadline => run({ pauseLock: true }, async tx => {
                if (!card || !texts.length || !await refreshDetection(tx)) return false;
                const withholds = await readTextWithholding(tx, scope, { allOrigins: true, card: true });
                return !await withholds([card.body, ...sentenceTexts(card), ...texts]);
              }, { deadline }),
              skip: () => {
                emitDiagnostic(diagnostics, "amendment", "core_call", "verify_skipped_ineligible");
                return { applies: false, line: "" };
              },
            });
          },
        },
      });
      for (const [reason, count] of Object.entries(counters)) {
        if (count && /(?:failed|timeout|malformed_output|token_count_unavailable|skipped_ineligible)$/u.test(reason)) {
          emitDiagnostic(diagnostics, "amendment", "core_call", reason);
        }
      }
      if (amendments.length) {
        try {
          await run({ pauseLock: true }, async tx => {
            const state = pauseResult(await pause.get(tx, owner));
            if (state.paused || state.generation !== generation || caller?.aborted) return;
            if (!await detectionEligible(tx)) {
              emitDiagnostic(diagnostics, "amendment", "core_finish", "verify_skipped_ineligible");
              return;
            }
            const withholds = await readTextWithholding(tx, scope, { allOrigins: true, card: true });
            let publishing = false;
            for (const { cardId, amendment } of amendments) {
              const card = byCard.get(cardId);
              if (!card || await withholds([card.body, ...sentenceTexts(card), amendment.quote, amendment.sentence])) {
                emitDiagnostic(diagnostics, "amendment", "core_finish", "amendment_text_withheld");
                continue;
              }
              if (!publishing) checkAbort(caller);
              publishing = true;
              await cards.amend(tx, scope, cardId, amendment);
            }
          });
        } catch {
          emitDiagnostic(diagnostics, "amendment", "core_finish", "amend_failed");
        }
      }
    } catch {
      emitDiagnostic(diagnostics, "amendment", "core_call", "amendment_failed");
    }
  }

  /** @param {CaptureContext} context */
  function forCapture(context) {
    const { key, messages, excludedSources, sourceKey, readSourcePassages, unchangedPositions, selectWriteKey,
      filterSources, abandonKeyMismatch, readEligible, runAtGeneration, finish, finishHook, assertSendGeneration, generation,
      signal, writtenCards, run } = context;
    const { capture } = storage;
    const archive = capabilities.rawArchive ? raw : undefined;
    // Candidate preparation and embedding preserve the receipts array through finish.
    /** @type {WeakMap<FinishItem["receipts"], ExtractedQuantity[]> | undefined} */
    const quantities = ledger ? new WeakMap() : undefined;
    /** @type {Set<string> | undefined} */
    let screenedForEmbedding;
    /** @type {Set<string> | undefined} */
    let withheldEmbeddings;
    /** @type {CardVectors | undefined} */
    let vectors;
    /** @type {readonly CaptureMessage[] | undefined} */
    let finishedMessages;
    /** @type {object | undefined} */
    let preparedCards;

    /** @param {ExtractedCandidate[]} candidates @param {({item: Pick<FinishItem, "receipts">} | null)[]} prepared
     * @param {FinishItem[]} survivors */
    function trackQuantities(candidates, prepared, survivors) {
      if (!quantities) return;
      const kept = new Set(survivors.map(item => item.receipts));
      for (const [index, candidate] of candidates.entries()) {
        const receipts = prepared[index]?.item.receipts;
        if (receipts && kept.has(receipts) && candidate.quantities?.length) quantities.set(receipts, candidate.quantities);
      }
    }

    /** @param {Tx} tx @param {number[]} positions @param {number[]} [finishPositions] */
    async function currentSources(tx, positions, finishPositions) {
      const passages = await readSourcePassages(tx, positions);
      const writeKey = capabilities.fingerprintKey && passages.length ? await selectWriteKey(tx) : null;
      if (capabilities.fingerprintKey && passages.length && sourceKey !== undefined && writeKey?.id !== sourceKey?.id) {
        return null;
      }
      if (finishPositions) return filterSources(undefined, positions, passages, writeKey, finishPositions);
      return filterSources(tx, positions, passages, writeKey);
    }

    /** @param {number[]} positions */
    const allowedMessages = positions => positions.map(position => messages[position]).filter(({ id }) => !excludedSources.has(id));

    /** @param {Tx} tx @param {number[]} positions */
    async function screenEmbeddingSources(tx, positions) {
      const eligible = new Set(await readEligible(tx, key, messages));
      // Erasure can blank a stored slot while the runner still holds the admitted copy.
      const unchanged = await unchangedPositions(tx, positions.filter(position => eligible.has(position)));
      if (!unchanged.length) return [];
      const allowed = await currentSources(tx, unchanged);
      if (allowed === null) return abandonKeyMismatch(tx);
      if (allowed.allowed.length) await capture.assertEligible(tx, key, allowed.allowed);
      if (archive && await archive.archiveAllowed(tx, key) !== true) return [];
      return screenReceipts(tx, key, allowedMessages(allowed.forModel), !!archive);
    }

    /** @param {CaptureDeadline} deadline @param {number[]} positions */
    async function embed(deadline, positions) {
      if (!cards || !embedder) return;
      const transport = transportFor(signal, deadline);
      const screened = await awaitRefresh(transport, () => runAtGeneration(tx => screenEmbeddingSources(tx, positions), deadline));
      if (screened === null) return /** @type {const} */ ({ status: "paused" });
      if ("status" in screened) return screened;
      // Keep the router's input independent of the send-time payload checks.
      screenedForEmbedding = new Set(screened.map(({ id }) => id));

      const { scope, client, sessionId } = key;
      const canonicalSessionKey = sessionKey(key);
      if (!canonicalSessionKey) return;
      // Precompute vectors for all potential cards. The finish may route a different subset.
      /** @type {{message: CaptureMessage, card: import("../routing/index.mjs").DocumentCard}[]} */
      const candidates = [];
      for (const message of screened) {
        const { card } = await buildDocumentCard(message, { scope, client, canonicalSessionKey });
        if (!card || (!writtenCards && card.body.length < 200 && (redactDocumentText(message.content)?.length ?? 0) < 200)) continue;
        candidates.push({ message, card });
      }
      if (!candidates.length) return;

      const { owner } = scope;
      await gate.assertOpen(owner, "pre-send");
      await assertSendGeneration(deadline);
      /** @param {typeof candidates} batch
       * @returns {Promise<{survivors: typeof candidates, texts: string[]} | {status: "paused"} | KeyMismatch>}
       */
      const refreshEmbeddings = async (batch) => {
        const survivors = await awaitRefresh(transport, () => runAtGeneration(async tx => {
          const eligible = await screenEmbeddingSources(tx, positions);
          if ("status" in eligible) return eligible;
          const allowed = new Set(eligible);
          if (!allowed.size) return [];
          const withholds = await readTextWithholding(tx, scope, { allOrigins: true, card: true });
          const survivors = [];
          for (const { message, card } of batch) {
            if (!allowed.has(message)) continue;
            const target = ref(scope, "card", card.id);
            /** @type {DocumentCardVisibilityInput} */
            const newCard = {
              card: { id: card.id, scope, title: card.title, body: card.body, canonicalSessionKey,
                sourceMessage: { client, sessionId, messageId: message.id }, sourceMemories: [] },
              requestedScope: scope, memoryStates: new Map(), sourceWithheld: false,
            };
            const stored = await cards.get(tx, scope, card.id);
            // A null get can mean either absent or withheld. The loader can confirm
            // absence and accept newCard, or supply the verdict for the stored card.
            if (!await visibleWithEvidence(tx, scope, target, stored ? undefined : newCard)) continue;
            const payload = documentCardEmbeddingPayload(card);
            if (!await withholds(payload)) survivors.push({ message, card, text: payload[0] });
          }
          return survivors;
        }, deadline));
        if (survivors === null) return /** @type {const} */ ({ status: "paused" });
        if ("status" in survivors) return survivors;
        const sent = new Set(survivors.map(({ message }) => message));
        withheldEmbeddings = new Set(candidates.filter(({ message }) => !sent.has(message)).map(({ message }) => message.id));
        return { survivors, texts: [...new Set(survivors.map(({ text }) => text))] };
      };

      const refreshed = await refreshEmbeddings(candidates);
      if ("status" in refreshed) return refreshed;
      if (!refreshed.texts.length) return;

      await gate.assertOpen(owner, "dispatch");
      const current = await refreshEmbeddings(refreshed.survivors);
      if ("status" in current) return current;
      const { texts } = current;
      if (!texts.length) return;
      let embedded;
      try {
        transport.check();
        embedded = await untilAborted(transport.signal, embedder.embed(texts, { signal: transport.signal }));
      } catch (error) {
        transport.check();
        if (!(error instanceof CoreError) || error.code !== "context_item_too_large") throw error;
        withheldEmbeddings = new Set(candidates.map(({ message }) => message.id));
      } finally {
        await gate.assertOpen(owner, "post-send");
      }
      transport.check();
      vectors = new Map();
      if (Array.isArray(embedded) && embedded.length <= texts.length) {
        for (const [index, text] of texts.entries()) {
          const vector = embedded[index];
          if (validWriteEmbedding(vector, embedder.dimensions)) vectors.set(text, { model: embedder.model, vector });
        }
      }
    }

    /** @param {Tx} tx @param {readonly CaptureMessage[]} allowed @param {readonly FinishItem[]} items @param {FinishResult} result */
    async function finishDocuments(tx, allowed, items, result) {
      if (allowed.length) {
        finishedMessages = await write(tx, key, allowed, items, result, vectors, quantities,
          screenedForEmbedding, withheldEmbeddings, writtenCards, preparedCards);
      }
    }

    async function afterCommit() {
      if (!finishedMessages?.length) return;
      await amend(key, finishedMessages, generation, assertSendGeneration, signal, async (tx, sources) => {
        const positions = sources.map(message => messages.indexOf(message));
        const eligible = new Set(await readEligible(tx, key, messages));
        return positions.every(position => eligible.has(position)) &&
          (await unchangedPositions(tx, positions)).length === positions.length &&
          (await currentSources(tx, positions))?.forModel.length === positions.length;
      }, run);
    }

    /** @param {number[]} positions @param {number[]} modelPositions @param {CaptureDeadline} deadline @param {boolean} checkCards */
    async function finishWithoutExtraction(positions, modelPositions, deadline, checkCards) {
      const preEmbed = await runAtGeneration(async tx => {
        const eligible = new Set(await readEligible(tx, key, messages));
        return positions.filter(position => eligible.has(position));
      }, deadline);
      if (preEmbed === null) return /** @type {const} */ ({ status: "paused" });
      const embeddingStopped = await embed(deadline, preEmbed);
      if (embeddingStopped) return embeddingStopped;

      if (checkCards && cards && !capabilities.fingerprintKey && !embedder) {
        const { scope, client } = key;
        const canonicalSessionKey = sessionKey(key);
        if (canonicalSessionKey) {
          const texts = [];
          for (const message of allowedMessages(modelPositions)) {
            checkAbort(signal, deadline);
            const { card } = await buildDocumentCard(message, { scope, client, canonicalSessionKey });
            if (card) texts.push(...cardPassageTexts(card));
          }
          preparedCards = await prepareCardEvidence(texts);
        }
      }

      const result = await runAtGeneration(async tx => {
        checkAbort(signal, deadline);
        // The card write and the Raw archive map positions back to the admitted copy, so withdraw a
        // blanked or changed slot first. A post-commit amendment check reads Raw instead.
        const unchanged = await unchangedPositions(tx, preEmbed);
        await capture.assertEligible(tx, key, unchanged);
        const allowed = await currentSources(tx, unchanged, modelPositions);
        if (allowed === null) return abandonKeyMismatch(tx);
        checkAbort(signal, deadline);
        const result = await finish(tx, []);
        const rawMessages = allowedMessages(allowed.allowed);
        const documentMessages = allowedMessages(allowed.forModel);
        if (archive && rawMessages.length && await archive.archiveAllowed(tx, key) === true) {
          await archive.archive(tx, key, rawMessages, context.dispatchPreparation);
          await finishDocuments(tx, documentMessages, [], result);
        } else if (!archive) {
          await finishDocuments(tx, documentMessages, [], result);
        }
        if (finishHook) await finishHook(tx, result, allowed.allowed);
        return result;
      }, deadline);
      if (result === null) return /** @type {const} */ ({ status: "paused" });
      if ("status" in result) return result;
      await afterCommit();
      return /** @type {const} */ ({ status: "done", result });
    }

    return { trackQuantities, embed, finishDocuments, afterCommit, finishWithoutExtraction };
  }

  return { captureUnavailable, documentCardsAvailable: !!cards, skipExtraction, forCapture,
    extractionSpec: ledger ? extractionSpec : undefined, validateExtraction: ledger ? validateExtraction : undefined };
}
