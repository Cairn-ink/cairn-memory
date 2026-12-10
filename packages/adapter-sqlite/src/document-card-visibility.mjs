import { createUnkeyedTextWithholding, documentCardEmbeddingPayload, documentCardVisible } from "@cairn-ink/core/routing";
import { exactReceiptTurn } from "./context-raw-read.mjs";
import { receiptProjector } from "./inspect.mjs";
import { decodeJson, readEntry, readReceipts } from "./memory-rows.mjs";
import { exactScope } from "./placement-visibility.mjs";
import { importTextBlocked, rawFactPolicy } from "./raw-facts.mjs";
import { hasRawFence } from "./raw-lineage.mjs";
import { decodeRawRow, readRawRow } from "./raw-rows.mjs";
import { receiptAddressDenial } from "./receipt-identity.mjs";
import { scopeKey, sha256 } from "./storage-values.mjs";
import { memoryCorrectionEvidence, readFacts, scopedSuppression } from "./suppressions.mjs";

/** @import { RawSpanFact, StoredFact, TextFact } from "@cairn-ink/core" */
/** @import { DocumentCardAmendment, DocumentCardSourceMessage, ItemRef, RetrievalScope, Scope, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @import { DocumentCardMemoryState, DocumentCardVisibilityInput } from "@cairn-ink/core/routing" */
/** @import { CardWrite } from "./document-card-rows.mjs" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { MigratedCaptureControls } from "./migrate/capture-controls.mjs" */
/** @import { PlacementVisibility } from "./placement-visibility.mjs" */
/** @import { RawRow } from "./raw-rows.mjs" */
/** @import { StoredReceipt } from "./receipt-identity.mjs" */
/** @import { Policy } from "./receipt-read-safety.mjs" */
/** @typedef {ReturnType<typeof import("./receipt-read-safety.mjs").createReceiptReadSafety>} ReceiptReadSafety */

/** @param {DocumentCardSourceMessage} source */
export function cardSourceConflictKey(source) {
  return "card-conflict:" + receiptAddressDenial(source);
}

/** @param {DocumentCardSourceMessage} source */
function cardReceiptWithdrawalKey(source) {
  return "card-receipt-withdrawn:" + receiptAddressDenial(source);
}

/** @param {StoredFact[]} facts @returns {TextFact[]} */
function textFacts(facts) {
  return facts.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []);
}

/** @param {SessionHasher} hashSession @param {ReceiptReadSafety} receiptReadSafety
 * @param {PlacementVisibility} memoryVisibility @param {MigratedRawPolicy} [migratedRaw]
 * @param {MigratedCaptureControls} [controls]
 */
export function createCardVisibility(hashSession, receiptReadSafety, memoryVisibility, migratedRaw, controls) {
  /** @param {Connection} db @param {Scope} scope @param {DocumentCardSourceMessage} source */
  function rawRow(db, scope, source) {
    return readRawRow(db, scope, migratedRaw?.storageSession(db, scope, source) ?? source, source.messageId);
  }

  /** @param {Connection} db @param {Scope} scope */
  function sources(db, scope) {
    const policy = scopedSuppression(db, scope, hashSession);
    const project = receiptProjector(db, scope, policy, receiptReadSafety);
    const visibleMemory = memoryVisibility(db, scope, policy);
    const visibleCitation = memoryVisibility(db, scope, policy, { allowCorrectedReceipts: true });
    const maxLinks = 1000;
    const receipts = db.prepare(`SELECT i.id, i.excerpt, i.position, CAST(i.created_at_us AS TEXT) AS time,
        r.body, r.legacy_receipt_key, r.memory_id
      FROM cairn_receipts r LEFT JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
      WHERE r.owner_id = ? AND r.namespace_key = ? AND r.source_key = ? LIMIT ?`);
    const deleted = db.prepare(`SELECT deleted FROM cairn_memories WHERE ${exactScope} AND id = ?`);
    /** @type {Map<string, boolean | null>} */
    const verdicts = new Map();

    /** @param {DocumentCardSourceMessage} source */
    function sourceKey({ client, sessionId, messageId }) {
      return JSON.stringify([client, sessionId, messageId]);
    }

    /** @param {Scope} target @param {Policy} facts
     * @param {DocumentCardSourceMessage} source @param {RawRow} [row]
     */
    function markersWithhold(target, facts, source, row) {
      if (facts.legacy.has(cardSourceConflictKey(source))) return true;
      // A migrated card can cite a logical address while Raw is stored under an alias.
      if (row && (row.client !== source.client || row.sessionId !== source.sessionId) &&
          facts.legacy.has(cardSourceConflictKey({
            client: row.client, sessionId: row.sessionId, messageId: source.messageId,
          }))) return true;
      return facts.legacy.has(cardReceiptWithdrawalKey(source)) &&
        (!row || receipts.get(...scopeKey(target), sourceKey(source), 1) === undefined);
    }

    /** @param {DocumentCardSourceMessage} source @param {RawRow | undefined} row */
    function compute(source, row) {
      const sessionHash = hashSession(scope, source.client, source.sessionId);
      if (policy.withholdsForgottenSource(source) || (row && policy.withholdsForgottenSource({
        client: row.client, sessionId: row.sessionId, messageId: source.messageId,
      })) || markersWithhold(scope, policy, source, row) || hasRawFence(db, scope, sessionHash) ||
          controls?.rawReadable(scope) === false ||
          migratedRaw?.blocksSpan(db, scope, source, source.messageId) ||
          migratedRaw?.reservesMessage(db, scope, source, source.messageId)) return true;
      const address = { ...source, role: row?.message.role ?? /** @type {const} */ ("user"),
        occurredAtMs: row?.message.occurredAtMs ?? null };
      // Card text comes from its source turn, so a forgotten source withholds it through every lineage root.
      const addressVisible = receiptReadSafety.cardSourceVisible(db, scope, policy, address, markersWithhold);
      if (!addressVisible) return true;
      if (!row) return null;
      let count = 0;
      for (const record of receipts.iterate(...scopeKey(scope), sourceKey(source), maxLinks + 1)) {
        if (++count > maxLinks) return true;
        const memoryId = String(record.memory_id), current = visibleMemory(memoryId);
        if (!current || current.historical) return true;
        let receipt;
        if (record.excerpt == null) {
          // Capture retains the address without copying an excerpt. Prove the
          // address and the exact admitted turn before using that lineage.
          const stored = /** @type {StoredReceipt} */ (decodeJson(record.body));
          const legacy = typeof record.legacy_receipt_key === "string" ? record.legacy_receipt_key : undefined;
          if (!receiptReadSafety(db, scope, policy, stored, stored.receiptKey ?? legacy, legacy,
            stored, memoryId)) return true;
          receipt = stored;
        } else {
          receipt = project(record)?.receipt;
        }
        if (!receipt || receipt.client !== source.client || receipt.sessionId !== source.sessionId ||
            receipt.messageId !== source.messageId || !exactReceiptTurn(db, scope, memoryId, receipt, row)) return true;
      }
      return false;
    }

    /** @param {DocumentCardSourceMessage} source */
    function withheld(source) {
      const key = sourceKey(source);
      if (!verdicts.has(key)) verdicts.set(key, compute(source, rawRow(db, scope, source)));
      return verdicts.get(key) ?? null;
    }

    /** @param {CardWrite["sourceMemories"][number]} link @returns {DocumentCardMemoryState} */
    function memoryState(link) {
      const { id } = link;
      const entry = readEntry(db, scope, id);
      const revision = entry?.row.revision;
      if (deleted.get(...scopeKey(scope), id)?.deleted === 1 || policy.facts.some(({ fact }) =>
        fact.kind === "identity" && fact.memoryId === id &&
        (fact.throughRevision == null || (revision !== undefined && revision <= fact.throughRevision)))) {
        return { status: "forgotten" };
      }
      if (!entry) return { status: "unknown" };
      const correction = memoryCorrectionEvidence(policy.facts, entry, link);
      const textRevision = entry.textVersions.at(-1)?.revision ?? 1;
      const afterCorrection = textRevision > 1 && link.revision >= textRevision && !correction.unresolvedCorrection;
      const row = afterCorrection ? visibleCitation(id) : visibleMemory(id);
      if (!row) return { status: "suppressed" };
      return row.historical ? { status: "historical", revision: row.revision, ...correction }
        : { status: "visible", revision: row.revision, content: row.text, date: row.createdAtMs, ...correction };
    }

    return { policy, memoryState, withheld };
  }

  /** @param {Scope} scope @param {CardWrite} card @param {DocumentCardVisibilityInput["memoryStates"]} memoryStates
   * @param {TextFact[]} facts @param {boolean | null} sourceWithheld @returns {DocumentCardVisibilityInput} */
  function input(scope, { id, origin, sourceMessage, title, body, sourceMemories }, memoryStates, facts, sourceWithheld) {
    const canonicalSessionKey = sourceMessage ? hashSession(scope, sourceMessage.client, sourceMessage.sessionId) : null;
    return { card: { id, scope, origin, sourceMessage, title, body, sourceMemories, canonicalSessionKey },
      requestedScope: scope, memoryStates, sourceWithheld, textFacts: facts, fingerprintKey: null };
  }

  return {
    fileableBatch,
    /** @param {Connection} db @param {Scope} scope */
    vectorPayloadReader(db, scope) {
      // An unprojected suppression snapshot returns exactly these scoped text facts.
      // Legacy denial-table entries are separate from the legacy passage facts in that snapshot.
      const facts = textFacts(readFacts(db, scope));
      if (!facts.length) return () => false;
      const withholds = createUnkeyedTextWithholding(scope, facts, sha256);
      return (/** @type {Pick<CardWrite, "title" | "body" | "sentences">} */ card) => withholds(documentCardEmbeddingPayload(card));
    },
    /** @param {Connection} db @param {Scope} scope */
    vectorSourceReader(db, scope) {
      const { withheld, memoryState } = sources(db, scope);
      return (/** @type {Pick<CardWrite, "sourceMessage" | "sentences" | "sourceMemories">} */ card) =>
        (card.sourceMessage !== null && withheld(card.sourceMessage) === true) ||
        card.sentences.some(({ source }) => withheld(source) === true) ||
        card.sourceMemories.some(link => {
          const { status } = memoryState(link);
          return status === "forgotten" || status === "suppressed";
        });
    },
    /** @param {Connection} db @param {Scope} scope */
    inputReader(db, scope) {
      const { policy, withheld, memoryState } = sources(db, scope);
      const facts = textFacts(policy.facts);
      /** @param {CardWrite} card */
      return card => {
        const bindings = card.sourceMessage ? [card.sourceMessage, ...card.sentences.map(sentence => sentence.source)]
          : card.sentences.map(sentence => sentence.source);
        const raw = bindings.map(withheld);
        const matchesText = [card.title, card.body].some(text =>
          importTextBlocked(card.sourceMessage ? policy.facts : [], text, policy.legacy));
        if (!card.sourceMessage && (matchesText || raw.some(verdict => verdict !== false))) return null;
        const sourceWithheld = raw.includes(true) || matchesText;
        if (!sourceWithheld && raw.includes(null)) return null;
        const memoryStates = new Map(card.sourceMemories.map(link => [link.id, memoryState(link)]));
        return input(scope, card, memoryStates, facts, sourceWithheld);
      };
    },

    /** @param {Connection} db @param {Scope} scope */
    storedReader(db, scope) {
      const { policy, withheld, memoryState } = sources(db, scope);
      return {
        /** @param {CardWrite} card */
        card(card) {
          const bindings = card.sentences.map(sentence => sentence.source);
          if (card.sourceMessage) bindings.unshift(card.sourceMessage);
          return !bindings.some(source => withheld(source) === true) &&
            ![card.title, card.body].some(text => importTextBlocked(policy.facts, text, policy.legacy)) &&
            !card.sourceMemories.some(link => {
              const { revision } = link;
              const state = memoryState(link);
              if (!("revision" in state)) {
                return state.status !== "unknown" ||
                  memoryCorrectionEvidence(policy.facts, undefined, link).unresolvedCorrection ||
                  revision === 0;
              }
              return state.revision < revision || state.unresolvedCorrection === true ||
                state.correctedRevisions.includes(revision) ||
                (card.sourceMessage === null && (state.status === "historical" || state.revision !== revision));
            });
        },

        // Draft amendments can precede the archive. Presentation further requires
        // a qualified whole user turn and an exact quote in the Context Read layer.
        /** @param {DocumentCardAmendment} amendment */
        amendment(amendment) {
          return withheld(amendment.sourceMessage) !== true;
        },
      };
    },

    /** @param {Connection} db @param {Scope} scope @param {string} id */
    recordReceiptWithdrawals(db, scope, id) {
      const keep = db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
      for (const receipt of readReceipts(db, scope, id)) {
        const row = rawRow(db, scope, receipt);
        // Remember the qualifying address before its receipt is removed.
        if (row && exactReceiptTurn(db, scope, id, receipt, row)) {
          keep.run(...scopeKey(scope), cardReceiptWithdrawalKey(receipt));
        }
      }
    },

    /** @param {Connection} db @param {Scope} scope @param {StoredFact<RawSpanFact>} stored */
    *forgottenSpanSources(db, scope, stored) {
      const rows = db.prepare(`SELECT * FROM cairn_raw_messages WHERE ${exactScope} AND message_key = ?`)
        .iterate(...scopeKey(scope), JSON.stringify(stored.fact.messageKey));
      for (const row of rows) {
        const { client, sessionId, message } = decodeRawRow(row);
        const source = { client, sessionId, messageId: message.id };
        if (rawFactPolicy(scope, source, [stored], hashSession).purges(message)) yield source;
      }
    },

    /** @param {Connection} db @param {Scope} scope @param {string} id */
    erasedMemoryText(db, scope, id) {
      const facts = readFacts(db, scope).filter(({ fact }) =>
        fact.kind === "text" && fact.origin === "forget" && fact.sourceMemory?.id === id);
      if (!facts.length) return undefined;
      const policy = rawFactPolicy(scope, { client: "", sessionId: "" }, facts, hashSession);
      return (/** @type {string} */ content) => policy.purges({ id: "", role: "user", occurredAtMs: null, content });
    },

    /** @param {Connection} db @param {Scope} scope @param {ReadonlySet<string>} factIds */
    forPurge(db, scope, factIds) {
      const policy = scopedSuppression(db, scope, hashSession, factIds);
      const facts = textFacts(policy.facts);
      const liveFacts = readFacts(db, scope);

      /** @param {DocumentCardSourceMessage} source */
      function sourceWithheld(source) {
        const row = rawRow(db, scope, source);
        if (!row) return null;
        return rawFactPolicy(scope, source, policy.facts, hashSession).purges(row.message);
      }

      /** @param {CardWrite["sourceMemories"][number]} link @returns {DocumentCardMemoryState} */
      function memoryState(link) {
        const { id } = link;
        const entry = readEntry(db, scope, id);
        if (policy.facts.some(({ fact }) => fact.kind === "identity" && fact.memoryId === id &&
          (fact.throughRevision == null || (entry && entry.row.revision <= fact.throughRevision)))) return { status: "forgotten" };
        if (!entry) return { status: "unknown" };
        if (policy.definitelyHides(entry)) return { status: "suppressed" };
        if (policy.hides(entry)) return { status: "unknown" };
        return { status: entry.row.historical ? "historical" : "visible", revision: entry.row.revision,
          ...memoryCorrectionEvidence(liveFacts, entry, link) };
      }

      return {
        sourceWithheld,
        /** @param {CardWrite} card */
        input(card) {
          const memoryStates = new Map(card.sourceMemories.map(link => [link.id, memoryState(link)]));
          const bindings = card.sentences.map(sentence => sentence.source);
          if (card.sourceMessage) bindings.unshift(card.sourceMessage);
          const verdicts = bindings.map(sourceWithheld);
          const match = card.sourceMessage && [card.title, card.body].some(content =>
            rawFactPolicy(scope, card.sourceMessage, policy.facts.filter(({ fact }) => fact.kind === "text"), hashSession)
              .purges({ id: card.sourceMessage.messageId, content, occurredAtMs: card.date, role: "user" }));
          return input(scope, card, memoryStates, facts, match || verdicts.includes(true) ? true
            : verdicts.includes(null) ? null : false);
        },
      };
    },
  };
}

/** @param {NonNullable<import("@cairn-ink/core/ports").DocumentCardStore<StoredDocumentCardRecord>["visibilityInputs"]>} load
 * @param {Tx} tx @param {RetrievalScope} selection @param {readonly ItemRef[]} refs */
export async function visibleCardRefs(load, tx, selection, refs) {
  /** @type {ItemRef[]} */
  const visible = [];
  for (const namespace of selection.namespaces) {
    if (namespace === "") continue;
    const selected = refs.filter(ref => ref.type === "card" && ref.namespace === namespace);
    if (!selected.length) continue;
    const inputs = await load(tx, { owner: selection.owner, namespace }, selected);
    const request = inputs.find(evidence => evidence !== null);
    if (!request) continue;
    const check = documentCardVisible.forRequest(request);
    for (const [i, evidence] of inputs.entries()) {
      if (!evidence) continue;
      const { card, memoryStates, sourceWithheld } = evidence;
      if ((!selection.clients || (card.sourceMessage && selection.clients.includes(card.sourceMessage.client))) &&
          (await check({ card, memoryStates, sourceWithheld })).visible) visible.push(selected[i]);
    }
  }
  return visible;
}

function fileableBatch() {
  /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
  let check;
  /** @param {DocumentCardVisibilityInput | null} input @param {CardWrite} card */
  return async (input, card) => {
    if (!input || card.stale.length > 0 || !card.sourceMemories.every(({ id, revision }) => {
      const memory = input.memoryStates.get(id);
      return memory?.status === "visible" && memory.revision === revision;
    })) return false;
    // Each batch uses evidence from a single scoped input reader.
    check ??= documentCardVisible.forRequest(input);
    return (await check({ card: input.card, memoryStates: input.memoryStates, sourceWithheld: input.sourceWithheld })).visible;
  };
}
