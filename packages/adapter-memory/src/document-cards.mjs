import { allDigests, coreDigest, CoreError, compareUtf8 } from "@cairn-ink/core";
import { collectCardEmbeddingBacklog, createTextWithholding, DOCUMENT_CARD_SEARCH_TEXT_VERSION, documentCardEmbeddingPayload, documentCardVisible,
  usableCardEmbedding, validateCardEmbeddingTarget } from "@cairn-ink/core/routing";
import { cardSourceDenied, sourceDenied } from "./receipt-read-safety.mjs";
import { hasReplacedCitation, memoryCorrectionEvidence } from "./privacy.mjs";
import { createCardVisibility, hasMaskedCardFacts } from "./retrieval.mjs";
import { dropCardMemberships, dropCardPlacement, retireCardTitles } from "./topics.mjs";
import { assertCaptureCardSources, recordCardWrite } from "./unit-of-work.mjs";
import { copyScope, readEmbedding, snapshotArray, validateCardId, validateTime, writeNamespace, writeTime } from "./validation.mjs";

/** @import { CardPlacementVisibility, DocumentCardAmendment, DocumentCardHideOptions, DocumentCardHideSelector, DocumentCardSourceMessage,
 * DocumentCardStore, Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {ReturnType<typeof import("./unit-of-work.mjs").createUnitOfWork>["port"]} Port */
/** @typedef {Parameters<DocumentCardStore<StoredDocumentCardRecord>["put"]>[2]} CardWrite */
/** @typedef {CardWrite["sourceMemories"]} MemoryLinks */
/** @typedef {import("./unit-of-work.mjs").CardEntry} CardEntry */
/** @typedef {import("./unit-of-work.mjs").AmendmentEntry} AmendmentEntry */
/** @typedef {import("./unit-of-work.mjs").State} State */
/** @typedef {ReturnType<typeof import("./retrieval.mjs").createCardVisibilityInputs>} CardVisibilityInputs */
/** @typedef {ReturnType<typeof createCardEmbeddingWithholding>} CardEmbeddingWithholding */
/** @typedef {{ card: (card: CardWrite) => boolean,
 * amendment?: (amendment: DocumentCardAmendment) => boolean }} HideMatcher */

/** @param {unknown} value */
function requireString(value) {
  if (typeof value !== "string" || !value) throw new CoreError("invalid_input");
}

/** @param {MemoryLinks} existing @param {MemoryLinks} links */
function unionMemoryLinks(existing, links) {
  /** @type {Map<string, number>} */
  const revisions = new Map();
  for (const { id, revision } of [...existing, ...links]) {
    const previous = revisions.get(id);
    if (previous === undefined || revision > previous) revisions.set(id, revision);
  }
  return [...revisions].map(([id, revision]) => ({ id, revision }));
}

/** @param {State} state @param {Scope} scope @param {MemoryLinks} existing
 * @param {MemoryLinks} incoming @param {boolean} bodyChanged @param {boolean} union */
function updateMemoryLinks(state, scope, existing, incoming, bodyChanged, union) {
  const pinned = new Set();
  const retained = existing.filter(({ id, revision }) => {
    const evidence = memoryCorrectionEvidence(state, scope, { id, revision });
    const corrected = evidence.unresolvedCorrection || evidence.correctedRevisions.includes(revision);
    if (!bodyChanged && corrected) {
      pinned.add(id);
      return true;
    }
    // A new body can drop the corrected citation or supply one of its own.
    return union && !corrected;
  });
  if (!union && !pinned.size) return incoming;
  return unionMemoryLinks(retained, incoming.filter(({ id }) => !pinned.has(id)))
    .flatMap(link => pinned.has(link.id) ? existing.filter(({ id }) => id === link.id) : [link]);
}

/** @param {State} state @param {Scope["namespace"]} namespace @param {MemoryLinks} links */
function hasFutureCitation(state, namespace, links) {
  const rows = state.rows.get(namespace);
  return links.some(link => {
    const memory = rows?.get(link?.id)?.row;
    return memory !== undefined && link.revision > memory.revision;
  });
}

/** @param {DocumentCardHideSelector} selector @returns {HideMatcher} */
function selectorMatcher(selector) {
  const { sourceMemoryId, sourceMessage, session } = selector;
  const selectors = [sourceMemoryId, sourceMessage, session].filter((value) => value !== undefined);
  if (selectors.length !== 1) throw new CoreError("invalid_input");
  if (sourceMemoryId !== undefined) {
    requireString(sourceMemoryId);
    return { card: ({ sourceMemories }) => sourceMemories.some(({ id }) => id === sourceMemoryId) };
  }
  const source = sourceMessage ?? session;
  if (!source) throw new CoreError("invalid_input");
  const { client, sessionId } = source;
  requireString(client);
  requireString(sessionId);
  const messageId = sourceMessage?.messageId;
  if (sourceMessage !== undefined) requireString(messageId);
  /** @param {{ sourceMessage: DocumentCardSourceMessage | null }} entry */
  const matches = ({ sourceMessage }) =>
    sourceMessage?.client === client && sourceMessage.sessionId === sessionId &&
    (messageId === undefined || sourceMessage.messageId === messageId);
  return { card: matches, amendment: matches };
}

/** @param {AmendmentEntry} entry */
function visibleAmendment(entry) {
  return entry && "amendmentId" in entry ? entry : null;
}

/** @param {AmendmentEntry} entry */
function storedAmendment(entry) {
  return entry && "hidden" in entry ? entry.hidden : visibleAmendment(entry);
}

/** @param {CardEntry | undefined} entry @returns {StoredDocumentCardRecord | null} */
function readCard(entry) {
  if (!entry?.card) return null;
  const amendments = [...(entry.amendments?.values() ?? [])].map(visibleAmendment).filter((amendment) => amendment !== null)
    .sort((a, b) => compareUtf8(a.date, b.date));
  return structuredClone({ ...entry.card, amendments });
}

/** @param {State} state @param {Scope["namespace"]} namespace @param {HideMatcher} match
 * @param {string} reason @param {DocumentCardHideOptions} options */
function hideMatching(state, namespace, match, reason, { purge = false, retainText = false }) {
  let hidden = 0;
  let changed = false;
  for (const [id, entry] of state.documentCards.get(namespace) ?? []) {
    const card = entry.card ?? (purge ? entry.hiddenCard : undefined);
    if (!card) continue;
    if (match.card(card)) {
      if (entry.card) {
        hidden += 1 + [...(entry.amendments?.values() ?? [])].filter(visibleAmendment).length;
        dropCardMemberships(state, namespace, id);
      }
      if (purge) {
        retireCardTitles(state, namespace, id);
        entry.hiddenReason = reason;
        delete entry.hiddenCard;
      } else if (retainText) {
        entry.hiddenCard = card;
      }
      entry.card = null;
      delete entry.embedding;
      delete entry.embeddings;
      if (purge || !retainText) delete entry.amendments;
      entry.revision++;
      changed = true;
      continue;
    }
    if (!match.amendment) continue;
    let changedAmendment = false;
    for (const [amendmentId, value] of entry.amendments ?? []) {
      const visible = entry.card ? visibleAmendment(value) : null;
      const amendment = purge ? storedAmendment(value) : visible;
      if (!amendment || !match.amendment(amendment)) continue;
      entry.amendments?.set(amendmentId, purge ? { hiddenReason: reason } : retainText ? { hidden: amendment } : null);
      if (visible) hidden++;
      changedAmendment = true;
    }
    if (changedAmendment) {
      entry.revision++;
      changed = true;
    }
  }
  return { hidden, changed };
}

// A finished capture links its primary card to the extracted memory. A
// sentence citing the same turn does not inherit that link.
/** @param {State} state @param {Scope["namespace"]} namespace @param {string} sourceMemoryId
 * @param {(source: DocumentCardSourceMessage) => boolean} captured */
export function purgeMemoryCards(state, namespace, sourceMemoryId, captured) {
  const linked = selectorMatcher({ sourceMemoryId });
  return hideMatching(state, namespace, {
    card: card => linked.card(card) || (card.sourceMessage != null && captured(card.sourceMessage)),
  }, "forget", { purge: true });
}

/** @param {State} state @param {Scope["namespace"]} namespace
 * @param {(source: DocumentCardSourceMessage, text: string, wholeMessage: boolean) => boolean} isDeleted */
export function purgeDeletedDocumentSources(state, namespace, isDeleted) {
  /** @param {DocumentCardSourceMessage | null} source @param {string} text @param {boolean} [wholeMessage] */
  const matches = (source, text, wholeMessage = false) => source != null && isDeleted(source, text, wholeMessage);
  return hideMatching(state, namespace, {
    card: ({ sourceMessage, body, sentences }) => matches(sourceMessage, body, true) ||
      (Array.isArray(sentences) && sentences.some(sentence => sentence?.source != null &&
        matches(sentence.source, typeof body === "string" ? body.slice(sentence.start, sentence.end) : ""))),
    amendment: ({ sourceMessage, quote }) => matches(sourceMessage, quote),
  }, "raw_deleted", { purge: true });
}

/** @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts
 * @param {import("@cairn-ink/core/ports").FingerprintKeyProvider} keys @param {boolean} fingerprintKeyEnabled
 * @param {ReturnType<typeof import("./privacy.mjs").createFingerprintProvider>["retainedDigestersForFacts"]} [retainedDigestersForFacts]
 * @param {(state: State, scope: Scope, source: DocumentCardSourceMessage) => Promise<boolean>} [cardSourceForgotten] */
export function createCardEmbeddingWithholding(matchFacts, keys, fingerprintKeyEnabled, retainedDigestersForFacts, cardSourceForgotten) {
  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {boolean} [screenPayload] */
  return async (tx, state, scope, screenPayload = true) => {
    const textFacts = screenPayload ? matchFacts(state.facts, scope).textFacts : [];
    const withholds = textFacts.length ? await createTextWithholding(scope, textFacts, async () => ({
      fingerprintKey: fingerprintKeyEnabled
        ? await (!tx.readOnly && keys.userKeyForWrite ? keys.userKeyForWrite(tx) : keys.userKey(scope.owner)) : null,
      digesters: await (retainedDigestersForFacts
        ? retainedDigestersForFacts(scope.owner, state.facts)
        : keys.retainedDigesters?.(scope.owner)),
    }), true) : undefined;
    return async (/** @type {CardWrite} */ card) => {
      if (state.forgottenSources.size && cardSourceForgotten) {
        if (await cardSourcesForgotten(state, scope, card, cardSourceForgotten)) return true;
      }
      return withholds ? withholds(documentCardEmbeddingPayload(card)) : false;
    };
  };
}

/** @param {State} state @param {Scope} scope @param {CardWrite} card
 * @param {(state: State, scope: Scope, source: DocumentCardSourceMessage) => Promise<boolean>} cardSourceForgotten */
export async function cardSourcesForgotten(state, scope, card, cardSourceForgotten) {
  const rows = state.rows.get(scope.namespace);
  const sources = [
    ...(card.sourceMessage ? [card.sourceMessage] : []),
    ...card.sentences.map(({ source }) => source),
    ...card.sourceMemories.flatMap(({ id }) => rows?.get(id)?.receipts ?? []),
  ];
  for (const source of sources) if (await cardSourceForgotten(state, scope, source)) return true;
  return false;
}

/** @template {{card: CardWrite}} Row
 * @param {Tx} tx @param {State} state @param {Scope} scope
 * @param {Row[]} rows @param {CardEmbeddingWithholding} readWithholding */
export async function screenCardEmbeddingRows(tx, state, scope, rows, readWithholding) {
  if (!rows.length) return rows;
  const withholds = await readWithholding(tx, state, scope);
  const allowed = [];
  for (const row of rows) if (!await withholds(row.card)) allowed.push(row);
  return allowed;
}

/** @param {CardEmbeddingWithholding} readWithholding */
export function createCardEmbeddingEraser(readWithholding) {
  /** @param {Tx} tx @param {Scope} scope @param {import("./unit-of-work.mjs").IssuedRun} run
   * @param {boolean} [screenPayload] */
  return async (tx, scope, run, screenPayload = true) => {
    const { state } = run;
    for (const [namespace, cards] of state.documentCards) {
      const sameNamespace = namespace === scope.namespace;
      // Matching Raw roots can cross namespaces. Text payload facts are scoped.
      if (!sameNamespace && (!state.forgottenSources.size || !state.rawAnchors.size)) continue;
      const entries = [...cards.values()].filter(entry => entry.card && (entry.embedding || entry.embeddings?.size));
      if (!entries.length) continue;
      const withholds = await readWithholding(tx, state, { owner: scope.owner, namespace }, sameNamespace && screenPayload);
      let erased = false;
      for (const entry of entries) {
        if (entry.card && await withholds(entry.card)) {
          delete entry.embedding;
          delete entry.embeddings;
          erased = true;
        }
      }
      if (erased) recordCardWrite(run, namespace);
    }
  };
}

/** @param {ReturnType<typeof import("./fact-match.mjs").createFactMatcher>} matchFacts
 * @param {import("./privacy.mjs").RingKeys} ringKeys */
export function createForgottenReceiptCheck(matchFacts, ringKeys) {
  /** @param {State} state @param {Scope} scope */
  return (state, scope) => {
    const facts = new Map([...state.facts].filter(([, { fact }]) => fact.kind === "text" &&
      fact.origin === "forget" && fact.owner === scope.owner && (fact.namespace ?? null) === scope.namespace));
    if (!facts.size) return undefined;
    const policy = matchFacts(facts, scope);
    /** @type {ReturnType<typeof ringKeys> | undefined} */
    let keys;
    /** @param {import("./unit-of-work.mjs").Entry} entry */
    return async entry => {
      for (const receipt of entry.receipts) {
        if (receipt.excerpt === undefined) continue;
        const digests = await allDigests(receipt.excerpt);
        keys ??= ringKeys(scope.owner);
        for (const key of await keys) digests.push(await coreDigest(receipt.excerpt, key));
        if (policy.withholdsRaw(receipt, digests)) return true;
      }
      return false;
    };
  };
}

/** An amendment from a capture must cite a non-empty slot of that capture's stored outbox in the same session,
 * with no durable denial on the address and no Raw deletion fence on the session.
 * @param {State} state @param {Scope} scope @param {import("@cairn-ink/core/ports").CaptureKey} capture
 * @param {import("@cairn-ink/core/ports").DocumentCardSourceMessage | null | undefined} source */
function amendmentSourceDenied(state, scope, capture, source) {
  const { namespace } = scope;
  if (!source || source.client !== capture.client || source.sessionId !== capture.sessionId ||
      capture.scope?.owner !== scope.owner || capture.scope.namespace !== namespace) return true;
  const claim = state.claims.get(JSON.stringify([capture.client, capture.eventId]));
  if (!claim || claim.key.scope.namespace !== namespace || claim.key.sessionId !== capture.sessionId ||
      !claim.messages?.some(message => message?.id === source.messageId && typeof message.content === "string" &&
        message.content !== "")) return true;
  return sourceDenied(state, namespace, source) || state.rawFences.has(JSON.stringify([namespace, source.client, source.sessionId]));
}

/** @param {Port} port @param {() => number} now
 * @param {CardVisibilityInputs["cardVisibilityInput"]} buildVisibilityInput
 * @param {CardVisibilityInputs["amendmentWithheld"]} amendmentWithheld
 * @param {boolean} searchEnabled
 * @param {CardEmbeddingWithholding} readWithholding
 * @param {ReturnType<typeof createForgottenReceiptCheck>} forgottenReceiptCheck
 * @param {CardVisibilityInputs["amendmentMaskReader"]} [amendmentMaskReader]
 * @returns {DocumentCardStore<StoredDocumentCardRecord> & CardPlacementVisibility} */
export function createDocumentCardStore(port, now, buildVisibilityInput, amendmentWithheld, searchEnabled, readWithholding,
  forgottenReceiptCheck, amendmentMaskReader) {
  const cardVisible = createCardVisibility(buildVisibilityInput);
  /** @param {Tx} tx @param {State} state @param {Scope} scope @param {CardEntry | undefined} entry
   * @param {ReturnType<CardVisibilityInputs["amendmentMaskReader"]> | undefined} readAmendment
   * @param {ReturnType<typeof cardVisible.forScope>} [check] */
  async function readStoredCard(tx, state, scope, entry, readAmendment, check) {
    const card = entry?.card;
    if (!card || cardSourceDenied(state, scope.namespace, card) || hasFutureCitation(state, scope.namespace, card.sourceMemories)) return null;
    // Unchanged citations and direct router cards also inherit durable source denials.
    if (state.forgottenSources.size && await (await readWithholding(tx, state, scope, false))(card)) return null;
    if (hasReplacedCitation(state, card)) {
      if (check ? !await check(card) : !await cardVisible(tx, state, scope, card)) return null;
    } else {
      const checkReceipt = forgottenReceiptCheck(state, scope);
      if (checkReceipt) {
        const rows = state.rows.get(scope.namespace);
        for (const { id } of card.sourceMemories) {
          const memory = rows?.get(id);
          if (memory && await checkReceipt(memory)) return null;
        }
      }
    }
    if (hasMaskedCardFacts(state, scope, [{ card }])) {
      const disposition = await buildVisibilityInput.storedMask(state, scope, card);
      if (disposition === "masked-only" || disposition === "unavailable") return null;
    }
    const record = readCard(entry);
    if (record) {
      const amendments = [];
      for (const amendment of record.amendments) {
        if (sourceDenied(state, scope.namespace, amendment.sourceMessage)) continue;
        if (!readAmendment || await readAmendment(amendment)) amendments.push(amendment);
      }
      record.amendments = amendments;
    }
    return record;
  }

  /** @param {Tx} tx @param {Scope} scope @param {() => HideMatcher} prepare */
  function hideCards(tx, scope, prepare, /** @type {string} */ reason, /** @type {DocumentCardHideOptions} */ options = {}) {
    return port.write(tx, scope, "conditional", () => {
      const namespace = writeNamespace(scope);
      const match = prepare();
      return (getState, _markDirty, run) => {
        const { hidden, changed } = hideMatching(getState(), namespace, match, reason, options);
        if (changed) recordCardWrite(run, namespace);
        return { hidden };
      };
    });
  }

  /** @type {NonNullable<DocumentCardStore<StoredDocumentCardRecord>["visibilityInputs"]>} */
  async function visibilityInputs(tx, scope, refs, { requireRaw = true, newCard, linkedCardProof } = {}) {
    /** @param {NonNullable<typeof newCard>} input */
    function copyInput(input) {
      const { maskedTextKeys, sourceDisposition, ...evidence } = input;
      return { ...structuredClone(evidence), ...(maskedTextKeys !== undefined && { maskedTextKeys }),
        ...(sourceDisposition !== undefined && { sourceDisposition }) };
    }
    return port.read(tx, scope, getState => {
      const requestedScope = copyScope(scope);
      const state = getState();
      const cards = state.documentCards.get(requestedScope.namespace);
      return Promise.all(Array.from(refs, async ref => {
        try {
          if (ref?.type !== "card" || ref.namespace !== requestedScope.namespace ||
              typeof ref.id !== "string" || !ref.id) return null;
          const entry = cards?.get(ref.id);
          if (!entry && newCard?.card.id === ref.id && newCard.card.scope.owner === requestedScope.owner &&
              newCard.card.scope.namespace === requestedScope.namespace) return copyInput(newCard);
          const card = entry?.card;
          if (!entry || !card || card.scope.owner !== requestedScope.owner ||
              card.scope.namespace !== requestedScope.namespace) return null;
          if (linkedCardProof === "page" && (card.title?.includes("\0") || card.body.includes("\0"))) return null;
          const input = await buildVisibilityInput(tx, state, requestedScope, card, requireRaw, undefined, undefined, linkedCardProof);
          if (!input) return null;
          return { ...copyInput(input),
            version: { revision: entry.revision, bodyRevision: entry.bodyRevision } };
        } catch {
          return null;
        }
      }));
    });
  }

  return {
    visibilityInputs,
    async hasMaskedCardFacts(tx, scope, refs) {
      return port.read(tx, scope, getState => {
        const state = getState();
        const cards = state.documentCards.get(scope.namespace);
        return hasMaskedCardFacts(state, scope, refs.flatMap(({ id }) => {
          const entry = cards?.get(id);
          return entry ? [entry] : [];
        }));
      });
    },
    async cardsForMemories(tx, scope, memoryIds) {
      const ids = new Set(snapshotArray(memoryIds, { maxLength: 64 }).map(validateCardId));
      return port.read(tx, scope, getState => {
        const { owner, namespace } = copyScope(scope);
        const entries = getState().documentCards.get(namespace);
        const links = [];
        for (const { card } of entries?.values() ?? []) {
          if (!card || card.scope.owner !== owner || card.scope.namespace !== namespace) continue;
          for (const { id: memoryId } of card.sourceMemories) {
            if (ids.has(memoryId)) links.push({ memoryId, cardId: card.id });
          }
        }
        return links;
      });
    },
    async cardsForMemorySessions(tx, scope, memoryIds, cardIds) {
      const memories = new Set(snapshotArray(memoryIds, { maxLength: 64 }).map(validateCardId));
      const cards = new Set(snapshotArray(cardIds, { maxLength: 24 }).map(validateCardId));
      return port.read(tx, scope, getState => {
        const { owner, namespace } = copyScope(scope);
        const state = getState();
        const rows = state.rows.get(namespace);
        const entries = state.documentCards.get(namespace);
        // One pass over the delivered Memories' receipts; each card is then a single lookup.
        /** @type {Map<string, string[]>} */
        const bySession = new Map();
        for (const memoryId of memories) {
          const sessions = new Set((rows?.get(memoryId)?.receipts ?? [])
            .map(({ client, sessionId }) => JSON.stringify([client, sessionId])));
          for (const key of sessions) bySession.set(key, [...(bySession.get(key) ?? []), memoryId]);
        }
        return [...cards].flatMap(cardId => {
          const card = entries?.get(cardId)?.card;
          const source = card?.sourceMessage;
          if (!card || !source || card.scope.owner !== owner || card.scope.namespace !== namespace) return [];
          return (bySession.get(JSON.stringify([source.client, source.sessionId])) ?? []).map(memoryId => ({ memoryId, cardId }));
        });
      });
    },
    async embeddingBacklog(tx, readSet, options) {
      const { model, dimensions, onlyCardIds } = options;
      /** @type {Map<Scope["namespace"], string[]>} */
      const orderedIds = new Map();
      return port.read(tx, readSet, getState => collectCardEmbeddingBacklog(readSet, options,
        async (scope, after, count) => {
          const entries = getState().documentCards.get(scope.namespace);
          if (!entries) return [];
          let ids = orderedIds.get(scope.namespace);
          if (!ids) {
            ids = [...new Set(onlyCardIds ?? entries.keys())].filter(id => entries.get(id)?.card).sort(compareUtf8);
            orderedIds.set(scope.namespace, ids);
          }
          const start = ids.findIndex(id => compareUtf8(id, after) > 0);
          if (start < 0) return [];
          return ids.slice(start, start + count).flatMap(id => {
            const entry = entries.get(id);
            if (!entry?.card) return [];
            const { title, body, contentHash } = entry.card, existing = cardEmbedding(entry, model);
            return [{ id, title, body, contentHash, bodyRevision: entry.bodyRevision,
              hasVector: existing?.textVersion === DOCUMENT_CARD_SEARCH_TEXT_VERSION &&
                existing.contentHash === contentHash && usableCardEmbedding(existing.vector, dimensions) }];
          });
        },
        async (scope, examined) => {
          const candidates = examined.filter(row => !row.hasVector);
          if (!candidates.length) return candidates;
          const inputs = await visibilityInputs(tx, scope,
            candidates.map(({ id }) => ({ type: "card", id, namespace: scope.namespace })));
          const state = getState(), entries = state.documentCards.get(scope.namespace);
          const withholds = await readWithholding(tx, state, scope);
          const request = tx.readOnly ? inputs.find(input => input !== null) : undefined;
          const check = request ? documentCardVisible.forRequest(request) : documentCardVisible;
          const visible = await Promise.all(inputs.map(async (input, i) => {
            const card = entries?.get(candidates[i].id)?.card;
            return input !== null && card != null && (await check(input)).visible && !await withholds(card);
          }));
          return candidates.filter((_, i) => visible[i]);
        }));
    },

    putEmbedding(tx, scope, ref, contentHash, embedding) {
      return port.write(tx, scope, "conditional", () => {
        const requested = copyScope(scope), { id, bodyRevision, scope: refScope } = ref;
        const sameScope = requested.owner === refScope.owner && requested.namespace === refScope.namespace;
        validateCardId(id);
        const { model, dimensions } = embedding;
        validateCardEmbeddingTarget(model, dimensions);
        const vector = readEmbedding(embedding.vector, "passage").map(Math.fround);
        if (!usableCardEmbedding(vector, dimensions)) throw new CoreError("invalid_input");
        return async (getState, _markDirty, run) => {
          const entry = sameScope ? getState().documentCards.get(requested.namespace)?.get(id) : undefined;
          if (!entry) return "stale";
          if (!entry.card) return "hidden";
          // The write queue holds this slot through the last visibility check and the store.
          const [input] = await visibilityInputs(tx, requested, [{ type: "card", id, namespace: requested.namespace }]);
          if (!input || !(await documentCardVisible.forRequest(input)(input)).visible) return "hidden";
          const withholds = await readWithholding(tx, getState(), requested);
          if (await withholds(entry.card)) return "hidden";
          if (entry.bodyRevision !== bodyRevision || entry.card.contentHash !== contentHash) return "stale";
          const existing = cardEmbedding(entry, model);
          if (existing?.textVersion !== DOCUMENT_CARD_SEARCH_TEXT_VERSION || existing.contentHash !== contentHash ||
              existing.vector.length !== dimensions || vector.some((value, i) => value !== existing.vector[i])) {
            const indexed = { vector, contentHash, textVersion: DOCUMENT_CARD_SEARCH_TEXT_VERSION };
            if (!entry.embedding || entry.embedding.model === model) {
              entry.embedding = { model, ...indexed };
            } else {
              entry.embeddings ??= new Map();
              entry.embeddings.set(model, indexed);
            }
            // Commit the vector without invalidating the lexical projection.
            run.stateWritten = true;
          }
          return "stored";
        };
      });
    },

    async put(tx, scope, card, embedding) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        const copy = structuredClone(card);
        validateCardId(copy?.id);
        requireString(copy.contentHash);
        if (copy.scope?.owner !== tx.owner || copy.scope.namespace !== namespace) throw new CoreError("invalid_input");
        if (!Array.isArray(copy.sourceMemories) || !Array.isArray(copy.stale)) throw new CoreError("invalid_input");
        Reflect.deleteProperty(copy, "amendments");
        copy.stale = copy.stale.map(({ memoryId, replacementMemoryId }) => ({ memoryId, replacementMemoryId }));
        /** @type {CardEntry["embedding"]} */
        let indexedEmbedding;
        if (searchEnabled && embedding) {
          requireString(embedding.model);
          const vector = readEmbedding(embedding.vector, "passage");
          if (!vector.length) throw new CoreError("invalid_input");
          indexedEmbedding = { model: embedding.model, vector,
            textVersion: DOCUMENT_CARD_SEARCH_TEXT_VERSION, contentHash: copy.contentHash };
        }
        return async (getState, _markDirty, run) => {
          // A capture finished in this transaction may cite only its lease's unchanged, non-empty messages.
          assertCaptureCardSources(run, [copy.sourceMessage, ...(copy.sentences ?? []).map(sentence => sentence.source)]);
          const state = getState();
          const cards = state.documentCards.get(namespace) ?? new Map();
          const previous = cards.get(copy.id);
          if (previous && !previous.card) return { status: "tombstoned" };
          // A later correction cannot make a citation written before its text valid.
          if (hasFutureCitation(state, namespace, copy.sourceMemories)) throw new CoreError("invalid_input");
          if (previous?.card?.contentHash === copy.contentHash) return { status: "unchanged" };
          const bodyChanged = previous?.card?.body !== copy.body;
          const titleChanged = previous?.card?.title !== copy.title;
          if (previous?.card) {
            if (previous.card.origin === undefined) Reflect.deleteProperty(copy, "origin");
            else Object.assign(copy, { origin: previous.card.origin });
            copy.sourceMemories = updateMemoryLinks(state, copy.scope, previous.card.sourceMemories,
              copy.sourceMemories, bodyChanged, !!(previous.card.sourceMessage && copy.sourceMessage));
          }
          if (indexedEmbedding && await (await readWithholding(tx, state, copy.scope))(copy)) indexedEmbedding = undefined;
          const createdAtMs = previous?.createdAtMs ?? now();
          validateTime(createdAtMs);
          let searchIndex;
          if (searchEnabled) {
            const updatedAtMs = previous ? now() : createdAtMs;
            validateTime(updatedAtMs);
            searchIndex = { updatedAtUs: writeTime(updatedAtMs).updatedAtUs };
          }
          if (previous) dropCardPlacement(state, namespace, copy.id);
          cards.set(copy.id, { ...previous, card: copy, createdAtMs, ...searchIndex,
            embedding: indexedEmbedding, embeddings: undefined,
            revision: (previous?.revision ?? 0) + 1,
            bodyRevision: (previous?.bodyRevision ?? 0) + Number(bodyChanged || titleChanged),
          });
          state.documentCards.set(namespace, cards);
          recordCardWrite(run, namespace);
          return { status: previous ? "replaced" : "inserted" };
        };
      });
    },

    async linkMemories(tx, callerScope, cardId, links) {
      const scope = copyScope(callerScope);
      return port.write(tx, scope, "conditional", () => {
        validateCardId(cardId);
        const incoming = snapshotArray(links).map((link) => {
          if (!link || typeof link !== "object") throw new CoreError("invalid_input");
          const { id, revision } = link;
          requireString(id);
          if (!Number.isSafeInteger(revision) || revision < 0) throw new CoreError("invalid_input");
          return { id, revision };
        });
        return async (getState, _markDirty, run) => {
          const state = getState();
          const entry = state.documentCards.get(scope.namespace)?.get(cardId);
          if (!entry) return { status: "not_found" };
          if (!entry.card) return { status: "tombstoned" };
          if (hasFutureCitation(state, scope.namespace, incoming)) throw new CoreError("invalid_input");
          const existing = entry.card.sourceMemories;
          const sourceMemories = updateMemoryLinks(state, scope, existing, incoming, false, true);
          if (sourceMemories.length === existing.length && sourceMemories.every(({ id, revision }, index) =>
            id === existing[index].id && revision === existing[index].revision)) return { status: "unchanged" };
          entry.card = { ...entry.card, sourceMemories };
          if (state.forgottenSources.size && (entry.embedding || entry.embeddings?.size) &&
              await (await readWithholding(tx, state, scope, false))(entry.card)) {
            delete entry.embedding;
            delete entry.embeddings;
          }
          entry.revision++;
          recordCardWrite(run, scope.namespace);
          return { status: "linked" };
        };
      });
    },

    async amend(tx, callerScope, cardId, amendment, options) {
      const scope = copyScope(callerScope);
      return port.write(tx, scope, "conditional", () => {
        validateCardId(cardId);
        const copy = structuredClone(amendment);
        requireString(copy?.amendmentId);
        const capture = options?.capture && structuredClone(options.capture);
        return (getState, _markDirty, run) => {
          const state = getState();
          const entry = state.documentCards.get(scope.namespace)?.get(cardId);
          if (!entry?.card) return { status: "hidden_card" };
          if (capture && amendmentSourceDenied(state, scope, capture, copy.sourceMessage)) return { status: "hidden_card" };
          const amendments = entry.amendments ??= new Map();
          if (amendments.has(copy.amendmentId)) return { status: "unchanged" };
          amendments.set(copy.amendmentId, copy);
          entry.revision++;
          recordCardWrite(run, scope.namespace);
          return { status: "inserted" };
        };
      });
    },

    async hideAmendment(tx, callerScope, cardId, amendmentId, reason, { purge = false } = {}) {
      const scope = copyScope(callerScope);
      return port.write(tx, scope, "conditional", () => {
        validateCardId(cardId);
        requireString(amendmentId);
        return (getState, _markDirty, run) => {
          const entry = getState().documentCards.get(scope.namespace)?.get(cardId);
          if (!entry?.amendments) return;
          const value = entry.amendments.get(amendmentId) ?? null;
          if (!(purge ? storedAmendment(value) : entry.card && visibleAmendment(value))) return;
          entry.amendments.set(amendmentId, purge ? { hiddenReason: reason } : null);
          entry.revision++;
          recordCardWrite(run, scope.namespace);
        };
      });
    },

    async hide(tx, scope, cardId, reason) {
      await hideCards(tx, scope, () => {
        validateCardId(cardId);
        return { card: ({ id }) => id === cardId };
      }, reason);
    },

    async hideWhere(tx, scope, selector, reason, options) {
      return hideCards(tx, scope, () => selectorMatcher(selector), reason, options);
    },

    async purgeById(tx, scope, cardId, reason) {
      await hideCards(tx, scope, () => {
        validateCardId(cardId);
        return { card: ({ id }) => id === cardId };
      }, reason, { purge: true });
    },

    async listForPurge(tx, scope, selectors, action) {
      return port.read(tx, scope, async getState => {
        const state = getState();
        const factIds = new Set(action?.factIds);
        const facts = new Map([...state.facts].filter(([, { fact, factId }]) =>
          factIds.has(factId) && fact.origin === "forget" &&
          fact.owner === scope.owner && (fact.namespace ?? null) === scope.namespace));
        const matches = selectors?.map(selectorMatcher);
        const candidates = [];
        for (const entry of state.documentCards.get(scope.namespace)?.values() ?? []) {
          const card = entry.card ?? entry.hiddenCard;
          if (!card) continue;
          const selected = matches === undefined || matches.some(({ card: match }) => match(card));
          const amendments = [];
          for (const value of entry.amendments?.values() ?? []) {
            const amendment = storedAmendment(value);
            if (!amendment || (!selected && !matches?.some(({ amendment: match }) => match?.(amendment)))) continue;
            const { amendmentId, sourceMessage } = amendment;
            const sourceWithheld = await amendmentWithheld(tx, state, scope, sourceMessage, facts).catch(() => false);
            amendments.push({ amendmentId, sourceMessage, sourceWithheld });
          }
          if (!selected && amendments.length === 0) continue;
          const input = selected ? await buildVisibilityInput(tx, state, scope, card, false, facts) : null;
          candidates.push(structuredClone({ cardId: card.id, input, amendments }));
        }
        return candidates;
      });
    },

    async markStale(tx, scope, cardId, { memoryId, replacementMemoryId }) {
      return port.write(tx, scope, "conditional", () => {
        const namespace = writeNamespace(scope);
        validateCardId(cardId);
        requireString(memoryId);
        requireString(replacementMemoryId);
        const stale = { memoryId, replacementMemoryId };
        return (getState, _markDirty, run) => {
          const entry = getState().documentCards.get(namespace)?.get(cardId);
          if (!entry?.card || entry.card.stale.some((item) =>
            item.memoryId === memoryId && item.replacementMemoryId === replacementMemoryId)) return;
          entry.card = { ...entry.card, stale: [...entry.card.stale, stale] };
          entry.revision++;
          recordCardWrite(run, namespace);
        };
      });
    },

    async get(tx, scope, cardId) {
      return port(tx, scope, false, state =>
        readStoredCard(tx, state, scope, state.documentCards.get(scope.namespace)?.get(cardId), amendmentMaskReader?.(state, scope)));
    },

    async list(tx, scope) {
      return port(tx, scope, false, async state => {
        const entries = state.documentCards.get(scope.namespace)?.values() ?? [];
        const check = cardVisible.forScope(tx, state, scope);
        const readAmendment = amendmentMaskReader?.(state, scope);
        const cards = await Promise.all(Array.from(entries, entry => readStoredCard(tx, state, scope, entry, readAmendment, check)));
        return cards.filter(card => card !== null);
      });
    },

  };
}

/** @param {CardEntry} entry @param {string} model */
export function cardEmbedding({ embedding, embeddings }, model) {
  return embedding?.model === model ? embedding : embeddings?.get(model);
}
