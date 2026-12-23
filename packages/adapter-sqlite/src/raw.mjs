import { CoreError, forgetPassageMatcher } from "@cairn-ink/core";
import { assertCaptureRaw, captureKey, copyBatch, copyMessages, leasedOutbox, restoreDenials } from "./capture.mjs";
import { citations, keepCardVectorCheck, recheckCardVectors, requireCardVectorCheck, vectorCheckFence } from "./document-card-rows.mjs";
import { cardSourceConflictKey } from "./document-card-visibility.mjs";
import { forgetTextFacts, importTextBlocked, purgeFacts, rawFactPolicy } from "./raw-facts.mjs";
import { allowsRawSession } from "./raw-lineage.mjs";
import { eraseRawSessions, purgeRawMessages, receiptSourceDenier } from "./raw-purge.mjs";
import { copySession, rawScopeWhere, rawSessionKey, rawSessionWhere, rawWriter, readRawRow } from "./raw-rows.mjs";
import { forgottenSharerReceiptDenial, receiptAddressDenial } from "./receipt-identity.mjs";
import { invalidInput, scopeKey } from "./storage-values.mjs";
import { advanceSuppressionEpoch, readFacts, readLegacyDenials } from "./suppressions.mjs";

/** @import { CaptureMessage, DocumentCardSourceMessage, RawCapture, RawStore, Scope } from "@cairn-ink/core/ports" */
/** @import { IndexRevisions } from "./capture.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { MigratedCaptureControls } from "./migrate/capture-controls.mjs" */
/** @typedef {ReturnType<typeof import("./raw-lineage.mjs").createRawLineage>} Lineage */
/** @typedef {ReturnType<typeof import("./document-cards.mjs").createDocumentCards>} DocumentCards */

const write = { write: true };

/** @param {readonly CaptureMessage[]} messages */
function rawMessages(messages) {
  const copied = copyMessages(messages);
  if (copied.some(({ id }) => !id)) invalidInput();
  return copied;
}

/** @param {unknown} options @param {number} length @param {boolean} forgetOnly */
function importPositions(options, length, forgetOnly = false) {
  if (!forgetOnly && options === undefined) return { withheld: new Set(), forgotten: new Set(), originals: undefined };
  if (options === null || typeof options !== "object") invalidInput();
  const prototype = Object.getPrototypeOf(options);
  const keys = Reflect.ownKeys(options);
  if ((prototype !== Object.prototype && prototype !== null) ||
      keys.some(key => key !== "forgotten" && key !== (forgetOnly ? "originals" : "withheld")) ||
      (forgetOnly && !keys.includes("forgotten"))) {
    invalidInput();
  }
  const withheld = forgetOnly ? new Set() : readPositions(options, "withheld");
  const forgotten = readPositions(options, "forgotten");
  if (!forgetOnly) for (const position of forgotten) if (!withheld.has(position)) invalidInput();
  const originals = forgetOnly ? readArray(options, "originals") : undefined;
  if (originals && (originals.length !== length || originals.some(value => typeof value !== "string"))) invalidInput();
  return { withheld, forgotten, originals: /** @type {string[] | undefined} */ (originals) };

  /** @param {object} input @param {"withheld" | "forgotten" | "originals"} field */
  function readArray(input, field) {
    const slot = Object.getOwnPropertyDescriptor(input, field);
    if (keys.includes(field) !== (slot !== undefined) || (field in input) !== (slot !== undefined) ||
        (slot && !Object.hasOwn(slot, "value")) ||
        ((slot || field === "withheld") && !Object.is(slot?.value, Reflect.get(input, field)))) invalidInput();
    if (!slot) return undefined;
    if (!Array.isArray(slot.value) || slot.value.length > length) invalidInput();
    return copyBatch(slot.value);
  }

  /** @param {object} input @param {"withheld" | "forgotten"} field @returns {Set<number>} */
  function readPositions(input, field) {
    const positions = readArray(input, field) ?? [];
    const unique = new Set(positions);
    if (unique.size !== positions.length ||
        positions.some(position => !Number.isSafeInteger(position) || position < 0 || position >= length)) invalidInput();
    return unique;
  }
}

/** @param {Port} port @param {SessionHasher} hashSession @param {Lineage} lineage @param {IndexRevisions} index
 * @param {MigratedRawPolicy} [migratedRaw]
 * @param {MigratedCaptureControls} [controls]
 * @param {ReturnType<typeof import("./placement-visibility.mjs").createTitleScrubber>} [scrubTitles]
 * @param {DocumentCards["purgeSources"]} [purgeCards]
 * @param {boolean} [documentCards]
 * @param {(db: Connection, owner: string, textScope?: Scope, atOnce?: boolean) => void} [eraseWithheldSourceVectors]
 * @param {DocumentCards["checkCardVectors"]} [checkCardVectors]
 */
export function createRawStore(port, hashSession, lineage, index, migratedRaw, controls, scrubTitles, purgeCards,
  documentCards = false, eraseWithheldSourceVectors, checkCardVectors) {
  let rawKeyConflict = 0;

  /** @type {RawStore & RawCapture} */
  const raw = {
    recordLineage(tx, input, messages) {
      return port(tx, input?.scope?.owner, write, db => {
        const key = captureKey(input, { owner: tx.owner, namespace: input.scope.namespace });
        controls?.assertCapture(key);
        const batch = copyMessages(messages);
        const { scope } = key;
        const { owner } = scope;
        const checked = checkCardVectors && batch.length &&
          db.prepare("SELECT 1 FROM cairn_document_card_vectors WHERE owner_id = ? LIMIT 1").get(owner) &&
          (migratedRaw || db.prepare(`
          SELECT 1 FROM cairn_raw_fences WHERE owner_id = ? UNION ALL
          SELECT 1 FROM cairn_suppression_facts WHERE owner_id = ? UNION ALL
          SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? LIMIT 1`).get(owner, owner, owner));
        const readable = checked && migratedRaw && !migratedRaw.blocks(db, scope, key, []);
        const firstTime = readable && !migratedRaw.hasRange(db, scope, key);
        migratedRaw?.recordRange(db, scope, key, batch);
        const added = lineage.record(db, scope, key, batch);
        if (!checked) return;
        // A new message can hide an older card in two ways only. Every other card keeps its last verdict.
        // - The card, or a memory that withholds it, cites the same message in any conversation. A late anchor can
        //   connect an existing fork to an already forgotten root.
        // - A longer time range puts this conversation inside a migrated window, with everything that comes from it.
        const items = citations(db, owner, added), windowed = readable && migratedRaw.blocks(db, scope, key, []);
        if (firstTime || windowed) items.push(...conversationCitations(db, scope, key));
        if (windowed) requireCardVectorCheck(db, owner);
        checkCardVectors?.(db, owner, items);
      });
    },

    archiveAllowed(tx, input) {
      return port(tx, input?.scope?.owner, {}, db => {
        const key = captureKey(input, { owner: tx.owner, namespace: input.scope.namespace });
        const { scope, client, sessionId } = key;
        return !controls?.rawDisposition(key) &&
          allowsRawSession(db, scope, client, hashSession(scope, client, sessionId)) &&
          !migratedRaw?.blocksEvent(db, key) &&
          !migratedRaw?.blocks(db, scope, { client, sessionId }, []);
      });
    },

    archive(tx, input, messages, /** @type {object | undefined} */ preparation = undefined) {
      return port(tx, input?.scope?.owner, write, db => {
        const key = captureKey(input, { owner: tx.owner, namespace: input.scope.namespace });
        const batch = rawMessages(messages);
        // A capture finished in this transaction archives only its lease's unchanged, non-empty messages. While the
        // event is leased, a message whose slot is now cleared or holds other text fails the batch.
        assertCaptureRaw(tx, key, batch);
        const outbox = batch.length ? leasedOutbox(db, key) : null;
        if (outbox && batch.some(({ id, role, content }) => outbox.some(slot => slot.id === id) &&
            !outbox.some(slot => slot.id === id && slot.role === role && slot.content !== "" && slot.content === content))) {
          throw new CoreError("suppressed");
        }
        const reason = controls?.rawDisposition(key);
        if (reason) return { archived: 0, reason };
        const { scope, client } = key;
        const facts = readFacts(db, scope);
        const policy = rawFactPolicy(scope, key, facts, hashSession);
        if (!batch.length || migratedRaw?.blocksEvent(db, key) ||
            !allowsRawSession(db, scope, client, policy.sessionKeyHash, facts)) return { archived: 0 };
        if (migratedRaw?.blocks(db, scope, key, batch)) {
          migratedRaw.fenceArrival(db, scope, key, batch);
          return { archived: 0 };
        }
        const legacy = readLegacyDenials(db, scope);
        const session = migratedRaw?.storageSession(db, scope, key) ?? key;
        const insert = rawWriter(db, scope, session);
        const forget = forgetTextFacts(facts);
        const forgetPolicy = forget.length ? rawFactPolicy(scope, session, forget, hashSession) : undefined;
        const prepared = batch.every(m => m.content && m.content.length <= 20_000)
          ? restoreDenials(preparation, key, batch, forget) : undefined;
        const denyForgotten = forgetPolicy && receiptSourceDenier(db, scope, true);
        const firstText = !db.prepare(`SELECT 1 FROM cairn_raw_messages WHERE ${rawSessionWhere} LIMIT 1`).get(...rawSessionKey(scope, session));
        /** @type {string[]} */
        const added = [];
        /** @type {string[]} */
        const denied = [];
        /** @type {string[]} */
        const conflicts = [];
        const checked = vectorCheckFence(db, scope.owner);
        for (const [position, item] of batch.entries()) {
          if (hasSourceTombstone(legacy, key, item.id, policy.sessionKeyHash) ||
              policy.refusesSource(item, false) || importTextBlocked([], item.content, legacy) ||
              migratedRaw?.blocksSpan(db, scope, key, item.id) ||
              migratedRaw?.reservesMessage(db, scope, key, item.id)) continue;
          if (insert(item)) {
            if (denyForgotten && (prepared?.has(position) ?? forgetPolicy.hides(item)) && denyForgotten(session, item.id)) denied.push(item.id);
            added.push(item.id);
          } else {
            const previous = readRawRow(db, scope, session, item.id)?.message;
            if (previous?.content !== item.content) rawKeyConflict++;
            if ((previous?.content !== item.content || previous.role !== item.role) &&
                noteConflict(db, scope, { ...session, messageId: item.id })) conflicts.push(item.id);
          }
        }
        if (denied.length || conflicts.length) {
          keepCardVectorCheck(db, scope.owner, checked);
          recheckCardVectors(db, scope.owner, () => citations(db, scope.owner, conflicts));
        }
        if (denied.length) checkCardVectors?.(db, scope.owner, citations(db, scope.owner, denied));
        // Its first text shows that a conversation stores text. That can hide what cites a message it never stored.
        if (added.length && firstText) recheckCardVectors(db, scope.owner, () => conversationCitations(db, scope, session));
        if (added.length || conflicts.length) index.advanceDerived(db, tx);
        return { archived: added.length };
      });
    },

    // Validate the whole batch before entering the write guard. Rejected input
    // has no effects and callers can correct it within the same transaction.
    async importArchive(tx, scope, input, messages, options) {
      const session = copySession(input);
      const batch = rawMessages(messages);
      const { withheld, forgotten } = importPositions(options, batch.length);
      return port(tx, scope?.owner, write, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        const counts = { archived: 0, existing: 0, withheld: 0 };
        if (!batch.length) return counts;
        const key = { scope: selection, client: session.client };
        let captureDisabled;
        try {
          captureDisabled = controls?.rawDisposition(key);
        } catch (error) {
          // Explicit imports count policy refusals per message.
          if (!(error instanceof CoreError) || error.code !== "capture_disabled") throw error;
          return refuseBatch();
        }
        if (captureDisabled) return refuseBatch();
        const facts = readFacts(db, selection);
        const policy = rawFactPolicy(selection, session, facts, hashSession);
        if (!allowsRawSession(db, selection, session.client, policy.sessionKeyHash, facts)) {
          return refuseBatch(facts);
        }
        if (migratedRaw?.blocks(db, selection, session, batch)) {
          migratedRaw.fenceArrival(db, selection, session, batch);
          return refuseBatch(facts);
        }
        if (lineage.fenced(db, selection, session, lineage.proofs(selection.owner, session.client, batch), batch)) {
          return refuseBatch(facts);
        }
        const legacy = readLegacyDenials(db, selection);
        const storedSession = migratedRaw?.storageSession(db, selection, session) ?? session;
        const insert = rawWriter(db, selection, storedSession);
        let conflict = false;
        for (const [position, item] of batch.entries()) {
          if (withheld.has(position) || hasSourceTombstone(legacy, session, item.id, policy.sessionKeyHash) ||
              policy.refusesSource(item, true) ||
              migratedRaw?.blocksSpan(db, selection, session, item.id) ||
              migratedRaw?.reservesMessage(db, selection, session, item.id) ||
              importTextBlocked(facts, item.content, legacy)) {
            counts.withheld++;
          } else if (insert(item)) {
            counts.archived++;
          } else {
            counts.existing++;
            const previous = readRawRow(db, selection, storedSession, item.id)?.message;
            if (previous?.content !== item.content || previous.role !== item.role) {
              conflict = noteConflict(db, selection, { ...storedSession, messageId: item.id }) || conflict;
            }
          }
        }
        const denied = recordImportDenials(db, selection, storedSession, batch, forgotten, facts);
        migratedRaw?.recordRange(db, selection, session, batch);
        if (counts.archived || migratedRaw) requireCardVectorCheck(db, selection.owner);
        if (counts.archived || conflict || denied) index.advanceDerived(db, tx);
        return counts;

        function refuseBatch(facts = readFacts(db, selection)) {
          const refused = { ...counts, withheld: batch.length };
          try {
            controls?.assertCaptureAuthority(key);
          } catch (error) {
            if (!(error instanceof CoreError) || error.code !== "revision_conflict") throw error;
            return refused;
          }
          const storedSession = migratedRaw?.storageSession(db, selection, session) ?? session;
          if (recordImportDenials(db, selection, storedSession, batch, forgotten, facts)) index.advanceDerived(db, tx);
          return refused;
        }
      });
    },

    async recordForgottenImportSources(tx, scope, input, messages, options) {
      const session = copySession(input);
      const batch = rawMessages(messages);
      const { forgotten, originals } = importPositions(options, batch.length, true);
      return port(tx, scope?.owner, write, db => {
        if (!batch.length) return { denied: 0 };
        const selection = { owner: tx.owner, namespace: scope.namespace };
        controls?.assertCaptureAuthority({ scope: selection, client: session.client });
        const facts = readFacts(db, selection);
        const storedSession = migratedRaw?.storageSession(db, selection, session) ?? session;
        const denied = recordImportDenials(db, selection, storedSession, batch, forgotten, facts, originals);
        for (let i = 0; i < denied; i++) index.advanceDerived(db, tx);
        return { denied };
      });
    },

    fenceSession(tx, scope, input) {
      return port(tx, scope?.owner, write, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        if (addFence(db, selection, copySession(input))) {
          eraseWithheldSourceVectors?.(db, selection.owner);
          scrubTitles?.(db, selection);
          index.advanceDerived(db, tx);
        }
      });
    },

    eraseSessions(tx, scope, closure) {
      return port(tx, scope?.owner, write, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        const sessions = eraseAddresses(selection, copyBatch(closure).map(copySession));
        const counts = eraseRawSessions(db, selection, sessions);
        purgeCards?.(db, tx, selection, sessions);
        eraseWithheldSourceVectors?.(db, selection.owner);
        return changed(db, tx, selection, counts);
      });
    },

    deleteConversation(tx, scope, input) {
      return port(tx, scope?.owner, write, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        const session = copySession(input);
        // Keep late turns with previously unseen message IDs from restoring the session.
        const fenced = addFence(db, selection, session);
        const sessions = eraseAddresses(selection, [session]);
        const counts = eraseRawSessions(db, selection, sessions);
        purgeCards?.(db, tx, selection, sessions);
        eraseWithheldSourceVectors?.(db, selection.owner);
        const { rawDeleted } = changed(db, tx, selection, counts, fenced);
        return { rawDeleted };
      });
    },

    purgeWithheld(tx, scope, supplied, { onDelete } = {}) {
      return port(tx, scope?.owner, write, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        /** @type {DocumentCardSourceMessage[]} */
        const erased = [];
        const { denied, ...counts } = purgeRawMessages(db, selection, purgeFacts(selection, supplied), hashSession, {
          legacyRawHashing: !!migratedRaw,
          onDelete(source) {
            erased.push(source);
            onDelete?.(source);
          },
          onBlank: purgeCards && (source => {
            const session = migratedRaw?.storageSession(db, selection, source) ?? source;
            if (!readRawRow(db, selection, session, source.messageId)) erased.push(source);
          }),
        });
        purgeCards?.(db, tx, selection, erased);
        eraseWithheldSourceVectors?.(db, selection.owner);
        return changed(db, tx, selection, counts, denied);
      });
    },
  };

  /** @param {Connection} db @param {Scope} scope @param {import("./raw-rows.mjs").Session} session
   * @param {readonly CaptureMessage[]} batch @param {ReadonlySet<number>} forgotten @param {ReturnType<typeof readFacts>} facts
   * @param {readonly string[]} [originals]
   */
  function recordImportDenials(db, scope, session, batch, forgotten, facts, originals) {
    const forget = forgetTextFacts(facts);
    if (!forget.length && !forgotten.size) return 0;
    const forgetPolicy = forget.length ? rawFactPolicy(scope, session, forget, hashSession) : undefined;
    const passage = originals && forgetPassageMatcher(scope,
      forget.flatMap(({ fact }) => fact.kind === "text" ? [fact] : []), { failClosed: false });
    /** @param {string} content */
    const matchesCopy = content => passage?.(content) || importTextBlocked(forget, content);
    const denyForgotten = receiptSourceDenier(db, scope, true);
    const decided = new Set();
    let denied = 0;
    // A retained row decides for its address after the full batch.
    for (const [position, { id, content }] of batch.entries()) {
      if (decided.has(id)) continue;
      const archived = readRawRow(db, scope, session, id)?.message;
      const original = originals?.[position];
      const hide = archived ? forgetPolicy?.hides(archived) : forgotten.has(position) ||
        matchesCopy(content) || (original !== undefined && original !== content &&
          (passage?.(original) || importTextBlocked(forget, original, undefined, undefined, false)));
      if (archived || hide) decided.add(id);
      if (hide && denyForgotten(session, id)) denied++;
    }
    if (denied) eraseWithheldSourceVectors?.(db, scope.owner, undefined, true);
    return denied;
  }

  /** The cards and memories that cite this conversation, under any of its names.
   * @param {Connection} db @param {Scope} scope @param {import("./raw-rows.mjs").Session} session */
  function conversationCitations(db, scope, session) {
    const cards = db.prepare(`SELECT DISTINCT namespace_key, card_id FROM cairn_document_card_sources WHERE ${rawSessionWhere}`);
    const memories = db.prepare(`SELECT DISTINCT namespace_key, memory_id FROM cairn_receipts
      WHERE ${rawScopeWhere} AND source_key >= ? AND source_key < ?`);
    return eraseAddresses(scope, [session]).flatMap(address => {
      const prefix = JSON.stringify([address.client, address.sessionId]).slice(0, -1);
      return /** @type {import("./document-card-rows.mjs").CheckItem[]} */ ([...cards.all(...rawSessionKey(scope, address)),
        ...memories.all(...scopeKey(scope), prefix + ",", prefix + "-")]);
    });
  }

  /** @param {Connection} db @param {Scope} scope @param {DocumentCardSourceMessage} source */
  function noteConflict(db, scope, source) {
    // Retain only the scoped address digest. Raw's existing first-write rule is unchanged.
    if (!documentCards && !db.prepare(`SELECT 1 FROM cairn_document_card_generations
      WHERE owner_id = ? AND namespace_key = ?`).get(...scopeKey(scope))) return false;
    return !!db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .run(...scopeKey(scope), cardSourceConflictKey(source)).changes;
  }

  /** @param {ReadonlySet<string>} legacy @param {import("./raw-rows.mjs").Session} session
   * @param {string} messageId @param {string} sessionHash */
  function hasSourceTombstone(legacy, { client, sessionId }, messageId, sessionHash) {
    if (!legacy.size) return false;
    // A migrated alias can still own a tombstone after its last Raw row is gone.
    const blocked = (/** @type {string} */ sessionId) => {
      const address = { client, sessionId, messageId };
      return legacy.has(receiptAddressDenial(address)) || legacy.has(forgottenSharerReceiptDenial(address));
    };
    return blocked(sessionId) || (migratedRaw !== undefined && blocked("legacy-raw:" + sessionHash));
  }

  /** @param {Connection} db @param {import("@cairn-ink/core/ports").Scope} scope
   * @param {import("./raw-rows.mjs").Session} session */
  function addFence(db, scope, session) {
    const hashes = migratedRaw?.fenceHashes(scope, session) ?? [hashSession(scope, session.client, session.sessionId)];
    const insert = db.prepare(`INSERT INTO cairn_raw_fences (owner_id, namespace_key, session_hash)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING`);
    const keys = scopeKey(scope);
    let added = false;
    for (const hash of hashes) if (insert.run(...keys, hash).changes) added = true;
    if (added) advanceSuppressionEpoch(db, scope.owner);
    return added;
  }

  /** @param {import("@cairn-ink/core/ports").Scope} scope
   * @param {import("./raw-rows.mjs").Session[]} sessions */
  function eraseAddresses(scope, sessions) {
    if (!migratedRaw) return sessions;
    return sessions.flatMap(session => {
      const { client, sessionId } = session;
      const hash = hashSession(scope, client, sessionId);
      // Converted archives may retain the original legacy session address.
      return [...new Set([sessionId, "legacy-raw:" + hash, "s1:" + hash])]
        .map(sessionId => ({ client, sessionId }));
    });
  }

  /** @param {Connection} db @param {import("@cairn-ink/core/ports").Tx} tx
   * @param {import("@cairn-ink/core/ports").Scope} selection
   * @param {{rawDeleted: number, ledgerBlanked: number}} counts
   * @param {boolean} [fenced]
   */
  function changed(db, tx, selection, counts, fenced = false) {
    if (fenced || counts.rawDeleted || counts.ledgerBlanked) {
      scrubTitles?.(db, selection);
      index.advanceDerived(db, tx);
    }
    return counts;
  }

  return { raw, counters: () => ({ rawKeyConflict }) };
}
