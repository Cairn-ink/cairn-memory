import { sourceCheck, sourceVerdicts } from "./delivery-sources.mjs";
import { CoreError, prepareRowMatchFact } from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { LIVE_CARD, PERSONAL_CARD, unionLinks } from "./document-card-rows.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { createMaskedFactCheck, createRegroupReceiptCheck, deliveryMaskFacts, retainedDigester } from "./masked-judgment.mjs";
import { CREATED_MS, readCandidate, selectVisibilityMemory, readReceipts, sourceAddressClientPredicates } from "./memory-rows.mjs";
import { createRowFactCheck, needsTextMarks, readVisibility, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "./memory-visibility.mjs";
import { rawSpanFilter } from "./raw-import.mjs";
import { rawCorrectionAddress, visibleRawCorrection } from "../../core/src/service/raw-correction-verdict.mjs";
import { decodePostgresCorrectionHistory, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { RAW_READ_COLUMNS, RAW_READ_FILTER, decodeRawSegment } from "./raw-read.mjs";
import { prepareRawTextMatcher } from "./raw-purge.mjs";
import { conversationSessionBatch, conversationSessions, rawSession } from "./raw-session.mjs";
import { createRawScanFingerprints, verifyForgetGrams } from "./raw-text-fingerprints.mjs";
import { cachedMaskVerdict, maskDigest, maskKeyRingDigest, regroupMaskKeys } from "./regroup-mask-cache.mjs";
import { createDeferredRawVisibility } from "./raw-visibility.mjs";

/** @import { FingerprintKey, StoredFact, TextFact } from "../../core/src/index.mjs" */
/** @import { FactMatchRow, PreparedRowMatchFact } from "../../core/src/index.mjs" */
/** @import { DocumentCardSourceMessage, Receipt, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { ForgetFactTexts } from "../../core/src/ports/privacy.d.ts" */
/** @import { DocumentCardMemoryState, DocumentCardTransientDisposition, DocumentCardVisibility, DocumentCardVisibilityInput } from "../../core/src/routing/visibility.mjs" */
/** @import { CardWrite, Links } from "./document-card-rows.mjs" */
/** @import { CandidateEntry, MemoryEntry, Query } from "./memory-rows.mjs" */
/** @import { MaskedTextJudge, MaskedTextVerdict } from "./masked-judgment.d.mts" */
/** @import { DocumentCardAmendment } from "../../core/src/ports/index.d.ts" */
/** @import { DocumentCardHiddenReason } from "../../core/src/routing/visibility.mjs" */
/** @import { RawReadOptions } from "./raw-visibility.mjs" */
/** @typedef {Partial<RawReadOptions> & {
 *   textMarks?: boolean,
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

/** @param {SourceMaskCheck[]} checks */
function queueSourceChecks(checks) {
  return { queueMaskCheck(/** @type {SourceMaskCheck} */ check) {
    /** @type {ReturnType<SourceMaskCheck> | undefined} */
    let result;
    checks.push(() => result ??= check());
  } };
}

const LINEAGE_SOURCE_SESSIONS = `SELECT DISTINCT a.key, a.client, a.message_id, l.session_id
  FROM jsonb_to_recordset($2::jsonb)
  AS a(key text, client text, session_id text, message_id text, content text, message_mac text, content_mac text)
  JOIN capture_raw_lineage l ON l.user_id = $1 AND l.client = a.client
    AND l.session_id <> a.session_id AND l.message_mac = a.message_mac
  WHERE l.content_mac = a.content_mac OR (l.content_mac IS NULL AND EXISTS (
    SELECT 1 FROM raw_messages root
    WHERE (root.user_id, root.client, root.session_id, root.message_id) =
      (l.user_id, l.client, l.session_id, a.message_id) AND root.content = a.content))`;
const FORGOTTEN_LINEAGE_SOURCES = `SELECT DISTINCT linked.key FROM jsonb_to_recordset($2::jsonb)
  AS linked(key text, client text, message_id text, session_id text)
  WHERE EXISTS (
    SELECT 1 FROM core_forgotten_sources d
    WHERE d.user_id = $1 AND d.session_id = linked.session_id
      AND COALESCE(':' || d.core_namespace, '') = '' AND d.message_id = linked.message_id
      AND (${sourceAddressClientPredicates("d.client", "linked.client", "linked.session_id").join(" OR ")})
  )`;

/** @typedef {MemoryEntry | (CandidateEntry & {memory: {historical: boolean}})} LinkEntry */

/** @param {Scope} scope @param {DocumentCardSourceMessage} source @param {string} session @param {number} revision */
function routerIdentity({ owner, namespace }, { client, messageId }, session, revision) {
  return JSON.stringify(["document-card", owner, namespace, client, session, messageId, revision]);
}

/** @param {unknown} sentences @param {number} bodyLength @param {DocumentCardSourceMessage} source */
function singleSourceSentences(sentences, bodyLength, source) {
  // Database JSON has ordinary arrays and objects. A SQL character count is a lower bound on UTF-16 length.
  return Array.isArray(sentences) && sentences.every(sentence => {
    const start = sentence?.start, end = sentence?.end, binding = sentence?.source;
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end <= bodyLength &&
      binding?.client === source.client && binding.sessionId === source.sessionId && binding.messageId === source.messageId;
  });
}

/** @type {Promise<number | null> | undefined} */
let routerRevision;

async function readRouterRevision() {
  // Verify the builder's identity format once before moving its SHA-256 computation into the address query.
  const scope = { owner: "card-proof", namespace: null };
  const source = { client: "fixture", sessionId: "session", messageId: "message" };
  const session = JSON.stringify([source.client, source.sessionId]);
  const { card } = await buildDocumentCard({ id: source.messageId, role: "user", content: "." }, {
    scope, client: source.client, canonicalSessionKey: session,
  });
  return card && card.id === await sha256Hex(routerIdentity(scope, source, session, card.revision)) ? card.revision : null;
}

/** @template {string | null} T @param {(client: string, sessionId: string) => T} makeKey */
function memoizeSessionKeys(makeKey) {
  /** @type {Map<string, Map<string, T>>} */
  const clients = new Map();
  return (/** @type {string} */ client, /** @type {string} */ sessionId) => {
    let sessions = clients.get(client);
    if (!sessions) clients.set(client, sessions = new Map());
    let key = sessions.get(sessionId);
    if (key === undefined) sessions.set(sessionId, key = makeKey(client, sessionId));
    return key;
  };
}

/** @param {CardWrite} card */
function bindings(card) {
  return [...(card.sourceMessage ? [card.sourceMessage] : []), ...card.sentences.map(sentence => sentence.source)];
}

/** @param {StoredFact[]} facts @returns {StoredFact<TextFact>[]} */
function textFacts(facts) {
  return /** @type {StoredFact<TextFact>[]} */ (facts.filter(({ fact }) => fact.kind === "text"));
}

/** @param {StoredFact[]} facts @param {Links[number]} link @param {LinkEntry | null} entry */
function hasCorrection(facts, link, entry) {
  return facts.some(({ fact }) => fact.kind === "text" && (fact.origin === "edit" || fact.origin === "correct") &&
    (!fact.sourceMemory || (fact.sourceMemory.id === link.id &&
      (!entry || fact.sourceMemory.createdAtMs === entry.memory.createdAtMs))));
}

/** @param {LinkEntry | null} entry @param {Links[number]} link @param {StoredFact[]} facts */
function correctionEvidence(entry, link, facts) {
  const revision = entry?.memory.revision;
  const corrected = hasCorrection(facts, link, entry) && (revision === undefined || link.revision < revision);
  return { correctedRevisions: revision !== undefined && (link.revision === 0 || corrected) ? [link.revision] : [],
    unresolvedCorrection: corrected && revision === undefined };
}

/** @param {FactMatchRow} row @param {readonly Receipt[]} receipts
 * @param {LinkEntry["memory"]} memory @param {ReturnType<typeof rowVisibilityPolicy>} policy */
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
  textMarks = false, sessionKey = (client, sessionId) => JSON.stringify([client, sessionId]),
  hashSessionKey, lineageSecret, fingerprintKey, fingerprintKeys, onLineageOverflow,
}) {
  /** @param {string} owner */
  async function readKeys(owner) {
    const keys = (await fingerprintKeys?.(owner) ?? []).map(({ id, signingKey }) => ({ id, signingKey }));
    const provided = fingerprintKey ? await fingerprintKey(owner) : keys[0] ?? null;
    const active = provided ? { id: provided.id, signingKey: provided.signingKey } : null;
    return { active, keys: active ? [active, ...keys.filter(key => key.id !== active.id)] : keys };
  }
  const captureProofs = lineageSecret === undefined ? null : createCaptureProofs(lineageSecret);
  const rawVisibility = lineageSecret === undefined ? null : createDeferredRawVisibility({
    lineageSecret, hashSessionKey, onLineageOverflow, fingerprintKeys: async owner => (await readKeys(owner)).keys,
  });

  /** @param {Query} query @param {Scope} scope
   * @param {{actionId: string, factIds: readonly string[], forgetTexts?: ForgetFactTexts}} [action]
   * @param {import("./regroup-mask-cache.mjs").RegroupMaskCache} [regroupCache] */
  function reader(query, scope, action, regroupCache) {
    const owner = scope.owner;
    const hashSession = hashSessionKey && memoizeSessionKeys(hashSessionKey);
    const canonicalSession = sessionKey === hashSessionKey && hashSession ? hashSession : memoizeSessionKeys(sessionKey);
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
    /** @type {Map<string, Promise<LinkEntry | null>>} */
    const memories = new Map();
    /** @type {Map<string, Promise<SourceEvidence>>} */
    const verdicts = new Map();
    /** @type {Map<string, string>} */
    const routerIds = new Map();
    /** @type {ReturnType<typeof readKeys> | undefined} */
    let keys;
    /** @type {ReturnType<NonNullable<typeof rawVisibility>> | undefined} */
    let raw;
    /** @type {ReturnType<typeof readVisibility> | undefined} */
    let memoryVisibility;

    /** @param {readonly string[]} ids @param {Map<string, Links> | undefined} sources */
    async function simpleProofs(ids, sources) {
      /** @type {Map<string, string>} */
      const hashes = new Map();
      // An unavailable fact snapshot must be handled by the ordinary reader, including empty card sets.
      if (!owner || (await facts().then(policy => policy.length > 0, () => true))) return { hashes, remaining: ids };
      const revision = await (routerRevision ??= readRouterRevision().catch(() => null));
      if (revision === null) return { hashes, remaining: ids };
      const { rows: [policy] } = await query(`SELECT
        NOT EXISTS (SELECT 1 FROM core_forgotten_sources WHERE user_id = $1 AND core_namespace IS NULL)
        AND NOT EXISTS (SELECT 1 FROM core_memory_receipts WHERE user_id = $1 AND forgotten_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM capture_raw_fences WHERE user_id = $1) AS clear`, [owner]);
      if (!policy.clear) return { hashes, remaining: ids };

      // Project just the proof for current router cards with one ordinary Raw address.
      // Uncertain shapes and owners with privacy evidence go through the full matcher.
      await query("SET LOCAL jit = off");
      const { rows } = await query(`WITH wanted AS MATERIALIZED (
        SELECT c.id, c.content_hash, c.source_client, c.source_session_id, c.source_message_id,
          c.source_memories, c.origin, c.stale, c.date_ms, c.sentences, length(c.body) AS body_length
        FROM document_cards c WHERE ${PERSONAL_CARD} AND ${LIVE_CARD} AND c.id = ANY($2::text[])
      ), links AS (
        SELECT w.id AS card_id, l.link
        FROM wanted w CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(w.source_memories) = 'array' THEN w.source_memories ELSE '[]'::jsonb END
        ) AS l(link)
      ), blocked AS MATERIALIZED (
        SELECT l.card_id FROM links l
        LEFT JOIN memories m ON m.user_id = $1 AND m.core_namespace IS NULL AND m.id = l.link->>'id'
          WHERE m.id IS NULL OR m.revision <= 0 OR m.currentness = 'historical'
            OR jsonb_typeof(l.link->'id') IS DISTINCT FROM 'string' OR l.link->>'id' = ''
            OR to_jsonb(m.revision) IS DISTINCT FROM l.link->'revision'
        UNION ALL
        SELECT w.id FROM wanted w JOIN raw_messages r ON r.user_id = $1
          AND (r.client, r.session_id, r.message_id) = (w.source_client, w.source_session_id, w.source_message_id)
        -- Raw-backed cards need the correction and lineage checks in primeSources.
      ) SELECT c.id, c.content_hash, c.source_client, c.source_session_id, c.source_message_id,
        c.sentences, c.body_length,
        CASE WHEN $3::boolean THEN c.source_memories END AS source_memories,
        CASE WHEN c.origin = 'router' AND c.stale = '[]'::jsonb
          AND c.id <> '' AND c.content_hash <> ''
          AND c.source_client <> '' AND c.source_session_id <> '' AND c.source_message_id <> ''
          AND NOT starts_with(c.source_session_id, 'mcp-save:')
          AND (c.date_ms IS NULL OR c.date_ms BETWEEN -9007199254740991 AND 9007199254740991)
          AND jsonb_typeof(c.source_memories) = 'array'
        THEN NOT EXISTS (SELECT 1 FROM blocked WHERE card_id = c.id) ELSE false END AS checked
      FROM wanted c`,
      [owner, ids, sources !== undefined]);

      const remaining = [];
      const candidates = [];
      const preimages = [];
      for (const row of rows) {
        const source = { client: row.source_client, sessionId: row.source_session_id, messageId: row.source_message_id };
        if (!row.checked || !singleSourceSentences(row.sentences, row.body_length, source)) {
          remaining.push(row.id);
          continue;
        }
        try {
          const session = canonicalSession(source.client, source.sessionId);
          if (typeof session !== "string" || !session) continue;
          const links = sources ? unionLinks(row.source_memories) : [];
          candidates.push({ id: row.id, hash: row.content_hash, links });
          preimages.push(routerIdentity(scope, source, session, revision));
        } catch {
          remaining.push(row.id);
        }
      }
      if (candidates.length) {
        const { rows: verified } = await query(`SELECT position::int FROM unnest($1::text[], $2::text[])
          WITH ORDINALITY AS p(id, identity, position)
          WHERE p.id = encode(sha256(convert_to(p.identity, 'UTF8')), 'hex')`, [candidates.map(({ id }) => id), preimages]);
        for (const { position } of verified) {
          const { id, hash, links } = candidates[position - 1];
          hashes.set(id, hash);
          sources?.set(id, links);
        }
      }
      return { hashes, remaining };
    }

    /** @param {string} id */
    function memory(id) {
      let entry = memories.get(id);
      if (!entry) memories.set(id, entry = textMarks
        ? selected().then(policy => selectVisibilityMemory(query, owner, null, id, needsTextMarks(policy)))
        : selectVisibilityMemory(query, owner, null, id, false));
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
        if (await cardTextWithheld(content)) return true;
      }
      return rows.some(row => row.client === physical.client && row.role === "user" && row.content) ? false : null;
    }

    /** @param {DocumentCardSourceMessage[]} sources @param {Map<string, string>} [identities] */
    async function primeSources(sources, identities) {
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
      const policy = await facts();
      const visibility = rawVisibility && await (raw ??= rawVisibility(query, owner, null, {
        facts: policy, hashSessionKey: hashSession, regroupCache, fingerprintKeys: async () => (await (keys ??= readKeys(owner))).keys,
      }));
      const encoded = JSON.stringify(addresses.map(({ key, source, clients }) =>
        ({ key, client: source.client, session_id: source.sessionId, message_id: source.messageId, clients,
          identity: identities?.get(key) })));
      /** @param {string} client */
      const relatedClient = client => [`${client} = ANY(a.clients)`,
        ...sourceAddressClientPredicates(client, "a.client", "a.session_id")].join(" OR ");
      // The address covers denials for its own client. An archived alias may have additional denials.
      const { rows: deniedRows } = await query(`SELECT a.key FROM jsonb_to_recordset($2::jsonb)
        AS a(key text, client text, session_id text, message_id text, clients text[])
        WHERE EXISTS (SELECT 1 FROM core_memory_receipts f
          WHERE f.user_id = $1 AND f.session_id = a.session_id AND f.message_id = a.message_id
            AND f.forgotten_at IS NOT NULL AND (${relatedClient("f.client")}))
        OR EXISTS (SELECT 1 FROM core_forgotten_sources d
          WHERE d.user_id = $1 AND d.core_namespace IS NULL AND d.session_id = a.session_id
            AND d.message_id = a.message_id AND (${relatedClient("d.client")}))`, [owner, encoded]);
      const denied = new Set(deniedRows.map(row => row.key));
      const { rows } = await query(selectPostgresCorrectionHistory(`WITH addresses AS MATERIALIZED (
        SELECT a.*, encode(sha256(convert_to(a.identity, 'UTF8')), 'hex') AS router_id,
          EXISTS (SELECT 1 FROM capture_raw_fences f WHERE f.user_id = $1 AND f.session_id = a.session_id
            AND f.client = ANY(a.clients)) AS fenced
        FROM jsonb_to_recordset($8::jsonb)
          AS a(key text, client text, session_id text, message_id text, clients text[], identity text)
      ) SELECT a.key, a.fenced, a.router_id, ${RAW_READ_COLUMNS}, r.user_id,
        (${RAW_READ_FILTER}) AS allowed
      FROM addresses a
      LEFT JOIN raw_messages r ON r.user_id = $1 AND r.client = ANY(a.clients)
        AND r.session_id = a.session_id AND r.message_id = a.message_id`),
      [owner, null, false, null, null, visibility?.withheldClients ?? [], visibility?.sessions ?? "[]", encoded]);
      const byAddress = new Map();
      for (const row of rows) {
        if (row.router_id !== null) routerIds.set(row.key, row.router_id);
        const matches = byAddress.get(row.key) ?? [];
        matches.push(row);
        byAddress.set(row.key, matches);
      }
      const sessions = policy.filter(({ fact }) => fact.kind === "session").map(prepareRowMatchFact);
      const rawSpans = policy.filter(({ fact }) => fact.kind === "rawSpan");
      const withheldClients = new Set(visibility?.withheldClients ?? []);
      const withheldSessions = new Set(/** @type {{client: string, session_id: string}[]} */ (
        JSON.parse(visibility?.sessions ?? "[]")).map(({ client, session_id }) => JSON.stringify([client, session_id])));
      /** @type {Map<string, boolean>} */
      const sessionVerdicts = new Map();
      /** @type {Map<string, ReturnType<typeof rawSpanFilter>>} */
      const spanFilters = new Map();
      const candidates = new Map();
      const segments = new Map();
      for (const { source, key, physical, clients } of addresses) {
        const matches = byAddress.get(key) ?? [];
        const present = matches.filter((/** @type {any} */ row) => row.id !== null);
        const { sessionId, messageId } = source;
        if (matches.length && !denied.has(key) && !matches[0].fenced && !clients.some(client => {
          if (withheldClients.has(client)) return true;
          if (!withheldSessions.size && !sessions.length && (present.length || !rawSpans.length)) return false;
          const session = JSON.stringify([client, sessionId]);
          let withheld = sessionVerdicts.get(session);
          if (withheld === undefined) {
            const match = prepareTrustedRowMatcher({
              type: "raw", scope, source: { client, sessionId }, messageKey: messageId,
              sessionKeyHash: "", startUtf16: 0, endUtf16: 0,
            }, { hashSessionKey: hashSession });
            withheld = withheldSessions.has(session) || sessions.some(fact => match(fact) !== false);
            sessionVerdicts.set(session, withheld);
          }
          if (withheld || present.length) return withheld;
          let spans = spanFilters.get(session);
          if (!spans) spanFilters.set(session, spans = rawSpanFilter(rawSpans, { scope, client, sessionId }, hashSession));
          return spans({ id: messageId });
        })) {
          if (!present.length) {
            verdicts.set(key, Promise.resolve(MISSING_RAW));
            continue;
          }
          if (!present.some((/** @type {any} */ row) => row.client === physical)) {
            verdicts.set(key, Promise.resolve(null));
            continue;
          }
          if (visibility && captureProofs &&
              present.every((/** @type {any} */ row) => row.allowed && row.role === "user" && row.content)) {
            candidates.set(key, present);
            for (const row of present) if (!segments.has(row.id)) segments.set(row.id, decodeRawSegment(row));
            continue;
          }
        }
        verdicts.set(key, Promise.resolve(true));
      }
      if (visibility && captureProofs && segments.size) {
        /** @type {Map<string, SourceMaskCheck[]>} */
        const visible = new Map();
        for (const [id, segment] of segments) {
          /** @type {SourceMaskCheck[]} */
          const checks = [];
          const allowed = await visibility.visible(segment, queueSourceChecks(checks));
          if (allowed) visible.set(id, checks);
        }
        const lineage = [];
        const blocked = new Set(candidates.keys());
        /** @type {Map<string, SourceMaskCheck[]>} */
        const maskChecks = new Map();
        for (const [key, rows] of candidates) {
          if (rows.some((/** @type {any} */ row) => !visible.has(row.id))) continue;
          /** @type {SourceMaskCheck[]} */
          const checks = rows.flatMap((/** @type {any} */ row) => visible.get(row.id) ?? []);
          const queue = queueSourceChecks(checks);
          const originals = rows.map((/** @type {any} */ row) => segments.get(row.id));
          const corrections = await Promise.all(rows.map(async (/** @type {any} */ row, /** @type {number} */ i) => {
            const original = originals[i];
            const history = await decodePostgresCorrectionHistory(row, rawCorrectionAddress(original));
            return visibleRawCorrection(original, history, segment => visibility.visible(segment, queue));
          }));
          if (corrections.some(result => !result)) continue;
          const proofs = await Promise.all(originals.map(async (/** @type {ReturnType<typeof decodeRawSegment>} */ original) => {
            const { client, sessionId, messageId, content } = original;
            const signed = await captureProofs({ scope, client }, [{ id: messageId, content }]);
            return signed && { key, client, session_id: sessionId, message_id: messageId, content, ...signed[0] };
          }));
          if (proofs.some(proof => !proof)) continue;
          blocked.delete(key);
          if (checks.length) maskChecks.set(key, checks);
          lineage.push(...proofs);
        }
        // A session fence can cross the whole component. A source denial follows only its own turn.
        if (lineage.length) {
          const { rows: linked } = await query(LINEAGE_SOURCE_SESSIONS, [owner, JSON.stringify(lineage)]);
          if (linked.length) {
            const { rows: forgotten } = await query(FORGOTTEN_LINEAGE_SOURCES, [owner, JSON.stringify(linked)]);
            for (const { key } of forgotten) blocked.add(key);
          }
        }
        for (const key of candidates.keys()) {
          verdicts.set(key, Promise.resolve(blocked.has(key) ? true : maskChecks.get(key) ?? false));
        }
      }
    }

    // Preserve the original memory states for the purge and regroup lanes.
    // Transient verdicts travel in sourceDisposition, including on linked-only cards.
    /** @type {Map<string, MaskedTextVerdict>} */
    const dependencies = new Map();
    const provider = fingerprintKeys || fingerprintKey ? async () => (await (keys ??= readKeys(owner))).keys : undefined;
    const delivery = { fingerprintKeys: provider, lineageSecret, regroup: !!regroupCache };
    /** @param {string[]} ids @param {DocumentCardSourceMessage[]} sources @param {StoredFact[]} policy */
    async function checkDependencies(ids, sources, policy) {
      if (action) return;
      const marked = deliveryMaskFacts(policy, owner)?.get(scope.namespace);
      if (!marked) return;
      const pending = ids.filter(id => !dependencies.has(id));
      const direct = sources.filter(source => !dependencies.has(sourceKey(source)));
      if (!pending.length && !direct.length) return;
      const check = regroupCache ? createRegroupReceiptCheck(scope, marked,
        regroupMaskKeys(() => provider?.() ?? []), regroupCache) : sourceCheck(scope, marked, delivery);
      if (!check) return;
      const denied = await sourceVerdicts(query, scope, pending, check, delivery, direct);
      for (const key of [...pending, ...direct.map(sourceKey)]) dependencies.set(key, denied.get(key) ?? "clear");
    }

    const memoryHidden = new Map();
    /** @param {CardWrite[]} cards */
    async function prime(cards) {
      const sources = new Map(cards.flatMap(bindings).map(source => [sourceKey(source), source]));
      const ids = [...new Set(cards.flatMap(({ sourceMemories }) => sourceMemories.map(({ id }) => id)))];
      if (ids.length) {
        const visibility = await (memoryVisibility ??= readVisibility(query, owner, hashSession));
        const columns = visibility.candidateColumns([null], { textMarks });
        const { rows } = await query(`SELECT ${columns}, ${CREATED_MS}::text AS created_ms, currentness FROM memories
          WHERE user_id = $1 AND core_namespace IS NULL AND id = ANY($2::text[])`, [owner, ids]);
        const entries = rows.map(row => {
          const entry = readCandidate(row, owner);
          // Keep the memory identity that owns the private SHA evidence.
          const memory = Object.assign(entry.memory, { historical: row.currentness === "historical" });
          return { ...entry, memory };
        });
        const byId = new Map(entries.map(entry => [entry.memory.id, entry]));
        for (const id of ids) memories.set(id, Promise.resolve(byId.get(id) ?? null));
        for (const { memory, hidden } of await visibility.check(entries)) memoryHidden.set(memory.id, hidden);
      }
      const identities = new Map();
      const routed = cards.flatMap(({ sourceMessage }) => sourceMessage ? [sourceMessage] : []);
      const revision = routed.length ? await (routerRevision ??= readRouterRevision().catch(() => null)) : null;
      if (revision !== null) {
        for (const source of routed) {
          try {
            const session = canonicalSession(source.client, source.sessionId);
            if (typeof session === "string" && session) {
              identities.set(sourceKey(source), routerIdentity(scope, source, session, revision));
            }
          } catch {
            // The per-card input rejects an unavailable session key.
          }
        }
      }
      await primeSources([...sources.values()], identities);
      if (ids.length || sources.size) await checkDependencies(ids, [...sources.values()], await selected());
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
      await checkDependencies([], [sourceMessage], await selected());
      if ((dependencies.get(sourceKey(sourceMessage)) ?? "clear") !== "clear") return true;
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
    let textMatcher;
    /** @param {string} content */
    async function cardTextWithheld(content) {
      textMatcher ??= selectedMatches().then(matches => {
        const text = matches.filter(({ stored }) => stored.fact.kind === "text");
        return preparedTextMatcher(text.map(({ prepared }) => prepared), text.map(({ stored }) => stored));
      });
      return (await textMatcher)(content);
    }

    /** @param {string} memoryId */
    async function erasedMemoryText(memoryId) {
      const policy = (await facts()).filter(({ fact }) =>
        fact.kind === "text" && fact.origin === "forget" && fact.sourceMemory?.id === memoryId);
      return preparedTextMatcher(policy.map(prepareRowMatchFact));
    }

    /** @param {Links[number]} link */
    async function correction(link) {
      return correctionEvidence(await memory(link.id), link, await facts());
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
        const visibility = await (memoryVisibility ??= readVisibility(query, owner, hashSession));
        if ((memoryHidden.get(link.id) ?? (await visibility.check([entry]))[0].hidden) || (link.revision < entry.memory.revision &&
            policy.some(({ fact }) => fact.kind === "text" && fact.origin === "forget" &&
              fact.sourceMemory?.id === link.id && fact.sourceMemory.createdAtMs === entry.memory.createdAtMs))) {
          return { status: "suppressed" };
        }
      }
      const { historical, text: content, createdAtMs: date } = entry.memory;
      return { status: historical ? "historical" : "visible", revision: entry.memory.revision, content, date,
        ...correctionEvidence(entry, link, action ? await facts() : policy) };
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

    /** @param {CardWrite} card @param {boolean} [requireRaw] @param {boolean} [deliver] @returns {Promise<DocumentCardVisibilityInput>} */
    async function input(card, requireRaw = true, deliver = true) {
      const { id, origin, sourceMessage, title, body, sourceMemories } = card;
      const policy = await selected();
      const text = selectedText ??= textFacts(policy);
      /** @type {SourceEvidence[]} */
      const verdicts = [];
      for (const source of bindings(card)) verdicts.push(await sourceEvidence(source));
      if (deliver && !action) {
        const ids = sourceMemories.map(link => link.id);
        const sources = bindings(card);
        await checkDependencies(ids, sources, policy);
        for (const key of [...ids, ...sources.map(sourceKey)]) {
          const result = dependencies.get(key);
          if (result && result !== "clear") verdicts.push([async () => result]);
        }
      }
      const blocked = verdicts.includes(true) || (sourceMessage !== null && text.length > 0 &&
        (await cardTextWithheld(title) || await cardTextWithheld(body)));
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
        canonicalSessionKey: sourceMessage ? canonicalSession(sourceMessage.client, sourceMessage.sessionId) : null },
        requestedScope: scope, memoryStates, sourceWithheld, textFacts: sharedTextFacts ??= text.map(({ fact }) => fact),
        fingerprintKey: active, ...(legacyFingerprint && { legacyFingerprint }),
        ...(sourceDisposition && { sourceDisposition }), ...(maskKeys && { maskedTextKeys: maskKeys }) };
    }

    /** @type {ReturnType<typeof documentCardVisible.forRequest> | undefined} */
    let verifyRequest;
    /** @type {ReturnType<typeof documentCardVisible.maskedForRequest> | undefined} */
    let verifyMask;
    /** @type {Promise<string | undefined> | undefined} */
    let cardMaskContext;

    /** @param {DocumentCardVisibilityInput} evidence */
    async function cardMaskVerdict(evidence) {
      const compare = () => (verifyMask ??= documentCardVisible.maskedForRequest(evidence))(evidence.card);
      if (!regroupCache) return compare();
      cardMaskContext ??= Promise.all([selected(),
        (keys ??= readKeys(owner)).then(async ({ active, keys }) =>
          [!!active, await maskKeyRingDigest([...(active ? [active] : []), ...keys])]),
      ]).then(([facts, ring]) => maskDigest([scope.namespace, facts, ring])).catch(() => undefined);
      const context = await cardMaskContext;
      if (context === undefined) {
        regroupCache.miss?.();
        return compare();
      }
      const { id, title, body } = evidence.card;
      const outcome = await cachedMaskVerdict(regroupCache, owner,
        maskDigest(["card", context, id, maskDigest([title, body])]), async () => {
          const result = await compare();
          return result === "masked-only" ? "masked" : result ?? "clear";
        });
      return outcome === "masked" ? "masked-only" : outcome === "unavailable" ? outcome : undefined;
    }

    /** @param {DocumentCardVisibilityInput} evidence */
    async function checkOriginal(evidence) {
      // The reader already captures one scope's facts and keys for all cards.
      verifyRequest ??= documentCardVisible.forRequest({ ...evidence, maskedTextKeys: undefined });
      const { card, memoryStates, sourceWithheld } = evidence;
      const original = await verifyRequest({ card, memoryStates, sourceWithheld });
      // The core authored-card verdict does not inspect Raw sentence bindings.
      if (original.visible && card.sourceMessage === null && sourceWithheld !== false) {
        return /** @type {const} */ ({ visible: false, reason: sourceWithheld ? "source_withheld" : "uncertain" });
      }
      return original;
    }

    /** @param {DocumentCardVisibilityInput} evidence @param {SourceDisposition} [source]
     * @returns {Promise<DocumentCardVisibility | undefined>}
     */
    async function masked(evidence, source) {
      const sourceMask = await source?.();
      if (sourceMask) return transientHide("source_withheld", sourceMask);
      if (!evidence.maskedTextKeys) return;
      const textMask = await cardMaskVerdict(evidence);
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
      const { sourceWithheld } = evidence;
      const original = await checkOriginal(evidence);
      const source = typeof evidence.sourceDisposition === "function" ? evidence.sourceDisposition : undefined;
      if (!original.visible) {
        // Only an unresolved original runs its queued checks here; the original reason name is kept (G4).
        const disposition = sourceWithheld === null && original.reason === "uncertain" ? await source?.() : undefined;
        return disposition ? transientHide(original.reason, disposition) : original;
      }
      return await masked(evidence, source) ?? original;
    }

    /** The caller has validated the stored card and checked that every linked revision is current.
     * @param {DocumentCardVisibilityInput} evidence */
    async function checkFileable(evidence) {
      const { card, memoryStates, sourceWithheld } = evidence;
      const id = card.sourceMessage && routerIds.get(sourceKey(card.sourceMessage));
      if (owner && id && sourceWithheld === false && !evidence.sourceDisposition && !evidence.maskedTextKeys && memoryStates && [...memoryStates.values()].every(state =>
        state.status === "visible" && !state.unresolvedCorrection && state.correctedRevisions.length === 0)) {
        return { visible: card.id === id };
      }
      return check(evidence);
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
      const evidence = await input(card, true, delivery);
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
      // A draft can have missing Raw for one binding and a queued verdict for another.
      const source = typeof evidence.sourceDisposition === "function" ? evidence.sourceDisposition :
        sourceDispositionFor(await Promise.all(bindings(card).map(sourceEvidence)));
      return !await masked(evidence, source);
    }

    return { input, visible, stored, checkOriginal, check, checkFileable, withheld, amendmentWithheld, memory,
      correction, erasedMemoryText, simpleProofs, prime };
  }

  return reader;
}
