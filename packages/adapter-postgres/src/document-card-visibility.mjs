import { CoreError, factHidesRow, prepareRowMatchFact } from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { documentCardVisible } from "../../core/src/routing/index.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { createCaptureProofs, hasRawFence } from "./capture-source.mjs";
import { createMaskedFactCheck, retainedDigester } from "./masked-judgment.mjs";
import { FORGOTTEN_RECEIPT, selectMemory, readReceipts, sourceAddressClientPredicates } from "./memory-rows.mjs";
import { createRowFactCheck, readVisibility, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "./memory-visibility.mjs";
import { rawSpanFilter } from "./raw-import.mjs";
import { rawCorrectionAddress, visibleRawCorrection } from "../../core/src/service/raw-correction-verdict.mjs";
import { decodePostgresCorrectionHistory, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { RAW_READ_COLUMNS, RAW_READ_FILTER, decodeRawSegment } from "./raw-read.mjs";
import { prepareRawTextMatcher, rawTextDefinitelyWithheld } from "./raw-purge.mjs";
import { conversationSessions, rawSession } from "./raw-session.mjs";
import { createRawScanFingerprints, verifyForgetGrams } from "./raw-text-fingerprints.mjs";
import { createDeferredRawVisibility } from "./raw-visibility.mjs";

/** @import { FingerprintKey, StoredFact, TextFact } from "../../core/src/index.mjs" */
/** @import { FactMatchRow, PreparedRowMatchFact } from "../../core/src/index.mjs" */
/** @import { DocumentCardSourceMessage, Receipt, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { ForgetFactTexts } from "../../core/src/ports/privacy.d.ts" */
/** @import { DocumentCardMemoryState, DocumentCardTransientDisposition, DocumentCardVisibility, DocumentCardVisibilityInput } from "../../core/src/routing/visibility.mjs" */
/** @import { CardWrite, Links } from "./document-card-rows.mjs" */
/** @import { MemoryEntry, Query } from "./memory-rows.mjs" */
/** @import { MaskedTextJudge, MaskedTextVerdict } from "./masked-judgment.d.mts" */
/** @import { DocumentCardAmendment } from "../../core/src/ports/index.d.ts" */
/** @import { DocumentCardHiddenReason } from "../../core/src/routing/visibility.mjs" */
/** @import { RawReadOptions } from "./raw-visibility.mjs" */
/** @typedef {Partial<RawReadOptions> & {
 *   sessionKey?: (client: string, sessionId: string) => string,
 *   fingerprintKey?: (owner: string) => FingerprintKey | null | Promise<FingerprintKey | null>,
 * }} DocumentCardOptions */

const MISSING_RAW = "missing_raw";
/** @typedef {() => Promise<DocumentCardTransientDisposition | undefined>} SourceDisposition */
/** @typedef {() => Promise<MaskedTextVerdict>} SourceMaskCheck */
/** @typedef {boolean | null | typeof MISSING_RAW | SourceMaskCheck[]} SourceEvidence */

/** @param {readonly SourceEvidence[]} evidence @returns {SourceDisposition | undefined} */
function sourceDispositionFor(evidence) {
  if (!evidence.some(Array.isArray)) return;
  const checks = new Set(evidence.flatMap(result => Array.isArray(result) ? result : []));
  return async () => {
    /** @type {DocumentCardTransientDisposition | undefined} */
    let disposition;
    for (const check of checks) {
      const verdict = await check();
      if (verdict === "masked") disposition = "masked-only";
      else if (verdict === "unavailable") disposition ??= "unavailable";
    }
    return disposition;
  };
}

const LINEAGE_SOURCE_SESSIONS = `SELECT DISTINCT l.session_id FROM capture_raw_lineage l
  WHERE l.user_id = $1 AND l.client = $2 AND l.session_id <> $3 AND l.message_mac = $4
    AND (l.content_mac = $6 OR (l.content_mac IS NULL AND EXISTS (
      SELECT 1 FROM raw_messages root
      WHERE (root.user_id, root.client, root.session_id, root.message_id) = (l.user_id, l.client, l.session_id, $5)
        AND root.content = $7)))`;
const FORGOTTEN_LINEAGE_SOURCE = `SELECT 1 FROM core_forgotten_sources d
  JOIN unnest($3::text[]) AS linked(session_id) ON linked.session_id = d.session_id
  WHERE d.user_id = $1 AND COALESCE(':' || d.core_namespace, '') = '' AND d.message_id = $4
    AND (${sourceAddressClientPredicates("d.client", "$2", "linked.session_id").join(" OR ")}) LIMIT 1`;

/** @param {CardWrite} card */
function bindings(card) {
  return [...(card.sourceMessage ? [card.sourceMessage] : []), ...card.sentences.map(sentence => sentence.source)];
}

/** @param {StoredFact[]} facts @returns {StoredFact<TextFact>[]} */
function textFacts(facts) {
  return /** @type {StoredFact<TextFact>[]} */ (facts.filter(({ fact }) => fact.kind === "text"));
}

/** @param {StoredFact[]} facts @param {Links[number]} link @param {MemoryEntry | null} entry */
function hasCorrection(facts, link, entry) {
  return facts.some(({ fact }) => fact.kind === "text" && (fact.origin === "edit" || fact.origin === "correct") &&
    (!fact.sourceMemory || (fact.sourceMemory.id === link.id &&
      (!entry || fact.sourceMemory.createdAtMs === entry.memory.createdAtMs))));
}

/** @param {FactMatchRow} row @param {readonly Receipt[]} receipts
 * @param {MemoryEntry["memory"]} memory @param {ReturnType<typeof rowVisibilityPolicy>} policy */
function createDefiniteMemoryMatch(row, receipts, memory, policy) {
  const match = prepareTrustedRowMatcher(row, policy);
  const sources = receipts.length ? receipts : [memory.source];
  /** @type {ReturnType<typeof prepareTrustedRowMatcher>[]} */
  const sessions = [];
  /** @type {ReturnType<typeof prepareTrustedRowMatcher>[]} */
  const windows = [];
  return (/** @type {StoredFact} */ { fact }, /** @type {PreparedRowMatchFact} */ prepared) => {
    if (fact.kind === "session") return sources.some(({ client, sessionId }, index) => {
      if (client === null || sessionId === null) return false;
      const matches = sessions[index] ??= prepareTrustedRowMatcher({ ...row, source: { client, sessionId } }, policy);
      return matches(prepared) === true;
    });
    if (fact.kind === "window") return !receipts.length && [memory.createdAtMs, memory.updatedAtMs].some((occurredAtMs, index) => {
      const matches = windows[index] ??= prepareTrustedRowMatcher({
        ...row, source: { client: memory.source.client ?? "", occurredAtMs },
      }, policy);
      return matches(prepared) === true;
    });
    if (fact.kind === "text" && fact.legacyTextHash !== undefined) {
      if (memory.textHash === "sha256:" + fact.legacyTextHash) return true;
      if (fact.mode === "exact") return false;
    }
    return match(prepared) === true;
  };
}

/** @param {DocumentCardOptions} options */
export function createCardVisibility({
  sessionKey = (client, sessionId) => JSON.stringify([client, sessionId]),
  hashSessionKey, lineageSecret, fingerprintKey, fingerprintKeys, onLineageOverflow,
}) {
  /** @param {string} owner */
  async function readKeys(owner) {
    const keys = await fingerprintKeys?.(owner) ?? [];
    const active = fingerprintKey ? await fingerprintKey(owner) : keys[0] ?? null;
    return { active, keys: active ? [active, ...keys.filter(key => key.id !== active.id)] : keys };
  }
  const captureProofs = lineageSecret === undefined ? null : createCaptureProofs(lineageSecret);
  const rawVisibility = lineageSecret === undefined ? null : createDeferredRawVisibility({
    lineageSecret, hashSessionKey, onLineageOverflow, fingerprintKeys: async owner => (await readKeys(owner)).keys,
  });

  /** @param {Query} query @param {Scope} scope
   * @param {{actionId: string, factIds: readonly string[], forgetTexts?: ForgetFactTexts}} [action] */
  function reader(query, scope, action) {
    const owner = scope.owner;
    const actionIds = new Set(action?.factIds);
    /** @type {Promise<StoredFact[]> | undefined} */
    let allFacts;
    const facts = () => allFacts ??= readVisibilityFacts(query, owner, { rawSpans: true })
      .then(rows => rows.filter(({ fact }) => fact.namespace == null));
    /** @type {Promise<StoredFact[]> | undefined} */
    let actionFacts;
    const selected = () => action ? actionFacts ??= facts().then(rows => rows.filter(({ fact, factId }) =>
      actionIds.has(factId) && fact.origin === "forget")) : facts();
    /** @type {Promise<{stored: StoredFact, prepared: PreparedRowMatchFact}[]> | undefined} */
    let preparedFacts;
    const selectedMatches = () => preparedFacts ??= selected().then(rows =>
      rows.map(stored => ({ stored, prepared: prepareRowMatchFact(stored) })));
    /** @type {Map<string, Promise<MemoryEntry | null>>} */
    const memories = new Map();
    /** @type {Map<string, Promise<SourceEvidence>>} */
    const verdicts = new Map();
    /** @type {ReturnType<typeof readKeys> | undefined} */
    let keys;
    /** @type {ReturnType<NonNullable<typeof rawVisibility>> | undefined} */
    let raw;
    /** @type {ReturnType<typeof readVisibility> | undefined} */
    let memoryVisibility;

    /** @param {string} id */
    function memory(id) {
      let entry = memories.get(id);
      if (!entry) memories.set(id, entry = selectMemory(query, owner, null, id));
      return entry;
    }

    /** @param {DocumentCardSourceMessage} source @returns {Promise<SourceEvidence>} */
    async function sourceVerdict(source) {
      const physical = await rawSession(query, scope, source);
      const related = await conversationSessions(query, scope, source);
      const address = [owner, related.map(({ client }) => client), source.sessionId, source.messageId];
      const { rows } = await query(`SELECT ${RAW_READ_COLUMNS} FROM raw_messages r
        WHERE r.user_id = $1 AND r.client = ANY($2::text[]) AND r.session_id = $3 AND r.message_id = $4`, address);

      if (action) {
        if (!rows.length) return null;
        const scoped = (await selectedMatches()).filter(({ stored }) => stored.fact.kind !== "text");
        for (const row of rows) {
          const message = decodeRawSegment(row);
          if (!message.content || message.role !== "user") continue;
          const { client, sessionId, messageId, content, occurredAtMs } = message;
          if (scoped.length) {
            const match = prepareTrustedRowMatcher({
              type: "raw", scope, source: { client, sessionId, occurredAtMs },
              messageKey: messageId, sessionKeyHash: hashSessionKey?.(client, sessionId) ?? "",
              startUtf16: 0, endUtf16: content.length,
            }, { hashSessionKey });
            if (scoped.some(({ prepared }) => match(prepared) === true)) return true;
          }
          if (await actionTextWithheld(content)) return true;
        }
        return rows.some(row => row.client === physical.client && row.role === "user" && row.content) ? false : null;
      }

      const { rows: tombstones } = await query(FORGOTTEN_RECEIPT, [...address, source.client]);
      if (tombstones.length || await hasRawFence(query, { ...source, scope })) return true;
      const policy = await facts();
      for (const { client, sessionId } of related) {
        if (policy.some(stored => stored.fact.kind === "session" && factHidesRow(stored, {
          type: "raw", scope, source: { client, sessionId }, messageKey: source.messageId,
          sessionKeyHash: "", startUtf16: 0, endUtf16: 0,
        }, { hashSessionKey }) !== false)) return true;
        if (!rows.length && rawSpanFilter(policy, { scope, client, sessionId }, hashSessionKey)({ id: source.messageId })) {
          return true;
        }
      }
      const physicalPresent = rows.some(row => row.client === physical.client);
      if (!rawVisibility || !captureProofs) return rows.length === 0 ? MISSING_RAW : physicalPresent ? true : null;
      const visibility = await (raw ??= rawVisibility(query, owner, null));
      const withheldSessions = /** @type {{client: string, session_id: string}[]} */ (JSON.parse(visibility.sessions));
      if (related.some(ref => visibility.withheldClients.includes(ref.client) || withheldSessions.some(session =>
        session.client === ref.client && session.session_id === ref.sessionId))) return true;
      if (!physicalPresent) return rows.length === 0 ? MISSING_RAW : null;
      const { rows: allowed } = await query(selectPostgresCorrectionHistory(`SELECT ${RAW_READ_COLUMNS}, r.user_id FROM raw_messages r
        WHERE ${RAW_READ_FILTER} AND r.client = ANY($8::text[]) AND r.session_id = $9 AND r.message_id = $10`),
      [owner, null, false, null, null, visibility.withheldClients, visibility.sessions, ...address.slice(1)]);
      if (allowed.length !== rows.length || allowed.some(row => row.role !== "user" || !row.content)) return true;
      /** @type {SourceMaskCheck[]} */
      const maskedChecks = [];
      const maskQueue = { queueMaskCheck: (/** @type {SourceMaskCheck} */ check) => {
        /** @type {ReturnType<SourceMaskCheck> | undefined} */
        let result;
        maskedChecks.push(() => result ??= check());
      } };
      const segments = await visibility.visibleBatch(allowed.map(decodeRawSegment), maskQueue);
      if (segments.length !== rows.length) return true;
      for (const [index, original] of segments.entries()) {
        const history = await decodePostgresCorrectionHistory(allowed[index], rawCorrectionAddress(original));
        if (!await visibleRawCorrection(original, history, segment => visibility.visible(segment, maskQueue))) return true;
      }
      // A session fence can cross the whole component. A source denial follows only its own turn.
      for (const { client, sessionId, messageId, content } of segments) {
        const proofs = await captureProofs({ scope, client }, [{ id: messageId, content }]);
        if (!proofs) return true;
        const [{ message_mac, content_mac }] = proofs;
        const { rows: linked } = await query(LINEAGE_SOURCE_SESSIONS,
          [owner, client, sessionId, message_mac, messageId, content_mac, content]);
        if (!linked.length) continue;
        const { rows: denied } = await query(FORGOTTEN_LINEAGE_SOURCE,
          [owner, client, linked.map(row => row.session_id), messageId]);
        if (denied.length) return true;
      }
      return maskedChecks.length ? maskedChecks : false;
    }

    /** @param {DocumentCardSourceMessage} source */
    function sourceEvidence(source) {
      const key = JSON.stringify([source.client, source.sessionId, source.messageId]);
      let result = verdicts.get(key);
      if (!result) {
        result = sourceVerdict(source).catch(error => {
          if (error instanceof CoreError && error.code === "raw_lineage_unavailable") return action ? null : true;
          throw error;
        });
        verdicts.set(key, result);
      }
      return result;
    }

    /** @param {DocumentCardSourceMessage} source @param {boolean} [delivery] */
    async function withheld(source, delivery = false) {
      const verdict = await sourceEvidence(source);
      if (Array.isArray(verdict)) return delivery && (await sourceDispositionFor([verdict])?.()) !== undefined;
      return verdict === MISSING_RAW ? null : verdict;
    }

    /** @type {MaskedTextJudge | null | undefined} */
    let storedTextCheck;
    /**
     * Delivery of an amendment by get and list: its source verdict with any queued masked checks,
     * then its own stored sentence and quote through the masked lane. The stored text is checked
     * even when its Raw source is missing or unrelated. Forget never erases text for a masked-only match.
     * @param {Pick<DocumentCardAmendment, "sourceMessage" | "sentence" | "quote">} amendment
     */
    async function amendmentWithheld({ sourceMessage, sentence, quote }) {
      if (await withheld(sourceMessage, true) === true) return true;
      if (storedTextCheck === undefined) {
        storedTextCheck = createMaskedFactCheck(scope, await facts(),
          async () => (await (keys ??= readKeys(owner))).keys, "card") ?? null;
      }
      return storedTextCheck !== null && await storedTextCheck([sentence, quote]) !== "clear";
    }

    /** @param {PreparedRowMatchFact[]} prepared @param {StoredFact[]} [forgetFacts] */
    function preparedTextMatcher(prepared, forgetFacts) {
      /** @type {Promise<ReturnType<typeof prepareRawTextMatcher>> | undefined} */
      let match;
      return async (/** @type {string} */ content) => {
        if (!prepared.length) return false;
        match ??= (keys ??= readKeys(owner)).then(async ({ keys: available }) => {
          const grams = forgetFacts && action?.forgetTexts && await verifyForgetGrams(forgetFacts, available, action.forgetTexts);
          return prepareRawTextMatcher(scope,
            available.flatMap(key => [{ key, pipeline: "core" }, { key, pipeline: "hosted-v1" }]), prepared,
            grams && createRawScanFingerprints(grams));
        });
        return (await match)(content, undefined);
      };
    }

    /** @type {Promise<ReturnType<typeof preparedTextMatcher>> | undefined} */
    let actionText;
    /** @param {string} content */
    async function actionTextWithheld(content) {
      actionText ??= selectedMatches().then(matches => {
        const text = matches.filter(({ stored }) => stored.fact.kind === "text");
        return preparedTextMatcher(text.map(({ prepared }) => prepared), text.map(({ stored }) => stored));
      });
      return (await actionText)(content);
    }

    /** @param {string} content @param {StoredFact[]} policy */
    async function definitelyWithheld(content, policy) {
      if (action) return actionTextWithheld(content);
      const text = textFacts(policy);
      if (!text.length) return false;
      const { keys: available } = await (keys ??= readKeys(owner));
      return rawTextDefinitelyWithheld(content, undefined,
        available.flatMap(key => [{ key, pipeline: "core" }, { key, pipeline: "hosted-v1" }]), text, scope);
    }

    /** @param {string} memoryId */
    async function erasedMemoryText(memoryId) {
      const policy = (await facts()).filter(({ fact }) =>
        fact.kind === "text" && fact.origin === "forget" && fact.sourceMemory?.id === memoryId);
      return preparedTextMatcher(policy.map(prepareRowMatchFact));
    }

    /** @param {Links[number]} link */
    async function correction(link) {
      const entry = await memory(link.id);
      const revision = entry?.memory.revision;
      const evidence = hasCorrection(await facts(), link, entry);
      const corrected = evidence && (revision === undefined || link.revision < revision);
      return { correctedRevisions: revision !== undefined && (link.revision === 0 || corrected) ? [link.revision] : [],
        unresolvedCorrection: corrected && revision === undefined };
    }

    /** @param {Links[number]} link @returns {Promise<DocumentCardMemoryState>} */
    async function memoryState(link) {
      const entry = await memory(link.id);
      const revision = entry?.memory.revision;
      const policy = await selected();
      if (policy.some(({ fact }) => fact.kind === "identity" && fact.memoryId === link.id &&
          (fact.throughRevision == null || (revision !== undefined && revision <= fact.throughRevision)))) {
        return { status: "forgotten" };
      }
      if (!entry) return { status: !action && hasCorrection(policy, link, null) ? "suppressed" : "unknown" };
      if (action && policy.length) {
        const row = await rowFactCandidate(entry, policy);
        const receipts = (await readReceipts(query, owner, [link.id])).get(link.id) ?? [];
        const matchPolicy = rowVisibilityPolicy(hashSessionKey);
        const preparedFacts = await selectedMatches();
        const definitelyMatches = createDefiniteMemoryMatch(row, receipts, entry.memory, matchPolicy);
        if (preparedFacts.some(({ stored, prepared }) => definitelyMatches(stored, prepared))) {
          return { status: "suppressed" };
        }
        const matches = createRowFactCheck(row, receipts, matchPolicy, entry.memory);
        if (preparedFacts.some(({ stored, prepared }) => matches(stored, prepared))) return { status: "unknown" };
      } else if (!action) {
        const visibility = await (memoryVisibility ??= readVisibility(query, owner, hashSessionKey));
        if ((await visibility.check([entry]))[0].hidden || (link.revision < entry.memory.revision &&
            policy.some(({ fact }) => fact.kind === "text" && fact.origin === "forget" &&
              fact.sourceMemory?.id === link.id && fact.sourceMemory.createdAtMs === entry.memory.createdAtMs))) {
          return { status: "suppressed" };
        }
      }
      const { historical, text: content, createdAtMs: date } = entry.memory;
      return { status: historical ? "historical" : "visible", revision: entry.memory.revision, content, date,
        ...await correction(link) };
    }

    /** @type {StoredFact<TextFact>[] | undefined} */
    let selectedText;
    /** @type {TextFact[] | undefined} */
    let sharedTextFacts;
    /** @type {DocumentCardVisibilityInput["legacyFingerprint"]} */
    let legacyFingerprint;
    /** @type {DocumentCardVisibilityInput["maskedTextKeys"] | null | undefined} */
    let maskKeys;

    /** @param {StoredFact<TextFact>[]} facts */
    function cardMaskKeys(facts) {
      const marked = facts.filter(({ fact }) => fact.text.maskedSpans !== undefined);
      if (!marked.length) return null;
      const required = new Set(marked.flatMap(({ fact: { text } }) => [
        ...(text.keyId != null ? [text.keyId] : []),
        ...text.digests.flatMap(({ keyId }) => keyId != null ? [keyId] : []),
      ]));
      return async () => {
        const { active, keys: available } = await (keys ??= readKeys(owner));
        const matching = [...new Map(available.filter(key => required.has(key.id)).map(key => [key.id, key])).values()];
        if (matching.length !== required.size) throw new CoreError("fingerprint_unavailable");
        const fingerprintKey = matching.find(key => key === active) ?? matching[0] ?? active;
        const digesters = matching.filter(key => key !== fingerprintKey).map(retainedDigester);
        return { fingerprintKey, ...(digesters.length && { digesters }) };
      };
    }

    /** @param {CardWrite} card @param {boolean} [requireRaw] @returns {Promise<DocumentCardVisibilityInput>} */
    async function input(card, requireRaw = true) {
      const { id, origin, sourceMessage, title, body, sourceMemories } = card;
      const policy = await selected();
      const text = selectedText ??= textFacts(policy);
      /** @type {SourceEvidence[]} */
      const verdicts = [];
      for (const source of bindings(card)) verdicts.push(await sourceEvidence(source));
      const blocked = verdicts.includes(true) || (sourceMessage !== null &&
        (await definitelyWithheld(title, policy) || await definitelyWithheld(body, policy)));
      const sourceWithheld = blocked ? true :
        verdicts.includes(null) || (requireRaw && verdicts.includes(MISSING_RAW)) ? null : false;
      /** @type {Map<string, DocumentCardMemoryState>} */
      const memoryStates = new Map();
      for (const link of sourceMemories) memoryStates.set(link.id, await memoryState(link));
      const active = text.length ? (await (keys ??= readKeys(owner))).active : null;
      if (!action && maskKeys === undefined) maskKeys = cardMaskKeys(text);
      // A definite original hide wins. An unresolved original (null) keeps its queued checks so failure
      // recording can tell a masked-only or unavailable source from an ordinary uncertain one.
      const sourceDisposition = sourceWithheld === true ? undefined : sourceDispositionFor(verdicts);
      if (active) legacyFingerprint ??= { key: active, labels: HOSTED_FINGERPRINT_LABELS };
      return { card: { id, scope, origin, sourceMessage, title, body, sourceMemories,
        canonicalSessionKey: sourceMessage ? sessionKey(sourceMessage.client, sourceMessage.sessionId) : null },
        requestedScope: scope, memoryStates, sourceWithheld, textFacts: sharedTextFacts ??= text.map(({ fact }) => fact),
        fingerprintKey: active, ...(legacyFingerprint && { legacyFingerprint }),
        ...(sourceDisposition && { sourceDisposition }), ...(maskKeys && { maskedTextKeys: maskKeys }) };
    }

    /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
    let verifyRequest;
    /** @type {ReturnType<typeof documentCardVisible.maskedForRequest> | undefined} */
    let verifyMask;

    /** @param {DocumentCardVisibilityInput} evidence */
    function checkOriginal(evidence) {
      // The reader already captures one scope's facts and keys for all cards.
      verifyRequest ??= documentCardVisible.forRequest({ ...evidence, maskedTextKeys: undefined });
      const { card, memoryStates, sourceWithheld } = evidence;
      return verifyRequest({ card, memoryStates, sourceWithheld });
    }

    /** @param {DocumentCardVisibilityInput} evidence @param {SourceDisposition} [source]
     * @returns {Promise<DocumentCardVisibility | undefined>}
     */
    async function masked(evidence, source) {
      const sourceMask = await source?.();
      if (sourceMask) return transientHide("source_withheld", sourceMask);
      if (!evidence.maskedTextKeys) return;
      verifyMask ??= documentCardVisible.maskedForRequest(evidence);
      const textMask = await verifyMask(evidence.card);
      if (textMask) return transientHide(evidence.card.sourceMessage ? "source_withheld" : "text_withheld", textMask);
    }

    /** @param {DocumentCardHiddenReason} reason @param {DocumentCardTransientDisposition} disposition
     * @returns {DocumentCardVisibility}
     */
    function transientHide(reason, disposition) {
      return Object.defineProperty({ visible: false, reason }, "disposition", { value: disposition });
    }

    /** @param {DocumentCardVisibilityInput} evidence */
    async function check(evidence) {
      const { card, sourceWithheld } = evidence;
      let original = await checkOriginal(evidence);
      if (original.visible && card.sourceMessage === null && sourceWithheld !== false) {
        // The core authored-card verdict does not inspect Raw sentence bindings.
        original = { visible: false, reason: sourceWithheld ? "source_withheld" : "uncertain" };
      }
      const source = typeof evidence.sourceDisposition === "function" ? evidence.sourceDisposition : undefined;
      if (!original.visible) {
        // Only an unresolved original runs its queued checks here; the original reason name is kept (G4).
        const disposition = sourceWithheld === null && original.reason === "uncertain" ? await source?.() : undefined;
        return disposition ? transientHide(original.reason, disposition) : original;
      }
      return await masked(evidence, source) ?? original;
    }

    /** @param {CardWrite} card */
    async function visible(card) {
      const evidence = await input(card);
      if (!card.sourceMessage && evidence.sourceWithheld !== false) return false;
      return (await check(evidence)).visible;
    }

    /** @param {CardWrite} card @param {typeof checkOriginal} [verify] @param {boolean} [delivery] */
    async function stored(card, verify = documentCardVisible, delivery = false) {
      // Get and list can return drafts that predate Raw or linked memories.
      const evidence = await input(card);
      if (evidence.sourceWithheld === true) return false;
      if (card.sourceMessage === null && !(await verify({
        ...evidence, sourceDisposition: undefined, maskedTextKeys: undefined,
        card: { ...evidence.card, sourceMemories: [] },
      })).visible) return false;
      const linked = card.sourceMemories.every(({ id, revision }) => {
        const state = evidence.memoryStates.get(id);
        if (!state || state.status === "unknown") return revision > 0;
        if (state.status !== "visible" && state.status !== "historical") return false;
        return state.revision >= revision && !state.unresolvedCorrection && !state.correctedRevisions.includes(revision) &&
          (card.sourceMessage !== null || (state.status === "visible" && state.revision === revision));
      });
      if (!linked || !delivery) return linked;
      // A draft can have missing Raw for one binding and a deferred verdict for another.
      const source = typeof evidence.sourceDisposition === "function" ? evidence.sourceDisposition :
        sourceDispositionFor(await Promise.all(bindings(card).map(sourceEvidence)));
      return !await masked(evidence, source);
    }

    return { input, visible, stored, checkOriginal, check, withheld, amendmentWithheld, memory, correction, erasedMemoryText };
  }

  return reader;
}
