import { allDigests, coreDigest, CoreError, compareUtf8, createBM25, rankScores, scoreBM25, termFrequencies,
  tokenizeT1 } from "@cairn-ink/core";
import { DOCUMENT_CARD_SEARCH_TEXT_VERSION, documentCardSearchText, documentCardVisible } from "@cairn-ink/core/routing";
import { cardEmbedding, screenCardEmbeddingRows } from "./document-cards.mjs";
import { fingerprintMemoryPassages } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText } from "../../core/src/privacy/text.mjs";
import { hasMaskEvidence } from "../../core/src/privacy/mask-evidence.mjs";
import { passageWithholding, requiresLegacyMacDomain } from "../../core/src/privacy/withholds.mjs";
import { cosineDistance } from "./cosine.mjs";
import { decodePayload, decodeSortKey, encodePayload, newestFirst } from "./cursor.mjs";
import { createFactMatcher } from "./fact-match.mjs";
import { memoryCorrectionEvidence } from "./privacy.mjs";
import { cardSourceDenied, sourceDenied } from "./receipt-read-safety.mjs";
import { matchesMemoryFilters, withinWindow } from "./retrieval-window.mjs";
import { copyPublicRow } from "./unit-of-work.mjs";
import { copyReadScope, copyRefs, readEmbedding, validateLimit } from "./validation.mjs";

/** @typedef {import("@cairn-ink/core/ports").StorageAdapter} StorageAdapter */
/** @typedef {import("@cairn-ink/core/ports").RetrievalScope} RetrievalScope */
/** @typedef {import("@cairn-ink/core/ports").Namespace} Namespace */
/** @typedef {import("@cairn-ink/core/ports").ItemRef} ItemRef */
/** @typedef {import("@cairn-ink/core/ports").Receipt} Receipt */
/** @typedef {import("./unit-of-work.mjs").State} State */
/** @typedef {import("./unit-of-work.mjs").Row} Row */
/** @import { DocumentCardMemoryState, DocumentCardTransientDisposition, DocumentCardVisibilityInput } from "@cairn-ink/core/routing" */
/** @import { FingerprintKey } from "@cairn-ink/core" */
/** @import { DocumentCardSourceMessage, FingerprintKeyProvider, ReadSnapshot, Scope, Tx } from "@cairn-ink/core/ports" */
/** @import { CardWrite } from "./document-cards.mjs" */
/** @typedef {ReturnType<typeof import("./raw.mjs").createRawPorts>["sourceWithholding"]} RawSourceWithholding */

/** @param {Row} row @returns {ItemRef} */
function memoryRef({ id, scope: { namespace } }) {
  return { type: "memory", id, namespace };
}

/** @param {string} a @param {string} b */
function compareStrings(a, b) {
  // Distinct lone surrogates can encode to the same UTF-8 bytes.
  return compareUtf8(a, b) || (a === b ? 0 : a < b ? -1 : 1);
}

/** @param {Namespace} a @param {Namespace} b */
function compareNamespaces(a, b) {
  return a === b ? 0 : a === null ? -1 : b === null ? 1 : compareStrings(a, b);
}

/** @typedef {{id: string, updatedAtUs: bigint, scope: {namespace: Namespace}}} RecentKey */

/** @param {RecentKey} a @param {RecentKey} b */
function recentOrder(a, b) {
  // Different namespaces can contain the same ID and timestamp.
  return newestFirst(a, b) || compareNamespaces(a.scope.namespace, b.scope.namespace) || compareStrings(a.id, b.id);
}

/** @param {string} cursor @returns {RecentKey} */
function recentAfter(cursor) {
  const [time, id, namespace, ...extra] = decodePayload(cursor);
  if (extra.length || (namespace !== null && typeof namespace !== "string")) throw new CoreError("invalid_cursor");
  return { ...decodeSortKey(time, id), scope: { namespace } };
}

/** @param {RetrievalScope} scope @param {number} revision */
export function stateToken({ owner, namespaces, clients, window }, revision) {
  /** @type {unknown[]} */
  const payload = [owner, revision, [...namespaces].sort(compareNamespaces), clients ? [...clients].sort(compareStrings) : null];
  if (window) payload.push([window.sinceMs ?? null, window.untilMs ?? null]);
  return encodePayload(payload);
}

/** @param {string} token */
export function validateToken(token) {
  const [owner, revision, namespaces, clients, bounds, ...extra] = decodePayload(token);
  if (extra.length || typeof owner !== "string" || !owner ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new CoreError("invalid_cursor");
  }
  if (bounds !== undefined && (!Array.isArray(bounds) || bounds.length !== 2)) throw new CoreError("invalid_cursor");
  const window = bounds === undefined ? undefined : { sinceMs: bounds[0] ?? undefined, untilMs: bounds[1] ?? undefined };
  const scope = /** @type {Omit<RetrievalScope, "owner">} */ ({
    namespaces, clients: clients === null ? undefined : clients, window,
  });
  let selection;
  try {
    selection = copyReadScope(owner, scope);
  } catch {
    throw new CoreError("invalid_cursor");
  }
  if (stateToken(selection, revision) !== token) throw new CoreError("invalid_cursor");
}

/**
 * @template {{ref: ItemRef, text: string}} T
 * @param {T[]} documents @param {string[]} terms
 */
function scoreLexical(documents, terms) {
  const index = createBM25(documents);
  const rows = [];
  for (const { text, ...document } of documents) {
    const score = scoreBM25(terms, termFrequencies(text), index);
    if (score !== null) rows.push({ ...document, score });
  }
  return rows;
}

/**
 * @template {{ref: ItemRef, text: string}} T
 * @param {T[]} documents @param {string[]} terms @param {number} depth
 */
export function rankLexical(documents, terms, depth) {
  // The BM25 search convenience method caps depth. The port accepts any positive safe integer.
  return rankScores(scoreLexical(documents, terms)).slice(0, depth);
}

/** @param {Receipt[]} receipts */
function sourceDates(receipts) {
  /** @type {number | null} */
  let firstMs = null;
  /** @type {number | null} */
  let lastMs = null;
  for (const { occurredAtMs } of receipts) {
    if (occurredAtMs === null) continue;
    firstMs = firstMs === null ? occurredAtMs : Math.min(firstMs, occurredAtMs);
    lastMs = lastMs === null ? occurredAtMs : Math.max(lastMs, occurredAtMs);
  }
  return { firstMs, lastMs };
}

/** @param {string} text @param {FingerprintKey | null} key */
async function passage(text, key) {
  const digests = await allDigests(text);
  if (key) digests.push(await coreDigest(text, key));
  return { digests };
}

/** @param {ReturnType<typeof createFactMatcher>} matchFacts @param {FingerprintKeyProvider} keys
 * @param {Pick<ReturnType<typeof import("./context-raw-read.mjs").createCardRawSourceChecks>,
 *   "sourceVisible" | "sentenceSourceMarked"> | ReturnType<typeof import("./context-raw-read.mjs").createCardRawSourceChecks>["sourceVisible"]} [cardRawSources]
 * @param {RawSourceWithholding} [rawSourceWithholding]
 * @param {ReturnType<typeof import("./document-cards.mjs").createForgottenReceiptCheck>} [forgottenReceiptCheck]
 * @param {ReturnType<typeof import("./privacy.mjs").createFingerprintProvider>["retainedDigestersForFacts"]} [retainedDigestersForFacts]
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["maskedStoredTextReader"]} [maskedStoredTextReader]
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["cardSourceForgotten"]} [cardSourceForgotten] */
export function createCardVisibilityInputs(matchFacts, keys, cardRawSources, rawSourceWithholding, forgottenReceiptCheck,
  retainedDigestersForFacts, maskedStoredTextReader, cardSourceForgotten) {
  const { sourceVisible: rawSourceVisible, sentenceSourceMarked } = typeof cardRawSources === "function"
    ? { sourceVisible: cardRawSources } : cardRawSources ?? {};
  /** @type {WeakMap<Tx, Promise<FingerprintKey | null>>} */
  const fingerprintKeys = new WeakMap();
  /** @param {Tx} tx */
  function fingerprintKeyFor(tx) {
    let key = fingerprintKeys.get(tx);
    if (!key) {
      key = keys.userKey(tx.owner);
      fingerprintKeys.set(tx, key);
    }
    return key;
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope */
  function maskedTextKeys(tx, state, scope) {
    return async () => {
      const fingerprintKey = await fingerprintKeyFor(tx);
      const digesters = await retainedDigestersForFacts?.(scope.owner, state.facts);
      return { fingerprintKey, ...(digesters !== undefined && { digesters }) };
    };
  }

  // Placement needs original-hidden records. Evaluate masks independently for the card and each amendment.
  /** @param {State} state @param {Scope} scope
   * @param {CardWrite | Pick<import("@cairn-ink/core/ports").DocumentCardAmendment, "sourceMessage" | "sentence" | "quote">} record
   * @returns {Promise<DocumentCardTransientDisposition | undefined>} */
  async function storedMask(state, scope, record) {
    try {
      const sources = "body" in record ? (record.sentences ?? []).map(({ source }) => source) : [];
      if (record.sourceMessage) sources.unshift(record.sourceMessage);
      for (const source of sources) {
        const check = await rawSourceVisible?.(state, scope, source, { masksOnly: true });
        if (typeof check === "function") {
          const disposition = await check();
          if (disposition) return disposition;
        }
      }
      const delivery = matchFacts.delivery?.(state, scope.owner);
      if (delivery) {
        if ("body" in record) {
          const rows = state.rows.get(scope.namespace);
          for (const { id } of record.sourceMemories) {
            for (const receipt of rows?.get(id)?.receipts ?? []) sources.push(receipt);
          }
        }
        const verdict = await delivery.check(scope, sources);
        if (verdict !== "clear") return verdict === "masked" ? "masked-only" : "unavailable";
      }
      const read = maskedStoredTextReader?.(state, scope);
      if (!read) return;
      const texts = new Set();
      if ("body" in record) {
        const lines = record.body.split("\n");
        texts.add(record.body);
        if (record.title) {
          texts.add(record.title);
          texts.add(record.title + "\n" + lines[0]);
        }
        for (const line of lines) texts.add(line.trim());
        for (const { start, end } of record.sentences ?? []) texts.add(record.body.slice(start, end));
      } else {
        texts.add(record.sentence);
        texts.add(record.quote);
      }
      for (const text of texts) {
        if (!text) continue;
        const outcome = await read(text);
        if (outcome !== "clear") return outcome === "masked" ? "masked-only" : "unavailable";
      }
    } catch {
      return "unavailable";
    }
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {CardWrite} card
   * @param {boolean} [requireRaw] @param {State["facts"]} [purgeFacts]
   * @param {ReturnType<ReturnType<typeof createFactMatcher>>} [sharedPolicy]
   * @param {"ref" | "page"} [linkedCardProof]
   * @returns {Promise<DocumentCardVisibilityInput | null>} */
  async function cardVisibilityInput(tx, state, scope, card, requireRaw = false, purgeFacts, sharedPolicy, linkedCardProof) {
    const definiteOnly = purgeFacts !== undefined;
    if (!definiteOnly && cardSourceDenied(state, scope.namespace, card)) return null;
    // Fence and candidate checks also authorize cards without hydrating the stored record.
    if (!definiteOnly && state.forgottenSources.size && cardSourceForgotten) {
      if (card.sourceMessage && await cardSourceForgotten(state, scope, card.sourceMessage)) return null;
      for (const { source } of card.sentences) if (await cardSourceForgotten(state, scope, source)) return null;
    }
    const policy = sharedPolicy ?? matchFacts(purgeFacts ?? state.facts, scope, state.forgottenSources);
    const rows = state.rows.get(scope.namespace);
    const checkReceipt = definiteOnly ? undefined : forgottenReceiptCheck?.(state, scope);
    /** @type {Map<string, DocumentCardMemoryState>} */
    const memoryStates = new Map();
    for (const link of card.sourceMemories) {
      const { id } = link;
      const entry = rows?.get(id);
      const forgotten = policy.factsFor(id, entry, definiteOnly).some(({ fact }) => fact.kind === "identity");
      if (forgotten) memoryStates.set(id, { status: "forgotten" });
      else if (!entry) memoryStates.set(id, { status: "unknown" });
      else if (definiteOnly && policy.hides(entry) && !policy.definitelyHides(entry)) {
        memoryStates.set(id, { status: "unknown" });
      } else if (policy.hides(entry)) memoryStates.set(id, { status: "suppressed" });
      else if (checkReceipt && await checkReceipt(entry)) memoryStates.set(id, { status: "suppressed" });
      else {
        const previous = memoryStates.get(id);
        const evidence = memoryCorrectionEvidence(state, scope, link);
        memoryStates.set(id, {
          status: entry.row.historical ? "historical" : "visible",
          revision: entry.row.revision,
          correctedRevisions: evidence.correctedRevisions,
          unresolvedCorrection: evidence.unresolvedCorrection ||
            (!!previous && "unresolvedCorrection" in previous && previous.unresolvedCorrection === true),
        });
      }
    }
    const { id, scope: cardScope, origin, sourceMessage, sourceMemories, title, body } = card;
    let canonicalSessionKey = null;
    let sourceWithheld = /** @type {boolean | null} */ (false);
    /** @type {DocumentCardVisibilityInput["sourceDisposition"]} */
    let sourceDisposition;
    /** @type {FingerprintKey | null} */
    let fingerprintKey = null;
    const { textFacts } = policy;
    const maskMarked = !definiteOnly && textFacts.some(hasMaskEvidence);
    try {
      /** @type {Array<() => Promise<DocumentCardTransientDisposition | undefined>>} */
      const sourceChecks = [];
      if (linkedCardProof || (!definiteOnly && rawSourceVisible && card.sentences?.length &&
          hasMaskedCardFacts(state, scope, [{ card }]))) {
        // The primary is skipped by sentence deduplication, even for a one-turn card.
        if (linkedCardProof && sourceMessage && sourceDenied(state, scope.namespace, sourceMessage, true, { receipt: true })) {
          return null;
        }
        const seen = new Set(sourceMessage ? [JSON.stringify([sourceMessage.client, sourceMessage.sessionId, sourceMessage.messageId])] : []);
        for (const { source } of card.sentences) {
          const key = JSON.stringify([source.client, source.sessionId, source.messageId]);
          if (seen.has(key)) continue;
          if (!rawSourceVisible) return null;
          if (linkedCardProof) {
            if (sourceDenied(state, scope.namespace, source, true, { receipt: true })) return null;
            const verdict = await rawSourceVisible(state, scope, source);
            if (!verdict) return null;
            if (typeof verdict === "function") sourceChecks.push(verdict);
          } else {
            // Ordinary reads defer sentence lookups until the original verdict passes.
            sourceChecks.push(async () => {
              const verdict = await rawSourceVisible(state, scope, source, { masksOnly: true });
              if (typeof verdict === "function") return verdict();
            });
          }
          seen.add(key);
        }
      }
      if (textFacts.length && (!maskMarked ||
          textFacts.some(({ text }) => text.digests.some(({ alg }) => alg === "hmac") || text.shingles?.length))) {
        fingerprintKey = await fingerprintKeyFor(tx);
      }
      if (sourceMessage) {
        canonicalSessionKey = policy.canonicalSessionKey(sourceMessage);
        if (purgeFacts !== undefined) {
          // A delivery denial alone is insufficient evidence to erase the stored payload.
          if (rawSourceWithholding) {
            sourceWithheld = await rawSourceWithholding(state, scope, sourceMessage, true, [...purgeFacts.values()]);
          }
        } else {
          if (requireRaw && (!rawSourceVisible || !canonicalSessionKey)) return null;
          const verdict = await rawSourceVisible?.(state, scope, sourceMessage);
          if (typeof verdict === "function") sourceChecks.unshift(verdict);
          else sourceWithheld = rawSourceVisible !== undefined && !verdict;
        }
        if (sourceWithheld !== true) {
          // The retained projection also checks identity facts against linked revisions.
          const passages = textFacts.length ? await Promise.all([card.body, card.title].map(text =>
            passage(text, fingerprintKey))) : [];
          const projected = policy.cardSourceWithholding(card, passages);
          if (projected === true) sourceWithheld = true;
          else if (projected === "ineligible") sourceWithheld = definiteOnly ? null : true;
        }
        if (sourceWithheld !== true && textFacts.length) {
          const texts = title == null ? [body] : [title, body];
          const fingerprints = await Promise.all(texts.map(text =>
            fingerprintMemoryPassages(text, prepareCoreText(text), fingerprintKey)));
          const match = passageWithholding(fingerprints.flat(), textFacts);
          if (match === true) sourceWithheld = true;
          else if (match === "ineligible" || textFacts.some(requiresLegacyMacDomain)) {
            sourceWithheld = definiteOnly ? null : true;
          }
        }
      }
      const delivery = !definiteOnly && matchFacts.delivery?.(state, scope.owner);
      if (delivery) {
        sourceChecks.push(async () => {
          const sources = card.sentences.map(({ source }) => source);
          if (sourceMessage) sources.push(sourceMessage);
          for (const link of card.sourceMemories) {
            const entry = rows?.get(link.id);
            if (entry) for (const receipt of entry.receipts) sources.push(receipt);
          }
          const result = await delivery.check(scope, sources);
          return result === "clear" ? undefined : result === "masked" ? "masked-only" : result;
        });
      }
      if (sourceChecks.length) {
        sourceDisposition = async () => {
          for (const check of sourceChecks) {
            const disposition = await check();
            if (disposition) return disposition;
          }
        };
      }
      if (!definiteOnly && sentenceSourceMarked) {
        for (const { source } of card.sentences ?? []) {
          if (await sentenceSourceMarked(state, scope, source)) {
            if (!sourceMessage) return null;
            sourceWithheld = true;
            break;
          }
        }
      }
    } catch {
      return null;
    }
    return {
      card: { id, scope: cardScope, origin, sourceMessage, sourceMemories, title: requireRaw ? title ?? null : title,
        body, canonicalSessionKey },
      requestedScope: scope, memoryStates,
      sourceWithheld, textFacts, fingerprintKey,
      ...(sourceDisposition !== undefined && { sourceDisposition }),
      ...(maskMarked && { maskedTextKeys: maskedTextKeys(tx, state, scope) }),
    };
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {DocumentCardSourceMessage} source
   * @param {State["facts"]} facts */
  async function amendmentWithheld(tx, state, scope, source, facts) {
    if (rawSourceWithholding) return await rawSourceWithholding(state, scope, source, true, [...facts.values()]) === true;
    // Without an archive, compare the original admitted message retained by capture.
    const { client, sessionId, messageId } = source;
    const policy = matchFacts(facts, scope);
    const key = policy.textFacts.length ? await fingerprintKeyFor(tx) : null;
    let matched = false;
    for (const claim of state.claims.values()) {
      if (claim.status !== "finished" || claim.key.scope.namespace !== scope.namespace ||
          claim.key.client !== client || claim.key.sessionId !== sessionId) continue;
      for (const { id, content, occurredAtMs } of claim.messages ?? []) {
        if (id !== messageId) continue;
        const passages = content && policy.textFacts.length ? [await passage(content, key)] : [];
        if (policy.cardSourceWithholding({ sourceMessage: source, sourceMemories: [], date: occurredAtMs }, passages) !== true) {
          return false;
        }
        matched = true;
      }
    }
    return matched;
  }
  /** @param {Tx} tx @param {State} state @param {Scope} scope */
  function forScope(tx, state, scope) {
    /** @type {ReturnType<ReturnType<typeof createFactMatcher>> | undefined} */
    let policy;
    /** @param {CardWrite} card @param {boolean} [requireRaw] */
    return (card, requireRaw) => cardVisibilityInput(tx, state, scope, card, requireRaw, undefined,
      policy ??= matchFacts(state.facts, scope, state.forgottenSources));
  }

  /** @param {State} state @param {Scope} scope */
  function amendmentMaskReader(state, scope) {
    const marked = [...state.facts.values()].some(({ fact }) =>
      fact.owner === scope.owner && fact.kind === "text" && hasMaskEvidence(fact));
    if (!marked && !state.forgottenSources.size) return;
    /** @param {import("@cairn-ink/core/ports").DocumentCardAmendment} amendment */
    return async amendment => {
      try {
        const { sourceMessage } = amendment;
        if (state.forgottenSources.size && await cardSourceForgotten?.(state, scope, sourceMessage)) return false;
        if (!marked) return true;
        const source = await rawSourceVisible?.(state, scope, sourceMessage);
        if (source === false || (typeof source === "function" && await source())) return false;
        // Extra stored fields such as body must not select the card mask path.
        return !await storedMask(state, scope, { sourceMessage, sentence: amendment.sentence, quote: amendment.quote });
      } catch {
        return false;
      }
    };
  }

  return { cardVisibilityInput: Object.assign(cardVisibilityInput, { forScope, storedMask }), amendmentWithheld, amendmentMaskReader };
}

/** @param {State} state @param {Scope} scope
 * @param {Iterable<{card: Pick<CardWrite, "sourceMessage" | "sentences"> & Partial<Pick<CardWrite, "sourceMemories">> | null}>} candidates */
export function hasMaskedCardFacts(state, { owner, namespace }, candidates) {
  /** @type {Set<Scope["namespace"]>} */
  const marked = new Set();
  for (const { fact } of state.facts.values()) {
    if (fact.owner !== owner || fact.kind !== "text" || !hasMaskEvidence(fact)) continue;
    const factNamespace = fact.namespace ?? null;
    if (factNamespace === namespace) return true;
    marked.add(factNamespace);
  }
  if (!marked.size) return false;
  // A matching Raw ancestor can carry masked evidence from its own namespace.
  for (const { card } of candidates) {
    if (!card) continue;
    if (card.sourceMemories?.length) return true;
    const sources = (card.sentences ?? []).map(({ source }) => source);
    if (card.sourceMessage) sources.push(card.sourceMessage);
    for (const { client, messageId } of sources) {
      for (const anchor of state.rawAnchors.get(client)?.values() ?? []) {
        if (marked.has(anchor.namespace) && anchor.messages.has(messageId)) return true;
      }
    }
  }
  return false;
}

/** @param {ReturnType<typeof createCardVisibilityInputs>["cardVisibilityInput"]} buildInput */
export function createCardVisibility(buildInput) {
  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {CardWrite} card @param {boolean} [requireRaw] */
  async function visible(tx, state, scope, card, requireRaw) {
    return (await dispositionForScope(tx, state, scope)(card, requireRaw)) === "visible";
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {boolean} [originalOnly] */
  function dispositionForScope(tx, state, scope, originalOnly = false) {
    const inputFor = tx.readOnly ? buildInput.forScope?.(tx, state, scope) : undefined;
    /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
    let check;
    /** @param {CardWrite} card @param {boolean} [requireRaw] */
    return async (card, requireRaw) => {
      const evidence = inputFor ? await inputFor(card, requireRaw) : await buildInput(tx, state, scope, card, requireRaw);
      if (!evidence) return "original-hidden";
      const input = originalOnly ? { ...evidence, sourceDisposition: undefined, maskedTextKeys: undefined } : evidence;
      if (tx.readOnly) check ??= documentCardVisible.forRequest(input);
      const verdict = await (check ?? documentCardVisible)(input);
      return verdict.disposition ?? (verdict.visible ? "visible" : "original-hidden");
    };
  }

  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {boolean} [originalOnly] */
  function forScope(tx, state, scope, originalOnly = false) {
    const check = dispositionForScope(tx, state, scope, originalOnly);
    /** @param {CardWrite} card @param {boolean} [requireRaw] */
    return async (card, requireRaw) => (await check(card, requireRaw)) === "visible";
  }

  return Object.assign(visible, { forScope, dispositionForScope });
}

/** @param {Parameters<typeof createRetrievalPorts>[0]} port
 * @param {ReturnType<typeof createCardVisibility>} cardVisible
 * @param {import("./document-cards.mjs").CardEmbeddingWithholding} readWithholding
 * @returns {NonNullable<StorageAdapter["documentCardCandidates"]>}
 */
export function createDocumentCardCandidates(port, cardVisible, readWithholding) {
  /** @param {Tx} tx @param {State} state @param {RetrievalScope} selection @param {boolean} [forVectors] */
  async function visibleCards(tx, state, { owner, namespaces, clients, window }, forVectors = false) {
    const documents = [];
    for (const namespace of namespaces) {
      const scope = { owner, namespace };
      const visible = cardVisible.forScope(tx, state, scope);
      const rows = [];
      for (const [id, entry] of state.documentCards.get(namespace) ?? []) {
        const { card, createdAtMs, updatedAtUs } = entry;
        if (!card || !withinWindow(window, card.date) ||
            (clients && (!card.sourceMessage || !clients.includes(card.sourceMessage.client))) ||
            !await visible(card, true)) continue;
        /** @type {ItemRef} */
        const ref = { type: "card", id, namespace };
        rows.push({ ref, card, entry, updatedAtUs: updatedAtUs ?? BigInt(createdAtMs) * 1000n });
      }
      documents.push(forVectors ? await screenCardEmbeddingRows(tx, state, scope, rows, readWithholding) : rows);
    }
    return documents.flat();
  }

  /** @param {{ref: ItemRef, updatedAtUs: bigint}} a @param {{ref: ItemRef, updatedAtUs: bigint}} b */
  function newestCardFirst(a, b) {
    return newestFirst({ id: a.ref.id, updatedAtUs: a.updatedAtUs }, { id: b.ref.id, updatedAtUs: b.updatedAtUs });
  }

  return {
    stateToken(tx, scope) {
      return port.read(tx, scope, getState => {
        const selection = copyReadScope(tx.owner, scope);
        return JSON.stringify(selection.namespaces.map(namespace => getState().cardGenerations.get(namespace) ?? 0));
      });
    },
    async lexical(tx, scope, query, depth) {
      return port.read(tx, scope, async getState => {
        const selection = copyReadScope(tx.owner, scope);
        validateLimit(depth);
        if (typeof query !== "string") throw new CoreError("invalid_input");
        const terms = tokenizeT1(query);
        if (terms.length === 0) return { rows: [], matched: false };

        const visible = await visibleCards(tx, getState(), selection);
        const documents = visible.map(({ ref, card, updatedAtUs }) => ({
          ref, updatedAtUs, text: documentCardSearchText(card),
        }));
        const rows = scoreLexical(documents, terms)
          .sort((a, b) => b.score - a.score || newestCardFirst(a, b)).slice(0, depth);
        return { rows, matched: rows.length > 0 };
      });
    },
    async vector(tx, scope, query, model, depth, _options) {
      return port.read(tx, scope, async getState => {
        const selection = copyReadScope(tx.owner, scope);
        validateLimit(depth);
        const queryVector = readEmbedding(query);
        if (typeof model !== "string" || !model) throw new CoreError("invalid_input");

        const visible = await visibleCards(tx, getState(), selection, true);
        const rows = [];
        for (const { ref, entry, updatedAtUs } of visible) {
          const embedding = cardEmbedding(entry, model);
          if (embedding?.textVersion !== DOCUMENT_CARD_SEARCH_TEXT_VERSION ||
              embedding.vector.length !== queryVector.length) continue;
          const distance = cosineDistance(queryVector, embedding.vector) ?? 1;
          rows.push({ ref, distance, updatedAtUs });
        }
        rows.sort((a, b) => a.distance - b.distance || newestCardFirst(a, b));
        const eligible = visible.length;
        const embedded = rows.length;
        return { rows: rows.slice(0, depth), coverage: { eligible, embedded, complete: embedded === eligible } };
      });
    },
  };
}

/**
 * @param {ReturnType<typeof import("./unit-of-work.mjs").createUnitOfWork>["port"]} port
 * @param {import("@cairn-ink/core").Capabilities} capabilities
 * @param {ReturnType<typeof createFactMatcher>} [matchFacts]
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["visibleRawRows"]} [visibleRawRows]
 * @param {ReturnType<typeof createCardVisibility>} [cardVisible]
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["readVisibleRawApplied"]} [readVisibleRawApplied]
 * @param {ReturnType<typeof import("./receipt-read-safety.mjs").createReceiptReadSafety>} [receiptSafety]
 * @returns {Pick<StorageAdapter, "lexical" | "vector" | "fence" | "snapshot" | "hydrate" | "recent" | "receiptRoles">
 *   & { fence: import("../../core/src/ports/retrieval.d.ts").VisibilityFence }}
 */
export function createRetrievalPorts(port, capabilities, matchFacts = createFactMatcher(capabilities.vectorSuppression),
  visibleRawRows, cardVisible = createCardVisibility(createCardVisibilityInputs(matchFacts, {
    async userKey() { return null; },
  }).cardVisibilityInput), readVisibleRawApplied, receiptSafety) {
  /** @param {Tx} tx @param {RetrievalScope} scope @param {readonly ItemRef[]} refs
   * @param {boolean} includeTime */
  async function readStatements(tx, scope, refs, includeTime) {
    if (!receiptSafety) throw new CoreError("capability_unavailable");
    return port.read(tx, scope, async getState => {
      const selection = copyReadScope(tx.owner, scope);
      const state = getState();
      const seen = new Set();
      /** @type {Map<number, { roles: Receipt["role"][]; latestAtMs: number | null }>} */
      const result = new Map();
      for (const { entry, policy, position } of visibleRefs(state, selection, copyRefs(refs), false)) {
        if (seen.has(entry)) continue;
        seen.add(entry);
        const target = entry.row.scope;
        const roles = new Set();
        let latestAtMs = null;
        for (const receipt of entry.receipts) {
          if (sourceDenied(state, target.namespace, receipt)) continue;
          const key = entry.receiptKeys?.get(receipt);
          const visible = capabilities.inspect || capabilities.contextRead
            ? await receiptSafety.receiptReadSafety(state, target, receipt, key, policy)
            : !await receiptSafety.receiptWithheld(state, target, receipt, policy, key);
          if (visible) {
            roles.add(receipt.role);
            const { occurredAtMs } = receipt;
            if (includeTime && occurredAtMs !== null && Number.isFinite(occurredAtMs)) {
              latestAtMs = Math.max(latestAtMs ?? -Infinity, occurredAtMs);
            }
          }
        }
        result.set(position, { roles: [...roles], latestAtMs });
      }
      return result;
    });
  }

  /** @type {import("@cairn-ink/core/ports").ReceiptRoleStore | undefined} */
  const receiptRoles = receiptSafety && {
    async roles(tx, scope, refs) {
      const statements = await readStatements(tx, scope, refs, false);
      return new Map([...statements].map(([position, { roles }]) => [position, roles]));
    },
    statements(tx, scope, refs) {
      return readStatements(tx, scope, refs, true);
    },
  };

  /** @param {State} state @param {RetrievalScope} scope */
  function policies(state, scope) {
    return new Map(scope.namespaces.map((namespace) =>
      [namespace, matchFacts(state.facts, { owner: scope.owner, namespace }, state.forgottenSources)]));
  }

  /** @param {State} state @param {RetrievalScope} scope */
  async function visibleRows(state, scope) {
    const delivery = matchFacts.delivery?.(state, scope.owner);
    /** @type {Row[]} */
    const rows = [];
    for (const [namespace, policy] of policies(state, scope)) {
      const entries = state.rows.get(namespace);
      if (!entries) continue;
      for (const entry of entries.values()) {
        if (delivery && await delivery.hides(entry)) continue;
        if (!entry.row.historical && matchesMemoryFilters(scope, entry.row) && !policy.hides(entry)) rows.push(entry.row);
      }
    }
    return rows;
  }

  /** @param {State} state @param {RetrievalScope} scope @param {readonly ItemRef[]} refs @param {boolean} includeHistorical */
  function* visibleRefs(state, scope, refs, includeHistorical) {
    const byNamespace = policies(state, scope);
    for (const [position, ref] of refs.entries()) {
      const policy = byNamespace.get(ref.namespace);
      if (ref.type !== "memory" || !policy) continue;
      const entry = state.rows.get(ref.namespace)?.get(ref.id);
      if (entry && (includeHistorical || !entry.row.historical) &&
          matchesMemoryFilters(scope, entry.row) && !policy.hides(entry)) {
        yield { ref: memoryRef(entry.row), entry, policy, position };
      }
    }
  }

  /** Internal receipt-role queries deliberately use visibleRefs directly.
   * @param {State} state @param {RetrievalScope} scope @param {readonly ItemRef[]} refs @param {boolean} historical
   * @param {object} [prepared] */
  async function deliveredRefs(state, scope, refs, historical, prepared) {
    const candidates = visibleRefs(state, scope, refs, historical);
    const delivery = matchFacts.delivery?.(state, scope.owner, prepared);
    if (!delivery) return Array.from(candidates);
    const result = [];
    for (const candidate of candidates) if (!await delivery.hides(candidate.entry)) result.push(candidate);
    return result;
  }

  /** @type {import("@cairn-ink/core/ports").VectorCandidates} */
  const vector = {
    async vector(tx, scope, query, model, depth, _options) {
      return port.read(tx, scope, async (getState) => {
        const selection = copyReadScope(tx.owner, scope);
        validateLimit(depth);
        const queryVector = readEmbedding(query);
        if (typeof model !== "string" || !model) throw new CoreError("invalid_input");

        const visible = await visibleRows(getState(), selection);
        const rows = [];
        for (const row of visible) {
          const { embedding } = row;
          if (embedding?.model !== model || embedding.vector.length !== queryVector.length) continue;
          // Treat a zero vector as orthogonal so every matching embedding is ranked.
          const distance = cosineDistance(queryVector, embedding.vector) ?? 1;
          rows.push({ ref: memoryRef(row), distance, updatedAtUs: row.updatedAtUs });
        }
        rows.sort((a, b) => a.distance - b.distance || newestFirst(
          { id: a.ref.id, updatedAtUs: a.updatedAtUs }, { id: b.ref.id, updatedAtUs: b.updatedAtUs }));
        const eligible = visible.length;
        const embedded = rows.length;
        return { rows: rows.slice(0, depth), coverage: { eligible, embedded, complete: embedded === eligible } };
      });
    },
  };

  /** @type {ReadSnapshot["stateToken"]} */
  const memoryStateToken = (tx, scope) => port.read(tx, scope, getState => {
    const selection = copyReadScope(tx.owner, scope);
    return JSON.stringify(selection.namespaces.map(namespace => getState().inspectEpochs.get(namespace) ?? 1));
  });

  return {
    ...(capabilities.semanticRetrieval ? { vector } : {}),
    lexical: {
      async lexical(tx, scope, query, depth) {
        return port.read(tx, scope, async (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          validateLimit(depth);
          if (typeof query !== "string") throw new CoreError("invalid_input");
          const terms = tokenizeT1(query);
          if (terms.length === 0) return { rows: [], matched: false };

          const documents = (await visibleRows(getState(), selection)).map((row) => ({
            ref: memoryRef(row), updatedAtUs: row.updatedAtUs, text: row.text,
          }));
          const rows = rankLexical(documents, terms, depth);
          return { rows, matched: rows.length > 0 };
        });
      },
    },
    snapshot: {
      findMemory: {
        stateToken: memoryStateToken,
        async assertUnchanged(tx, scope, token) {
          if (await memoryStateToken(tx, scope) !== token) throw new CoreError("cursor_stale");
        },
      },
      async stateToken(tx, scope) {
        return port.read(tx, scope, (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          return stateToken(selection, getState().indexRevision);
        });
      },
      async assertUnchanged(tx, scope, token) {
        return port.read(tx, scope, (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          validateToken(token);
          if (token !== stateToken(selection, getState().indexRevision)) throw new CoreError("cursor_stale");
        });
      },
    },
    ...(receiptRoles && { receiptRoles }),
    hydrate: {
      async hydrate(tx, scope, refs, intent) {
        return port.read(tx, scope, async (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          if (intent !== "recall" && intent !== "read" && intent !== "export") throw new CoreError("invalid_input");
          const references = copyRefs(refs);
          const state = getState();
          return Array.from(await deliveredRefs(state, selection, references, intent !== "recall"), ({ ref, entry }) => {
            const receipts = entry.receipts.filter(receipt => !sourceDenied(state, ref.namespace, receipt, false, { receipt: true }))
              .map(({ client, sessionId, messageId, role, occurredAtMs }) => ({ client, sessionId, messageId, role, occurredAtMs }));
            return { ref, memory: copyPublicRow(entry.row), receipts, sourceDates: sourceDates(receipts) };
          });
        });
      },
    },
    fence: {
      async visibleSources(tx, scope, sources, prepared) {
        return port.read(tx, scope, async getState => {
          const reader = matchFacts.delivery?.(getState(), scope.owner, prepared);
          const visible = [];
          for (const source of sources) visible.push(!reader || await reader.check(scope, [source]) === "clear");
          return visible;
        });
      },
      async allowsMemoryWrite(tx, scope, id, includeHistorical = false) {
        return port.read(tx, scope, getState => {
          const namespace = scope.namespace;
          const selection = { owner: tx.owner, namespaces: [namespace] };
          return !visibleRefs(getState(), selection, [{ type: "memory", namespace, id }], includeHistorical).next().done;
        });
      },
      ...(readVisibleRawApplied && {
        async readVisibleRawApplied(tx, scope, refs, corrections) {
          return await port.read(tx, scope, getState =>
            readVisibleRawApplied(getState(), copyReadScope(tx.owner, scope), refs, corrections));
        },
      }),
      async assertVisible(tx, scope, refs, intent, prepared) {
        return port.read(tx, scope, async (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          const references = copyRefs(refs);
          const state = getState();
          const includeHistorical = intent === "read";
          const rawFence = visibleRawRows && references.some(({ type }) => type === "raw")
            ? () => visibleRawRows(state, selection, references).then(rows => rows.map(({ ref }) => ({ ...ref })))
            : undefined;
          if (!capabilities.documentCards || !references.some(({ type }) => type === "card")) {
            const visible = Array.from(await deliveredRefs(state, selection, references, includeHistorical, prepared), ({ ref }) => ref);
            if (!rawFence) return visible;
            return rawFence().then(raw => [...visible, ...raw]);
          }
          return (async () => {
            const byNamespace = new Map(selection.namespaces.map(namespace =>
              [namespace, cardVisible.forScope(tx, state, { owner: tx.owner, namespace })]));
            const visible = [];
            for (const ref of references) {
              if (ref.type === "memory") {
                // Memory refs keep the shared rule: read intent, source/time filters and fact policy.
                for (const { ref: shown } of await deliveredRefs(state, selection, [ref], includeHistorical)) visible.push(shown);
              } else if (ref.type === "card") {
                const { namespace, id } = ref;
                const check = byNamespace.get(namespace);
                if (!check) continue;
                const card = state.documentCards.get(namespace)?.get(id)?.card;
                if (card && await check(card)) visible.push(ref);
              }
            }
            if (!rawFence) return visible;
            return [...visible, ...await rawFence()];
          })();
        });
      },
      async readVisibleRaw(tx, scope, refs, matchesVersion) {
        return port.read(tx, scope, async getState => {
          const selection = copyReadScope(tx.owner, scope);
          const references = copyRefs(refs);
          if (!visibleRawRows) return [];
          const rows = await visibleRawRows(getState(), selection, references);
          return rows.map(row => ({ ...row, ref: { ...row.ref } })).filter(row => matchesVersion(row));
        });
      },
    },
    recent: {
      async recent(tx, scope, page) {
        return port.read(tx, scope, async (getState) => {
          const selection = copyReadScope(tx.owner, scope);
          if (!page || typeof page !== "object") throw new CoreError("invalid_input");
          const { cursor, limit } = page;
          validateLimit(limit);
          const after = cursor === null ? null : recentAfter(cursor);
          const rows = (await visibleRows(getState(), selection)).filter((row) => !after || recentOrder(row, after) > 0).sort(recentOrder);
          const items = rows.slice(0, limit).map(copyPublicRow);
          const last = items.at(-1);
          return {
            items,
            nextCursor: last && rows.length > limit ?
              encodePayload([last.updatedAtUs.toString(), last.id, last.scope.namespace]) : null,
          };
        });
      },
    },
  };
}
