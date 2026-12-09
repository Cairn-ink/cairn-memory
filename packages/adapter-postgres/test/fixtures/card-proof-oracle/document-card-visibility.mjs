// Frozen copy from before card-proof batching, used only as a test oracle.
import { CoreError, factHidesRow, prepareRowMatchFact } from "../../../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../../../core/src/privacy/fact-match.mjs";
import { documentCardVisible } from "../../../../core/src/routing/index.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../../../src/fingerprint-labels.mjs";
import { MEMORY_COLUMNS, readEntry, selectMemory, readReceipts, sourceAddressClientPredicates } from "../../../src/memory-rows.mjs";
import { createRowFactCheck, readVisibility, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "../../../src/memory-visibility.mjs";
import { rawSpanFilter } from "../../../src/raw-import.mjs";
import { RAW_READ_COLUMNS, RAW_READ_FILTER, decodeRawSegment } from "../../../src/raw-read.mjs";
import { prepareRawTextMatcher, rawTextDefinitelyWithheld } from "../../../src/raw-purge.mjs";
import { conversationSessionBatch, conversationSessions, rawSession } from "../../../src/raw-session.mjs";
import { createRawScanFingerprints, verifyForgetGrams } from "../../../src/raw-text-fingerprints.mjs";
import { createRawVisibility } from "./raw-visibility.mjs";

/** @import { FingerprintKey, StoredFact, TextFact } from "../../../../core/src/index.mjs" */
/** @import { FactMatchRow, PreparedRowMatchFact } from "../../../../core/src/index.mjs" */
/** @import { DocumentCardSourceMessage, Receipt, Scope } from "../../../../core/src/ports/index.d.ts" */
/** @import { ForgetFactTexts } from "../../../../core/src/ports/privacy.d.ts" */
/** @import { DocumentCardMemoryState, DocumentCardVisibilityInput } from "../../../../core/src/routing/visibility.mjs" */
/** @import { CardWrite, Links } from "../../../src/document-card-rows.mjs" */
/** @import { MemoryEntry, Query } from "../../../src/memory-rows.mjs" */
/** @import { RawReadOptions } from "./raw-visibility.mjs" */
/** @typedef {Partial<RawReadOptions> & {
 *   sessionKey?: (client: string, sessionId: string) => string,
 *   fingerprintKey?: (owner: string) => FingerprintKey | null | Promise<FingerprintKey | null>,
 * }} DocumentCardOptions */

const MISSING_RAW = "missing_raw";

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
  const rawVisibility = lineageSecret === undefined ? null : createRawVisibility({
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
    /** @type {Map<string, Promise<boolean | null | typeof MISSING_RAW>>} */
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

    /** @param {DocumentCardSourceMessage} source */
    const sourceKey = ({ client, sessionId, messageId }) => JSON.stringify([client, sessionId, messageId]);

    /** @param {DocumentCardSourceMessage} source */
    async function actionSourceVerdict(source) {
      const physical = await rawSession(query, scope, source);
      const related = await conversationSessions(query, scope, source);
      const { rows } = await query(`SELECT ${RAW_READ_COLUMNS} FROM raw_messages r
        WHERE r.user_id = $1 AND r.client = ANY($2::text[]) AND r.session_id = $3 AND r.message_id = $4`,
      [owner, related.map(({ client }) => client), source.sessionId, source.messageId]);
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

    /** @param {DocumentCardSourceMessage[]} sources */
    async function primeSources(sources) {
      if (!sources.length) return;
      /** @type {{source: DocumentCardSourceMessage, key: string, physical: string, clients: string[]}[]} */
      const addresses = [];
      const locations = await conversationSessionBatch(query, scope, sources);
      for (const [i, source] of sources.entries()) {
        const key = sourceKey(source);
        const location = locations[i];
        if (location) addresses.push({ source, key, ...location });
        else verdicts.set(key, Promise.resolve(true));
      }
      if (!addresses.length) return;
      const visibility = rawVisibility && await (raw ??= rawVisibility(query, owner, null));
      const encoded = JSON.stringify(addresses.map(({ key, source, clients }) =>
        ({ key, client: source.client, session_id: source.sessionId, message_id: source.messageId, clients })));
      /** @param {string} client */
      const relatedClient = client => [`${client} = ANY(a.clients)`,
        ...sourceAddressClientPredicates(client, "a.client", "a.session_id")].join(" OR ");
      const addressesSql = `jsonb_to_recordset($2::jsonb)
        AS a(key text, client text, session_id text, message_id text, clients text[])`;
      const { rows: deniedRows } = await query(`SELECT a.key FROM ${addressesSql}
        WHERE EXISTS (SELECT 1 FROM core_memory_receipts f
          WHERE f.user_id = $1 AND f.session_id = a.session_id AND f.message_id = a.message_id
            AND f.forgotten_at IS NOT NULL AND (${relatedClient("f.client")}))
        OR EXISTS (SELECT 1 FROM core_forgotten_sources d
          WHERE d.user_id = $1 AND d.core_namespace IS NULL AND d.session_id = a.session_id
            AND d.message_id = a.message_id AND (${relatedClient("d.client")}))`, [owner, encoded]);
      const denied = new Set(deniedRows.map(row => row.key));
      const { rows } = await query(`SELECT a.key,
        EXISTS (SELECT 1 FROM capture_raw_fences f WHERE f.user_id = $1 AND f.session_id = a.session_id
          AND f.client = ANY(a.clients)) AS fenced,
        ${RAW_READ_COLUMNS}, (${RAW_READ_FILTER}) AS allowed
      FROM jsonb_to_recordset($8::jsonb) AS a(key text, client text, session_id text, message_id text, clients text[])
      LEFT JOIN raw_messages r ON r.user_id = $1 AND r.client = ANY(a.clients)
        AND r.session_id = a.session_id AND r.message_id = a.message_id`,
      [owner, null, false, null, null, visibility?.withheldClients ?? [], visibility?.sessions ?? "[]", encoded]);
      const byAddress = new Map();
      for (const row of rows) {
        const matches = byAddress.get(row.key) ?? [];
        matches.push(row);
        byAddress.set(row.key, matches);
      }
      const policy = await facts();
      const withheldSessions = /** @type {{client: string, session_id: string}[]} */ (JSON.parse(visibility?.sessions ?? "[]"));
      for (const { source, key, physical, clients } of addresses) {
        const matches = byAddress.get(key) ?? [];
        const present = matches.filter((/** @type {any} */ row) => row.id !== null);
        const { sessionId, messageId } = source;
        let verdict = true;
        if (matches.length && !denied.has(key) && !matches[0].fenced && !clients.some(client =>
          policy.some(stored => stored.fact.kind === "session" && factHidesRow(stored, {
            type: "raw", scope, source: { client, sessionId }, messageKey: messageId,
            sessionKeyHash: "", startUtf16: 0, endUtf16: 0,
          }, { hashSessionKey }) !== false) ||
          (!present.length && rawSpanFilter(policy, { scope, client, sessionId }, hashSessionKey)({ id: messageId })) ||
          visibility?.withheldClients.includes(client) || withheldSessions.some(session =>
            session.client === client && session.session_id === sessionId))) {
          if (!present.length) {
            verdicts.set(key, Promise.resolve(MISSING_RAW));
            continue;
          }
          if (!present.some((/** @type {any} */ row) => row.client === physical)) {
            verdicts.set(key, Promise.resolve(null));
            continue;
          }
          if (visibility && present.every((/** @type {any} */ row) => row.allowed && row.role === "user" && row.content)) {
            verdict = (await visibility.visibleBatch(present.map(decodeRawSegment))).length !== present.length;
          }
        }
        verdicts.set(key, Promise.resolve(verdict));
      }
    }

    const memoryHidden = new Map();
    /** @param {CardWrite[]} cards */
    async function prime(cards) {
      const sources = new Map(cards.flatMap(bindings).map(source => [sourceKey(source), source]));
      const ids = [...new Set(cards.flatMap(({ sourceMemories }) => sourceMemories.map(({ id }) => id)))];
      if (ids.length) {
        const { rows } = await query(`SELECT ${MEMORY_COLUMNS} FROM memories
          WHERE user_id = $1 AND core_namespace IS NULL AND id = ANY($2::text[])`, [owner, ids]);
        const entries = rows.map(row => readEntry(row, owner));
        const byId = new Map(entries.map(entry => [entry.memory.id, entry]));
        for (const id of ids) memories.set(id, Promise.resolve(byId.get(id) ?? null));
        const visibility = await (memoryVisibility ??= readVisibility(query, owner, hashSessionKey));
        for (const { memory, hidden } of await visibility.check(entries)) memoryHidden.set(memory.id, hidden);
      }
      await primeSources([...sources.values()]);
    }

    /** @param {DocumentCardSourceMessage} source */
    function sourceEvidence(source) {
      const key = sourceKey(source);
      let result = verdicts.get(key);
      if (!result) {
        result = (action ? actionSourceVerdict(source) : primeSources([source]).then(async () =>
          await verdicts.get(key) ?? null)).catch(error => {
          if (error instanceof CoreError && error.code === "raw_lineage_unavailable") return action ? null : true;
          throw error;
        });
        if (action) verdicts.set(key, result);
      }
      return result;
    }

    /** @param {DocumentCardSourceMessage} source */
    async function withheld(source) {
      const verdict = await sourceEvidence(source);
      return verdict === MISSING_RAW ? null : verdict;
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
        if ((memoryHidden.get(link.id) ?? (await visibility.check([entry]))[0].hidden) || (link.revision < entry.memory.revision &&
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

    /** @param {CardWrite} card @param {boolean} [requireRaw] @returns {Promise<DocumentCardVisibilityInput>} */
    async function input(card, requireRaw = true) {
      const { id, origin, sourceMessage, title, body, sourceMemories } = card;
      const policy = await selected();
      const text = selectedText ??= textFacts(policy);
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
      if (active) legacyFingerprint ??= { key: active, labels: HOSTED_FINGERPRINT_LABELS };
      return { card: { id, scope, origin, sourceMessage, title, body, sourceMemories,
        canonicalSessionKey: sourceMessage ? sessionKey(sourceMessage.client, sourceMessage.sessionId) : null },
        requestedScope: scope, memoryStates, sourceWithheld, textFacts: sharedTextFacts ??= text.map(({ fact }) => fact),
        fingerprintKey: active, ...(legacyFingerprint && { legacyFingerprint }) };
    }

    /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
    let verifyRequest;
    /** @param {DocumentCardVisibilityInput} evidence */
    function check(evidence) {
      // The reader already captures one scope's facts and keys for all cards.
      verifyRequest ??= documentCardVisible.forRequest(evidence);
      const { card, memoryStates, sourceWithheld } = evidence;
      return verifyRequest({ card, memoryStates, sourceWithheld });
    }

    /** @param {CardWrite} card */
    async function visible(card) {
      const evidence = await input(card);
      if (!card.sourceMessage && evidence.sourceWithheld !== false) return false;
      return (await check(evidence)).visible;
    }

    /** @param {CardWrite} card @param {typeof check} [verify] */
    async function stored(card, verify = documentCardVisible) {
      // Draft records can predate Raw or the linked memories. Delivery requires
      // the stricter verdict even when the store can return a draft.
      const evidence = await input(card);
      if (evidence.sourceWithheld === true) return false;
      if (card.sourceMessage === null && !(await verify({
        ...evidence, card: { ...evidence.card, sourceMemories: [] },
      })).visible) return false;
      return card.sourceMemories.every(({ id, revision }) => {
        const state = evidence.memoryStates.get(id);
        if (!state || state.status === "unknown") return revision > 0;
        if (state.status !== "visible" && state.status !== "historical") return false;
        return state.revision >= revision && !state.unresolvedCorrection && !state.correctedRevisions.includes(revision) &&
          (card.sourceMessage !== null || (state.status === "visible" && state.revision === revision));
      });
    }

    return { input, visible, stored, check, withheld, memory, correction, erasedMemoryText, prime };
  }

  return reader;
}
