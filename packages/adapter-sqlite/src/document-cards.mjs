import { collectCardEmbeddingBacklog, documentCardVisible, usableCardEmbedding,
  validateCardEmbeddingTarget } from "@cairn-ink/core/routing";
import { advanceCardGeneration, cardColumns, cardWhere, copyCardSource, decodeCard, decodeCardAmendment,
  decodeCardVector, deleteCardVectors, DOCUMENT_CARD_SEARCH_TEXT_VERSION, encodeCardVector, putCardVector,
  cardsOfMemory, eachOnce, readCardAmendments, readCardLinks, readCardRow, readCardSource, readCardVectorCheck, recordCardVectorCheck,
  sourceKeys, unionCardLinks, writeCardLinks } from "./document-card-rows.mjs";
import { maskedOutcome, sourceDisposition } from "./masked-read.mjs";
import { decodeJson, readEntry } from "./memory-rows.mjs";
import { opaqueSessionHash } from "./migrate/raw-privacy.mjs";
import { exactScope, placementPort } from "./placement-visibility.mjs";
import { placementArray } from "./placement-input.mjs";
import { copySession } from "./raw-rows.mjs";
import { invalidInput, ownerKey, scopeKey, validateId, writeFence, writeTime } from "./storage-values.mjs";
import { memoryCorrectionEvidence, readFacts } from "./suppressions.mjs";
import { eraseContextDocuments } from "./context-lexical.mjs";
import { clearCardPlacement } from "./topic-card-placement.mjs";
import { isNativeSqliteError } from "./errors.mjs";

/** @import { CardPlacementVisibility, DocumentCardHideSelector, DocumentCardSourceMessage, DocumentCardStore,
 * ItemRef, Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { MaskCheck } from "./masked-read.mjs" */
/** @import { CardKey, CardWrite, CheckItem, MemoryKey } from "./document-card-rows.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @typedef {ReturnType<typeof import("./document-card-visibility.mjs").createCardVisibility>} Visibility */
/** @typedef {ReturnType<typeof import("./index-revisions.mjs").createIndexRevisions>} Index */
/** @typedef {Parameters<NonNullable<DocumentCardStore<StoredDocumentCardRecord>["visibilityInputs"]>>[3] &
 * { stopped?: () => boolean, forVectors?: boolean, originalOnly?: boolean }} VisibilityOptions */
/** @typedef {{ cards: Set<string>, amendments: Map<string, Set<string>> }} Selection */

const write = { write: true };
// A saved message checks vectors for this long.
const VECTOR_CHECK_MS = 100;

/** @param {Connection} db @param {Scope} scope @param {CardWrite["sourceMemories"]} links */
function rejectFutureLinks(db, scope, links) {
  for (const { id, revision } of links) {
    const row = readEntry(db, scope, id)?.row;
    if (row && revision > row.revision) invalidInput();
  }
}

/** @param {Connection} db @param {Scope} scope @param {CardWrite["sourceMemories"]} previous
 * @param {CardWrite["sourceMemories"]} incoming @param {boolean} bodyChanged @param {boolean} union */
function updateLinks(db, scope, previous, incoming, bodyChanged, union) {
  if (!previous.length || (bodyChanged && !union)) return incoming;
  const facts = readFacts(db, scope);
  const pinned = new Set();
  const retained = previous.filter(link => {
    const { correctedRevisions, unresolvedCorrection } = memoryCorrectionEvidence(facts, readEntry(db, scope, link.id), link);
    const corrected = unresolvedCorrection || correctedRevisions.includes(link.revision);
    if (corrected && !bodyChanged) {
      pinned.add(link.id);
      return true;
    }
    return union && !corrected;
  });
  return unionCardLinks(incoming.filter(link => !pinned.has(link.id)), retained);
}

/** @param {unknown} input */
function requireText(input) {
  if (typeof input !== "string" || !input || /[\u0000\uD800-\uDFFF]/u.test(input)) invalidInput();
}

/** @returns {Selection} */
function cardSelection() {
  return { cards: new Set(), amendments: new Map() };
}

/** @param {Selection} selection @param {string} id @param {string} amendmentId */
function addAmendment({ amendments }, id, amendmentId) {
  if (!amendments.has(id)) amendments.set(id, new Set());
  amendments.get(id)?.add(amendmentId);
}

/** @param {Connection} db @param {Scope} scope @param {ReturnType<typeof copySession>} source
 * @param {Selection} selected @param {string} [messageId]
 * @param {import("./suppressions.mjs").SessionHasher} [hashSession]
 * @param {{memoryId: string, span?: {start: number, end: number}, skipAmendments?: boolean}} [receipt] */
function selectAddress(db, scope, source, selected, messageId, hashSession, receipt) {
  const alias = hashSession && opaqueSessionHash(source.sessionId);
  const exact = messageId === undefined ? "" : " AND message_key = ?";
  const memory = receipt ? ` AND EXISTS (SELECT 1 FROM cairn_document_card_memories m
    WHERE (m.owner_id, m.namespace_key, m.card_id) = (s.owner_id, s.namespace_key, s.card_id) AND m.memory_id = ?)` : "";
  const where = exactScope + " AND client_key = ?" + (alias ? "" : " AND session_key = ?") + exact + memory;
  const keys = [...scopeKey(scope), JSON.stringify(source.client), ...(alias ? [] : [JSON.stringify(source.sessionId)]),
    ...(messageId === undefined ? [] : [JSON.stringify(messageId)]), ...(receipt ? [receipt.memoryId] : [])];
  const span = receipt?.span;
  const matches = (/** @type {import("node:sqlite").SQLOutputValue} */ sessionKey) =>
    !alias || hashSession?.(scope, source.client, decodeJson(sessionKey)) === alias;
  for (const { card_id, session_key } of db.prepare(`SELECT DISTINCT card_id, session_key
    FROM cairn_document_card_sources s WHERE ${where}${span ? " AND start_utf16 < ? AND end_utf16 > ?" : ""}`)
    .all(...keys, ...(span ? [span.end, span.start] : []))) {
    if (matches(session_key)) selected.cards.add(String(card_id));
  }
  if (receipt?.skipAmendments) return;
  for (const { card_id, amendment_id, session_key } of db.prepare(`SELECT card_id, amendment_id, session_key FROM cairn_document_card_amendments s
    WHERE ${where} AND state != 'purged'`).all(...keys)) {
    if (matches(session_key)) addAmendment(selected, String(card_id), String(amendment_id));
  }
}

/** @param {Connection} db @param {Scope} scope @param {DocumentCardHideSelector} selector @param {Selection} selected */
function selectWhere(db, scope, { sourceMemoryId, sourceMessage, session }, selected) {
  if ([sourceMemoryId, sourceMessage, session].filter(value => value !== undefined).length !== 1) invalidInput();
  if (sourceMemoryId !== undefined) {
    validateId(sourceMemoryId);
    for (const { card_id } of db.prepare(`SELECT card_id FROM cairn_document_card_memories
      WHERE ${exactScope} AND memory_id = ?`).all(...scopeKey(scope), sourceMemoryId)) selected.cards.add(String(card_id));
  } else if (sourceMessage !== undefined) {
    const source = copyCardSource(sourceMessage);
    selectAddress(db, scope, source, selected, source.messageId);
  } else {
    selectAddress(db, scope, copySession(/** @type {NonNullable<typeof session>} */ (session)), selected);
  }
}

/** @param {Connection} db @param {Scope} scope @param {string} id */
function changeRevision(db, scope, id) {
  db.prepare(`UPDATE cairn_document_cards SET revision = revision + 1 WHERE ${exactScope} AND id = ?`)
    .run(...scopeKey(scope), id);
}

/** @param {Connection} db @param {Scope} scope @param {Pick<CardWrite, "id" | "sourceMessage" | "sentences">} card */
function replaceSources(db, scope, { id, sourceMessage, sentences }) {
  const keys = [...scopeKey(scope), id];
  db.prepare(`DELETE FROM cairn_document_card_sources WHERE ${cardWhere}`).run(...keys);
  const add = db.prepare("INSERT INTO cairn_document_card_sources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  if (sourceMessage) add.run(...keys, 0, ...sourceKeys(sourceMessage), null, null);
  for (const [i, { start, end, source }] of sentences.entries()) {
    add.run(...keys, i + 1, ...sourceKeys(source), start, end);
  }
}

/** @param {Connection} db @param {Scope} scope @param {Selection} selected @param {string} reason
 * @param {boolean} erase @param {boolean} supportsCardVectors
 * @param {(db: Connection, scope: Scope, id: string) => unknown} dropPlacement
 */
function hideSelection(db, scope, selected, reason, erase, supportsCardVectors, dropPlacement) {
  requireText(reason);
  const keys = scopeKey(scope);
  const ids = new Set([...selected.cards, ...selected.amendments.keys()]);
  const card = db.prepare(`UPDATE cairn_document_cards SET state = ?, hidden_reason = ?, revision = revision + 1
    ${erase ? ", title = NULL, body = NULL, content_hash = NULL, stale = NULL" : ""}
    WHERE ${exactScope} AND id = ? AND state ${erase ? "!= 'purged'" : "= 'active'"}`);
  const amendment = db.prepare(`UPDATE cairn_document_card_amendments SET state = ?, hidden_reason = ?
    ${erase ? ", sentence = NULL, quote = NULL" : ""}
    WHERE ${cardWhere} AND state ${erase ? "!= 'purged'" : "= 'active'"} AND amendment_id = ?`);
  const state = erase ? "purged" : "hidden";
  let hidden = 0, changed = false;
  for (const id of ids) {
    const parent = readCardRow(db, scope, id);
    if (!parent || parent.state === "purged" || (!erase && parent.state !== "active")) continue;
    const cardSelected = selected.cards.has(id);
    if (cardSelected) {
      card.run(state, reason, ...keys, id);
      if (supportsCardVectors) deleteCardVectors(db, scope, id);
      if (parent.state === "active") hidden++;
      dropPlacement?.(db, scope, id);
      if (erase) {
        db.prepare(`DELETE FROM cairn_document_card_sources WHERE ${cardWhere}`).run(...keys, id);
        db.prepare(`DELETE FROM cairn_document_card_memories WHERE ${cardWhere}`).run(...keys, id);
      }
      changed = true;
    }
    let amendmentChanged = false;
    for (const row of readCardAmendments(db, scope, id, erase)) {
      const amendmentId = String(row.amendment_id);
      if (!cardSelected && !selected.amendments.get(id)?.has(amendmentId)) continue;
      amendment.run(state, reason, ...keys, id, amendmentId);
      if (parent.state === "active" && row.state === "active") hidden++;
      amendmentChanged = true;
    }
    if (amendmentChanged && !cardSelected) {
      changeRevision(db, scope, id);
      changed = true;
    }
  }
  return { hidden, changed };
}

/** @param {Connection} db @param {Scope} scope @param {string} memoryId
 * @param {DocumentCardSourceMessage | undefined} address @param {boolean} addressDenied
 * @param {readonly import("./memory-rows.mjs").ArchivedSpan[]} spans */
export function scrubMigratedReceiptCards(db, scope, memoryId, address, addressDenied, spans) {
  const selection = cardSelection();
  if (address && (addressDenied || !spans.some(span => span.sessionId === address.sessionId))) {
    selectAddress(db, scope, address, selection, address.messageId, undefined, addressDenied ? undefined : { memoryId });
  }
  for (const span of spans) {
    selectAddress(db, scope, span, selection, span.messageId, undefined, { memoryId, span, skipAmendments: !address });
  }
  if (!selection.cards.size && !selection.amendments.size) return;
  const vectors = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'cairn_document_card_vectors'").get();
  const { changed } = hideSelection(db, scope, selection, "source_withheld", true, vectors, clearCardPlacement);
  if (changed) {
    for (const id of new Set([...selection.cards, ...selection.amendments.keys()])) {
      eraseContextDocuments(db, scopeKey(scope)[1], id);
    }
    advanceCardGeneration(db, scope);
  }
}

/** @param {Port} port @param {Index} index @param {Visibility} visibility @param {() => number} now
 * @param {(db: Connection, scope: Scope, id: string) => unknown} dropPlacement
 * @param {boolean} supportsCardVectors
 * @param {import("./suppressions.mjs").SessionHasher} [legacyHashSession]
 * @param {() => void} [invalidateCardVectors]
 * @param {ReturnType<typeof import("./capture.mjs").amendmentSourceCheck>} [amendmentSourceDenied]
 * @param {typeof import("./capture.mjs").assertCaptureCardSources} [assertCardSources] Passed in rather than
 * imported: an import of capture.mjs here closes a module cycle that changes the adapter's load order.
 * @param {() => number} [monotonicMs]
 */
export function createDocumentCards(port, index, visibility, now, dropPlacement, supportsCardVectors,
  legacyHashSession, invalidateCardVectors, amendmentSourceDenied, assertCardSources, monotonicMs = () => performance.now()) {
  const access = placementPort(port);

  /** @param {Connection} db @param {Tx} tx @param {Scope} scope */
  function changed(db, tx, scope) {
    advanceCardGeneration(db, scope);
    index.advanceDerived(db, tx);
    invalidateCardVectors?.();
  }

  /** @param {Connection} db @param {Scope} scope @param {NonNullable<ReturnType<typeof readCardRow>>} row
   * @param {ReturnType<Visibility["storedReader"]>} readable */
  function record(db, scope, row, readable) {
    const card = decodeCard(db, scope, row);
    /** @type {MaskCheck[]} */
    const checks = [];
    if (!readable.card(card, checks)) return null;
    const amendments = readCardAmendments(db, scope, card.id).map(decodeCardAmendment).flatMap(amendment => {
      /** @type {MaskCheck[]} */
      const checks = [];
      return readable.amendment(amendment, checks) ? [{ amendment, checks }] : [];
    });
    return { card, amendments, checks };
  }

  /** @param {NonNullable<ReturnType<typeof record>>} candidate
   * @param {ReturnType<Visibility["storedReader"]>["masked"]} masked */
  async function visibleRecord({ card, checks, amendments }, masked) {
    if ((checks.length && await maskedOutcome(checks) !== "clear") || await masked?.(card)) return null;
    const visible = [];
    for (const { amendment, checks } of amendments) {
      if (!checks.length || await maskedOutcome(checks) === "clear") visible.push(amendment);
    }
    return { ...card, amendments: visible };
  }

  /** @param {Connection} db @param {Tx} tx @param {Scope} scope @param {Selection} selection
   * @param {string} reason @param {boolean} erase */
  function hide(db, tx, scope, selection, reason, erase) {
    const result = hideSelection(db, scope, selection, reason, erase, supportsCardVectors, dropPlacement);
    if (result.changed) changed(db, tx, scope);
    return { hidden: result.hidden };
  }

  /** @param {Tx} tx @param {Scope} callerScope @param {readonly ItemRef[]} refs @param {VisibilityOptions} [options] */
  async function visibilityInputs(tx, callerScope, refs, { newCard, stopped, forVectors, originalOnly = false, linkedCardProof } = {}) {
    const candidates = await access(tx, callerScope, {}, (db, scope) => {
      // Raw is always available on SQLite. Provider refreshes with
      // requireRaw: false still use the same live evidence for existing cards.
      const build = visibility.inputReader(db, scope, originalOnly);
      const withholds = forVectors ? visibility.vectorPayloadReader(db, scope, originalOnly) : undefined;
      return Array.from({ length: refs.length }, (_, i) => {
        if (stopped?.()) return null;
        try {
          const ref = refs[i];
          if (ref?.type !== "card" || ref.namespace !== scope.namespace || typeof ref.id !== "string" ||
              !ref.id || /[\u0000\uD800-\uDFFF]/u.test(ref.id)) return null;
          const row = readCardRow(db, scope, ref.id);
          if (!row && newCard?.card.id === ref.id && newCard.card.scope.owner === scope.owner &&
              newCard.card.scope.namespace === scope.namespace) return { input: structuredClone(newCard) };
          if (row?.state !== "active") return null;
          const card = decodeCard(db, scope, row);
          if (linkedCardProof === "page") {
            // Some drivers truncate TEXT at a stored NUL. Compare the
            // projected strings with the actual bytes before returning them.
            // Node can bind an empty Uint8Array as SQL NULL.
            const encode = new TextEncoder();
            const exact = db.prepare(`SELECT instr(CAST(title AS BLOB), x'00') = 0
              AND instr(CAST(body AS BLOB), x'00') = 0
              AND CAST(title AS BLOB) = COALESCE(?, x'')
              AND CAST(body AS BLOB) = COALESCE(?, x'') AS verified
              FROM cairn_document_cards WHERE ${exactScope} AND id = ?`).get(
              encode.encode(card.title), encode.encode(card.body), ...scopeKey(scope), ref.id);
            if (exact?.verified !== 1) return null;
          }
          /** @type {MaskCheck[]} */
          const checks = [];
          if (withholds?.(card, checks)) return null;
          const input = build(card);
          if (!input) return null;
          return { input: linkedCardProof ? { ...input,
            version: { revision: Number(row.revision), bodyRevision: Number(row.body_revision) },
          } : input, checks };
        } catch (error) {
          if (linkedCardProof && isNativeSqliteError(error)) throw error;
          return null;
        }
      });
    });
    return Promise.all(candidates.map(async candidate => {
      if (!candidate || stopped?.()) return null;
      const { input, checks } = candidate;
      const source = input.sourceDisposition;
      const payload = checks?.length ? sourceDisposition(checks) : undefined;
      if (input.card.origin === "manual" || input.card.origin === "import") {
        // Core handles authored text. SQLite also qualifies any retained
        // source bindings and the vector's sentence payload.
        if ((source || payload) && (await documentCardVisible({ ...input, maskedTextKeys: undefined })).visible &&
            (await (typeof source === "function" ? source() : source) || await payload?.())) return null;
      } else if (payload) {
        input.sourceDisposition = async () => await (typeof source === "function" ? source() : source) ?? await payload();
      }
      return input;
    }));
  }

  /** @type {Pick<DocumentCardStore<StoredDocumentCardRecord>, "embeddingBacklog" | "putEmbedding">} */
  const embeddings = {
    embeddingBacklog(tx, readSet, options) {
      const { model, dimensions, onlyCardIds } = options;
      const ids = onlyCardIds ?? [];
      return collectCardEmbeddingBacklog(readSet, options, (scope, after, count) => {
        const restrictIds = onlyCardIds !== undefined ? `AND c.id IN (${ids.map(() => "?").join(", ")})` : "";
        return access(tx, scope, {}, db => db.prepare(`SELECT c.id, c.title, c.body, c.content_hash, c.body_revision, v.vector
          FROM cairn_document_cards c LEFT JOIN cairn_document_card_vectors v
            ON (v.owner_id, v.namespace_key, v.card_id) = (c.owner_id, c.namespace_key, c.id)
            AND v.model = ? AND v.text_version = ? AND v.content_hash = c.content_hash AND v.dimensions = ?
          WHERE c.owner_id = ? AND c.namespace_key = ? AND c.state = 'active' AND c.id > ? ${restrictIds}
          ORDER BY c.id LIMIT ?`).all(model, DOCUMENT_CARD_SEARCH_TEXT_VERSION, dimensions, ...scopeKey(scope), after, ...ids, count)
          .map(row => ({ id: String(row.id), title: String(row.title), body: String(row.body),
            bodyRevision: Number(row.body_revision), contentHash: String(row.content_hash),
            hasVector: usableCardEmbedding(decodeCardVector(row.vector, dimensions), dimensions) })));
      }, async (scope, examined) => {
        const candidates = examined.filter(row => !row.hasVector);
        if (!candidates.length) return candidates;
        const inputs = await visibilityInputs(tx, scope, candidates.map(({ id }) => ({ type: "card", id, namespace: scope.namespace })),
          { forVectors: true });
        const request = tx.readOnly ? inputs.find(input => input !== null) : undefined;
        const check = request ? documentCardVisible.forRequest(request) : documentCardVisible;
        const visible = await Promise.all(inputs.map(async input => input !== null && (await check(input)).visible));
        return candidates.filter((_, i) => visible[i]);
      });
    },

    async putEmbedding(tx, callerScope, ref, contentHash, embedding) {
      const { id, bodyRevision, scope: refScope } = ref;
      const scope = { owner: callerScope.owner, namespace: callerScope.namespace };
      const sameScope = scope.owner === refScope.owner && scope.namespace === refScope.namespace;
      validateId(id);
      validateCardEmbeddingTarget(embedding.model, embedding.dimensions);
      const vector = encodeCardVector(embedding);
      if (vector.dimensions !== embedding.dimensions ||
          !usableCardEmbedding(decodeCardVector(vector.bytes, vector.dimensions), vector.dimensions)) invalidInput();
      while (true) {
        const current = await access(tx, scope, write, db => {
          const row = sameScope ? readCardRow(db, scope, id) : undefined;
          return { row, fence: writeFence(db) };
        });
        if (!current.row) return "stale";
        if (current.row.state !== "active") return "hidden";
        const [input] = await visibilityInputs(tx, scope, [{ type: "card", id, namespace: scope.namespace }], { forVectors: true });
        if (!input || !(await documentCardVisible.forRequest(input)(input)).visible) return "hidden";
        const result = await access(tx, scope, write, db => {
          // Other port calls in this Tx can run while the visibility verdict awaits.
          // The writer lock excludes other transactions. Retry after any local write.
          if (writeFence(db) !== current.fence) return null;
          if (current.row?.content_hash !== contentHash || current.row.body_revision !== bodyRevision) return "stale";
          if (putCardVector(db, scope, id, contentHash, vector)) invalidateCardVectors?.();
          return "stored";
        });
        if (result !== null) return result;
      }
    },
  };

  /** @param {Connection} db @param {Scope} scope @param {NonNullable<ReturnType<typeof readCardRow>>} row
   * @param {ReturnType<typeof encodeCardVector>} vector */
  function prepareVector(db, scope, row, vector) {
    const card = decodeCard(db, scope, row);
    /** @type {MaskCheck[]} */
    const checks = [];
    if (visibility.vectorPayloadReader(db, scope, false)(card, checks) ||
        visibility.vectorSourceReader(db, scope, false)(card, checks)) return;
    if (checks.length) return { checks, id: card.id, hash: card.contentHash, revision: row.revision, vector, fence: writeFence(db) };
    if (putCardVector(db, scope, card.id, card.contentHash, vector)) invalidateCardVectors?.();
  }

  /** @type {DocumentCardStore<StoredDocumentCardRecord> & CardPlacementVisibility} */
  const store = {
    ...(supportsCardVectors && embeddings),
    async put(tx, callerScope, input, embedding) {
      const snapshot = await access(tx, callerScope, write, (db, scope) => {
        const { id, title, body, contentHash, date, sourceMessage, origin, sentences, stale } = input;
        validateId(id);
        requireText(contentHash);
        if (input.scope?.owner !== scope.owner || input.scope?.namespace !== scope.namespace ||
            typeof title !== "string" || typeof body !== "string" || (date !== null && !Number.isSafeInteger(date)) ||
            (origin !== undefined && origin !== "router" && origin !== "manual" && origin !== "import") ||
            !Array.isArray(sentences) || !Array.isArray(stale)) invalidInput();
        // A capture finished in this transaction may cite only its lease's unchanged, non-empty messages.
        assertCardSources?.(tx, [sourceMessage, ...sentences.map(sentence => sentence?.source)]);
        const existing = readCardRow(db, scope, id);
        const vector = supportsCardVectors && embedding !== undefined ? encodeCardVector(embedding) : undefined;
        if (existing && existing.state !== "active") return { status: /** @type {const} */ ("tombstoned") };
        const incoming = unionCardLinks(input.sourceMemories);
        rejectFutureLinks(db, scope, incoming);
        if (existing?.content_hash === contentHash && existing.body === body && existing.title === title) {
          return { status: /** @type {const} */ ("unchanged"),
            pending: vector && prepareVector(db, scope, existing, vector) };
        }
        const source = sourceMessage === null ? null : copyCardSource(sourceMessage);
        const oldOrigin = existing ? existing.origin : origin ?? null;
        if ((source === null) !== (oldOrigin === "import" || oldOrigin === "manual")) invalidInput();
        const bound = sentences.map(({ start, end, source }) => {
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > body.length) invalidInput();
          return { start, end, source: copyCardSource(source) };
        });
        const history = stale.map(({ memoryId, replacementMemoryId }) => {
          validateId(memoryId);
          validateId(replacementMemoryId);
          return { memoryId, replacementMemoryId };
        });
        const links = existing ? updateLinks(db, scope, readCardLinks(db, scope, id), incoming,
          existing.body !== body, source !== null) : incoming;
        const time = writeTime(now());
        db.prepare(`INSERT INTO cairn_document_cards VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 'active', NULL)
          ON CONFLICT (owner_id, namespace_key, id) DO UPDATE SET
          title = excluded.title, body = excluded.body, content_hash = excluded.content_hash, source_at_ms = excluded.source_at_ms,
          updated_at_us = excluded.updated_at_us, stale = excluded.stale, revision = revision + 1,
          body_revision = body_revision + (title != excluded.title OR body != excluded.body)`)
          .run(...scopeKey(scope), id, oldOrigin ?? null, title, body, contentHash, date,
            time.updatedAtMs, time.updatedAtUs, JSON.stringify(history));
        replaceSources(db, scope, { id, sourceMessage: source, sentences: bound });
        writeCardLinks(db, scope, id, links);
        if (existing) {
          if (supportsCardVectors) deleteCardVectors(db, scope, id);
          dropPlacement?.(db, scope, id);
        }
        changed(db, tx, scope);
        const row = vector && readCardRow(db, scope, id);
        return { status: existing ? /** @type {const} */ ("replaced") : /** @type {const} */ ("inserted"),
          pending: vector && row && prepareVector(db, scope, row, vector) };
      });
      let pending = snapshot.pending;
      while (pending && await maskedOutcome(pending.checks) === "clear") {
        const current = pending;
        pending = await access(tx, callerScope, write, (db, scope) => {
          if (writeFence(db) === current.fence) {
            if (putCardVector(db, scope, current.id, current.hash, current.vector)) invalidateCardVectors?.();
            return;
          }
          const row = readCardRow(db, scope, current.id);
          if (row?.state === "active" && row.revision === current.revision && row.content_hash === current.hash) {
            return prepareVector(db, scope, row, current.vector);
          }
        });
      }
      return { status: snapshot.status };
    },

    linkMemories(tx, callerScope, id, links) {
      return access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        const incoming = unionCardLinks(links);
        const row = readCardRow(db, scope, id);
        if (!row) return { status: "not_found" };
        if (row.state !== "active") return { status: "tombstoned" };
        rejectFutureLinks(db, scope, incoming);
        const previous = readCardLinks(db, scope, id);
        const next = updateLinks(db, scope, previous, incoming, false, true);
        if (next.length === previous.length && next.every(({ id, revision }, i) =>
          id === previous[i].id && revision === previous[i].revision)) {
          return { status: "unchanged" };
        }
        writeCardLinks(db, scope, id, next);
        if (supportsCardVectors && db.prepare(`SELECT 1 FROM cairn_document_card_vectors WHERE ${cardWhere} LIMIT 1`).get(...scopeKey(scope), id) &&
            visibility.vectorSourceReader(db, scope, true)(decodeCard(db, scope, row))) deleteCardVectors(db, scope, id);
        changeRevision(db, scope, id);
        changed(db, tx, scope);
        return { status: "linked" };
      });
    },

    amend(tx, callerScope, id, { amendmentId, date, sourceMessage, sentence, quote }, options) {
      const capture = options?.capture;
      return access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        requireText(amendmentId);
        if (readCardRow(db, scope, id)?.state !== "active") return { status: "hidden_card" };
        // The capture must belong to this write's scope before its outbox or denials can count.
        if (capture && (capture.scope?.owner !== scope.owner || (capture.scope.namespace ?? null) !== (scope.namespace ?? null) ||
            !amendmentSourceDenied || amendmentSourceDenied(db, capture, sourceMessage))) return { status: "hidden_card" };
        const keys = [...scopeKey(scope), id];
        if (db.prepare(`SELECT 1 FROM cairn_document_card_amendments WHERE ${cardWhere} AND amendment_id = ?`)
          .get(...keys, amendmentId)) return { status: "unchanged" };
        const source = copyCardSource(sourceMessage);
        if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
            typeof sentence !== "string" || typeof quote !== "string") invalidInput();
        db.prepare(`INSERT INTO cairn_document_card_amendments VALUES (?, ?, ?, ?,
          (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM cairn_document_card_amendments WHERE ${cardWhere}),
          ?, ?, ?, ?, ?, ?, 'active', NULL)`).run(...keys, amendmentId, ...keys, date, ...sourceKeys(source), sentence, quote);
        changeRevision(db, scope, id);
        changed(db, tx, scope);
        return { status: "inserted" };
      });
    },

    async hideAmendment(tx, callerScope, id, amendmentId, reason, { purge = false } = {}) {
      await access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        requireText(amendmentId);
        if (!purge && !readCardAmendments(db, scope, id).some(row => row.amendment_id === amendmentId)) return;
        const selection = cardSelection();
        addAmendment(selection, id, amendmentId);
        if (purge || readCardRow(db, scope, id)?.state === "active") hide(db, tx, scope, selection, reason, true);
      });
    },

    async hide(tx, scope, id, reason) {
      await store.purgeById?.(tx, scope, id, reason);
    },

    hideWhere(tx, callerScope, selector, reason, { purge = false, retainText = false } = {}) {
      return access(tx, callerScope, write, (db, scope) => {
        const selection = cardSelection();
        selectWhere(db, scope, selector, selection);
        return hide(db, tx, scope, selection, reason, purge || !retainText);
      });
    },

    async purgeById(tx, callerScope, id, reason) {
      await access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        const selection = cardSelection();
        selection.cards.add(id);
        hide(db, tx, scope, selection, reason, true);
      });
    },

    listForPurge(tx, callerScope, selectors, action) {
      return access(tx, callerScope, {}, (db, scope) => {
        const selection = cardSelection();
        if (selectors) {
          for (const selector of selectors) selectWhere(db, scope, selector, selection);
        } else {
          for (const { id } of db.prepare(`SELECT id FROM cairn_document_cards WHERE ${exactScope} AND state != 'purged'`)
            .all(...scopeKey(scope))) selection.cards.add(String(id));
        }
        const assessment = visibility.forPurge(db, scope, new Set(action?.factIds));
        return [...new Set([...selection.cards, ...selection.amendments.keys()])].flatMap(cardId => {
          const row = readCardRow(db, scope, cardId);
          if (!row || row.state === "purged") return [];
          const selected = selection.cards.has(cardId);
          const input = selected ? assessment.input(decodeCard(db, scope, row)) : null;
          const amendments = readCardAmendments(db, scope, cardId, true).flatMap(row => {
            const amendmentId = String(row.amendment_id);
            if (!selected && !selection.amendments.get(cardId)?.has(amendmentId)) return [];
            const sourceMessage = readCardSource(row);
            return [{ amendmentId, sourceMessage, sourceWithheld: assessment.sourceWithheld(sourceMessage) === true }];
          });
          return [{ cardId, input, amendments }];
        });
      });
    },

    markStale(tx, callerScope, id, { memoryId, replacementMemoryId }) {
      return access(tx, callerScope, write, (db, scope) => {
        validateId(id);
        validateId(memoryId);
        validateId(replacementMemoryId);
        const card = readCardRow(db, scope, id);
        if (card?.state !== "active") return;
        const stale = /** @type {CardWrite["stale"]} */ (decodeJson(card.stale));
        if (stale.some(item => item.memoryId === memoryId && item.replacementMemoryId === replacementMemoryId)) return;
        db.prepare(`UPDATE cairn_document_cards SET stale = ?, revision = revision + 1 WHERE ${exactScope} AND id = ?`)
          .run(JSON.stringify([...stale, { memoryId, replacementMemoryId }]), ...scopeKey(scope), id);
        changed(db, tx, scope);
      });
    },

    async get(tx, callerScope, id) {
      const candidate = await access(tx, callerScope, {}, (db, scope) => {
        validateId(id);
        const row = readCardRow(db, scope, id);
        if (row?.state !== "active") return null;
        const readable = visibility.storedReader(db, scope);
        const candidate = record(db, scope, row, readable);
        return candidate && { candidate, masked: readable.masked };
      });
      return candidate && visibleRecord(candidate.candidate, candidate.masked);
    },

    async list(tx, callerScope) {
      const { cards, masked } = await access(tx, callerScope, {}, (db, scope) => {
        const readable = visibility.storedReader(db, scope);
        const cards = db.prepare(`SELECT ${cardColumns} FROM cairn_document_cards WHERE ${exactScope} AND state = 'active' ORDER BY created_at_ms, id`)
          .all(...scopeKey(scope)).flatMap(row => record(db, scope, row, readable) ?? []);
        return { cards, masked: readable.masked };
      });
      const visible = await Promise.all(cards.map(candidate => visibleRecord(candidate, masked)));
      return visible.filter(card => card !== null);
    },

    visibilityInputs,
    async hasMaskedCardFacts(tx, callerScope) {
      return access(tx, callerScope, {}, (db, scope) => visibility.hasMaskedCardFacts(db, scope));
    },
    cardsForMemories(tx, callerScope, memoryIds) {
      return access(tx, callerScope, {}, (db, scope) => {
        const ids = [...new Set(placementArray(memoryIds, 64))];
        ids.forEach(validateId);
        if (!ids.length) return [];
        return db.prepare(`SELECT m.memory_id AS memoryId, m.card_id AS cardId
          FROM cairn_document_card_memories AS m INDEXED BY cairn_document_card_memory_binding
          JOIN cairn_document_cards AS c ON c.owner_id = m.owner_id AND c.namespace_key = m.namespace_key AND c.id = m.card_id
          WHERE m.owner_id = ? AND m.namespace_key = ? AND m.memory_id IN (${ids.map(() => "?").join(", ")})
            AND c.state = 'active'`).all(...scopeKey(scope), ...ids)
          .map(({ memoryId, cardId }) => ({ memoryId: String(memoryId), cardId: String(cardId) }));
      });
    },
    cardsForMemorySessions(tx, callerScope, memoryIds, cardIds) {
      return access(tx, callerScope, {}, (db, scope) => {
        const memories = placementArray(memoryIds, 64);
        const cards = placementArray(cardIds, 24);
        memories.forEach(validateId);
        cards.forEach(validateId);
        if (!memories.length || !cards.length) return [];
        // Unary + keeps the session address index off the card side: the ranked ids bound it, not the session's card count.
        return db.prepare(`SELECT DISTINCT r.memory_id AS memoryId, s.card_id AS cardId
          FROM cairn_document_card_sources AS s
          JOIN cairn_receipts AS r ON r.owner_id = s.owner_id AND r.namespace_key = s.namespace_key
            AND r.source_key -> 0 = +s.client_key AND r.source_key -> 1 = +s.session_key
          WHERE s.owner_id = ? AND s.namespace_key = ? AND s.ordinal = 0
            AND s.card_id IN (SELECT value FROM json_each(?))
            AND r.memory_id IN (SELECT value FROM json_each(?))`)
          .all(...scopeKey(scope), JSON.stringify(cards), JSON.stringify(memories))
          .map(({ memoryId, cardId }) => ({ memoryId: String(memoryId), cardId: String(cardId) }));
      });
    },
  };

  /** @param {Connection} db @param {Tx} tx @param {Scope} scope
   * @param {Iterable<ReturnType<typeof copySession> & {messageId?: string}>} sources */
  function purgeSources(db, tx, scope, sources, reason = "raw_deleted") {
    const selection = cardSelection();
    for (const source of sources) {
      selectAddress(db, scope, source, selection, source.messageId, legacyHashSession);
    }
    hide(db, tx, scope, selection, reason, true);
  }

  /** @param {Connection} db @param {Tx} tx @param {Scope} scope
   * @param {import("@cairn-ink/core").StoredFact<import("@cairn-ink/core").RawSpanFact>} stored */
  function purgeForgottenSpan(db, tx, scope, stored) {
    purgeSources(db, tx, scope, visibility.forgottenSpanSources(db, scope, stored), "forget");
  }

  /** @param {Connection} db @param {Tx} tx @param {Scope} scope @param {string} id */
  function purgeErasedMemory(db, tx, scope, id) {
    const selection = cardSelection();
    selectWhere(db, scope, { sourceMemoryId: id }, selection);
    const hasCards = db.prepare(`SELECT 1 FROM cairn_document_cards WHERE ${exactScope} AND state != 'purged' LIMIT 1`)
      .get(...scopeKey(scope));
    if (hasCards) {
      const matches = visibility.erasedMemoryText(db, scope, id);
      if (matches) {
        for (const row of db.prepare(`SELECT id, title, body FROM cairn_document_cards
          WHERE ${exactScope} AND state != 'purged'`).all(...scopeKey(scope))) {
          if (matches(String(row.title)) || matches(String(row.body))) selection.cards.add(String(row.id));
        }
      }
    }
    hide(db, tx, scope, selection, "source_memory_forgotten", true);
  }

  /** @param {Connection} db @param {string} owner @param {readonly string[]} textNamespaces */
  function vectorChecker(db, owner, textNamespaces) {
    /** @type {{ key: string, scope: Scope,
     * withheld: ReturnType<Visibility["vectorSourceReader"]>,
     * withholdsPayload?: ReturnType<Visibility["vectorPayloadReader"]> } | undefined} */
    let current;
    /** @param {string} key */
    function rules(key) {
      if (!current || current.key !== key) {
        const scope = { owner, namespace: /** @type {Scope["namespace"]} */ (decodeJson(key)) };
        current = { key, scope, withheld: visibility.vectorSourceReader(db, scope, true),
          withholdsPayload: textNamespaces.includes(key) ? visibility.vectorPayloadReader(db, scope, true) : undefined };
      }
      return current;
    }
    return {
      /** @param {CardKey} card */
      eraseWithheld({ namespace_key, card_id }) {
        const { scope, withheld, withholdsPayload } = rules(namespace_key);
        const row = readCardRow(db, scope, card_id);
        const card = row?.state === "active" ? decodeCard(db, scope, row) : undefined;
        if (!card || withheld(card) || withholdsPayload?.(card)) {
          deleteCardVectors(db, scope, card_id);
          invalidateCardVectors?.();
        }
      },
      /** The cards that a memory withholds. The first revision is judged by the strictest rules.
       * @param {MemoryKey} memory */
      cardsWithheldBy(memory) {
        const { withheld } = rules(memory.namespace_key);
        return withheld({ sourceMessage: null, sentences: [], sourceMemories: [{ id: memory.memory_id, revision: 1 }] })
          ? cardsOfMemory(db, owner, memory) : [];
      },
    };
  }

  /** @param {Connection} db @param {string} owner @param {readonly string[]} textNamespaces
   * @param {string[]} [after] @param {number} [limit] */
  function cardsWithVectors(db, owner, textNamespaces, after = ["", ""], limit = -1) {
    return /** @type {CardKey[]} */ (db.prepare(`SELECT DISTINCT v.namespace_key, v.card_id
      FROM cairn_document_card_vectors v WHERE v.owner_id = ? AND (v.namespace_key, v.card_id) > (?, ?) AND (
      v.namespace_key IN (SELECT value FROM json_each(?)) OR
      EXISTS (SELECT 1 FROM cairn_document_card_sources s WHERE
        (s.owner_id, s.namespace_key, s.card_id) = (v.owner_id, v.namespace_key, v.card_id)) OR
      EXISTS (SELECT 1 FROM cairn_document_card_memories m WHERE
        (m.owner_id, m.namespace_key, m.card_id) = (v.owner_id, v.namespace_key, v.card_id)))
      ORDER BY v.namespace_key, v.card_id LIMIT ?`).all(ownerKey(owner), ...after, JSON.stringify(textNamespaces), limit));
  }

  /** @param {Connection} db @param {string} owner @param {readonly Scope[]} [textScopes] */
  function eraseWithheldSourceVectors(db, owner, textScopes = []) {
    // A forgotten Raw root can withhold a source in a different namespace.
    const textNamespaces = textScopes.map(scope => scopeKey(scope)[1]);
    cardsWithVectors(db, owner, textNamespaces).forEach(vectorChecker(db, owner, textNamespaces).eraseWithheld);
    recordCardVectorCheck(db, owner, { done: true, queue: [] });
  }

  /** Check these cards and memories, then go on with a round through all cards that an update, an import or an earlier
   * version of the program made necessary. One saved message gives it only so much time, so no save waits for all of it.
   * @param {Connection} db @param {string} owner @param {readonly CheckItem[]} items */
  function checkCardVectors(db, owner, items) {
    let { done, queue, after, again } = readCardVectorCheck(db, owner) ?? { done: false, queue: [] };
    queue = eachOnce([...queue, ...items]);
    if (done && !queue.length) return;
    const checker = vectorChecker(db, owner, []), end = monotonicMs() + VECTOR_CHECK_MS;
    // Each pass takes one item from the queue and one card of the round, so that neither waits for the other to end.
    do {
      const item = queue.shift();
      if (item && "card_id" in item) checker.eraseWithheld(item);
      else if (item) queue = eachOnce([...checker.cardsWithheldBy(item), ...queue]);
      if (!done) {
        const [card] = cardsWithVectors(db, owner, [], after, 1);
        if (card) checker.eraseWithheld(card);
        else if (again) again = false;
        else done = true;
        after = card && [card.namespace_key, card.card_id];
      }
    } while ((!done || queue.length) && monotonicMs() < end);
    recordCardVectorCheck(db, owner, { done, queue, after, again });
  }

  return { store, visibilityInputs, purgeSources, purgeForgottenSpan, purgeErasedMemory, eraseWithheldSourceVectors, checkCardVectors };
}
