import {
  allDigests, coreDigest, coreFingerprintLabels, CoreError, factHidesRow, fingerprintLegacyCapture, legacyExactMac,
  normalizeForHash, passageShingles, prepareRowMatchFact, PRIVACY_REDACTION_VERSIONS, redactHostedCurrent, redactV1,
} from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { forgetPassageMatcher } from "../../core/src/privacy/legacy-passages.mjs";
import { standsWithout } from "../../core/src/privacy/shared-words.mjs";
import { appliedTextAtVersion } from "../../core/src/raw-corrections/applied.mjs";
import { decodeRequest, hostedTime, jsonbSource, pgText } from "./capture-input.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { deniedReceiptAddress, forgottenReceiptAtAddress, readEntry, visibilityColumns } from "./memory-rows.mjs";
import { createRowFactCheck, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "./memory-visibility.mjs";
import { deleteRawCorrections, everCorrected, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { conversationSessions } from "./raw-session.mjs";
import { createRawScanFingerprints, verifyForgetGrams } from "./raw-text-fingerprints.mjs";
import { createRawFactVerdict } from "./raw-visibility.mjs";

/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { ForgetFactTexts, PassageFingerprint, RawSourceTuple } from "../../core/src/ports/privacy.d.ts" */
/** @import { PreparedRowMatchFact } from "../../core/src/privacy/fact-match.mjs" */
/** @import { StoredFact, TextFact, TextDigest } from "../../core/src/suppression-fact.mjs" */
/** @import { Connection } from "./driver.mjs" */
/** @import { RawOptions } from "./raw-options.d.mts" */
/** @import { RawScanFingerprints } from "./raw-text-fingerprints.mjs" */
/** @import { RawFactVerdictOptions } from "./raw-visibility.mjs" */
/** @import { Run } from "./uow.mjs" */
/** @typedef {Connection["query"]} Query */
/** @typedef {Awaited<ReturnType<NonNullable<RawOptions["fingerprintKeys"]>>>} FingerprintKeys */
/** @typedef {{client: string, sessionId: string}} Session */
/** @typedef {Session & {messageId?: string}} SourceAddress */
/** @typedef {Session & {messageId: string}} MessageAddress */
/** @typedef {Pick<RawOptions, "fingerprintKeys" | "keepSiblingMemories"> & {forgetTexts?: ForgetFactTexts,
 *   scanFingerprints?: RawScanFingerprints}} FactOptions */
/** @typedef {Pick<RawFactVerdictOptions, "fingerprintKeys" | "throwOnKeyFailure"> &
 *   Pick<RawOptions, "keepSiblingMemories">} ReadKeys */
/** @typedef {{id: string, content: string, occurred_at?: string, normalized_empty?: true,
 *   legacy_fingerprint?: {text_hmac: string, key_id: string, shingles: string[]}, document_ill_formed?: true}} LedgerMessage */
/** @typedef {(message: LedgerMessage) => Promise<boolean>} LedgerMatch */
/** @typedef {(source: MessageAddress & {content: string, occurredAtMs: number | null}, positiveOnly?: boolean) => Promise<boolean>} SourceMatch */
/** @typedef {(source: MessageAddress & {content: string}) => boolean} SiblingSources */
/** @typedef {{memoryId?: string, says: (text: string) => Promise<boolean>}} ForgottenText */
/** @typedef {(sources: readonly MessageAddress[]) => Promise<number>} RecordDenials */
/** @typedef {Map<string, Set<string>>} CapturedCopies The digests of what was captured at each of these addresses. */

const HOSTED_TIME = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
export const RAW_PURGE_PAGE = 2000;
export const RAW_PURGE_PAGE_BYTES = 8 * 1024 * 1024;
export const LEDGER_SCRUB_PAGE = 2000;
export const LEDGER_SCRUB_PAGE_BYTES = 16 * 1024 * 1024;
const TEXT_MATCH_CACHE_ENTRIES = 4_096;
const TEXT_MATCH_CACHE_UTF16 = 1_048_576;
export const RAW_SOURCE_COLUMNS = `r.client, r.session_id AS "sessionId", r.message_id AS "messageId", r.role,
  (EXTRACT(EPOCH FROM r.occurred_at) * 1000)::double precision AS "occurredAtMs"`;
const RAW_TEXTS = `SELECT r.user_id, r.id, r.content, ${RAW_SOURCE_COLUMNS} FROM raw_messages r
        WHERE r.user_id = $1 AND r.id = ANY($2::text[])`;

/** @template {{payload_bytes: number}} T @param {T[]} rows @param {number} budget */
export function* chunksByBytes(rows, budget) {
  let start = 0;
  let bytes = 0;
  for (const [index, row] of rows.entries()) {
    // A row over the budget still needs to be examined, so fetch it alone.
    if (index > start && bytes + row.payload_bytes > budget) {
      yield rows.slice(start, index);
      start = index;
      bytes = 0;
    }
    bytes += row.payload_bytes;
  }
  if (start < rows.length) yield rows.slice(start);
}

/** @param {unknown} value */
function validHostedTime(value) {
  if (typeof value !== "string" || value.length > 64) return false;
  const match = HOSTED_TIME.exec(value);
  if (!match || value !== match[0]) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const ms = Date.parse(value);
  return day <= days[month - 1] && Number.isFinite(ms) && hostedTime(ms) !== null;
}

/** @param {string} content @param {FingerprintKeys} keys @param {boolean} [ignoreKeyFailure]
 * @param {RawScanFingerprints} [scanFingerprints] @param {ReadonlySet<string>} [grams] */
async function fingerprintPassages(content, keys, ignoreKeyFailure = false, scanFingerprints, grams) {
  /** @type {PassageFingerprint[]} */
  const passages = [];
  const shared = scanFingerprints?.(content);
  /** @type {TextDigest[]} */
  const aliases = await (shared ? shared.aliases() : allDigests(content));
  const { v1: redactionVersion } = PRIVACY_REDACTION_VERSIONS;
  for (const variant of new Set([content, redactV1(content), redactHostedCurrent(content)].map(normalizeForHash))) {
    const digests = [...aliases, /** @type {const} */ ({
      alg: "sha256", pipeline: "hosted-v1", value: await (shared ? shared.hostedSha(variant) : sha256Hex(variant)),
      keyId: null, redactionVersion,
    })];
    passages.push({ digests, shingles: null, keyId: null });
    for (const { key, pipeline } of keys) {
      const labels = pipeline === "core" ? coreFingerprintLabels : HOSTED_FINGERPRINT_LABELS;
      const [exact, shingles] = shared ? await Promise.all([
        shared.legacyExact(variant, key, labels), shared.shingles(normalizeForHash(variant), key, labels, grams),
      ]) : ignoreKeyFailure
        ? await Promise.all([
          legacyExactMac(variant, key, labels).catch(() => null),
          passageShingles(variant, key, labels).catch(() => null),
        ])
        : await fingerprintLegacyCapture(variant, key, labels)
          .then(({ text_hmac, shingles }) => /** @type {const} */ ([text_hmac, shingles]));
      const coreExact = pipeline === "core" ? (shared ? shared.core(key) : coreDigest(content, key)) : null;
      const keyed = await (ignoreKeyFailure ? coreExact?.catch(() => null) : coreExact);
      passages.push({
        digests: [...digests, ...(exact === null ? [] : [
          /** @type {const} */ ({ alg: "hmac", pipeline, value: exact, keyId: key.id, redactionVersion }),
        ]), ...(keyed ? [keyed] : [])],
        shingles, keyId: key.id,
      });
    }
  }
  return passages;
}

/** @param {NonNullable<LedgerMessage["legacy_fingerprint"]>} legacy @returns {PassageFingerprint} */
function legacyPassage(legacy) {
  return {
    digests: [{ alg: "hmac", pipeline: "hosted-v1", value: legacy.text_hmac, keyId: legacy.key_id,
      redactionVersion: PRIVACY_REDACTION_VERSIONS.v1 }],
    shingles: legacy.shingles, keyId: legacy.key_id,
  };
}

/** @param {Scope} scope @param {string} content @param {PassageFingerprint} passage */
function rawTextRow(scope, content, passage) {
  return { type: /** @type {const} */ ("raw"), scope, sessionKeyHash: "", messageKey: "",
    startUtf16: 0, endUtf16: content.length, ...passage };
}

/** @param {string} content @param {LedgerMessage["legacy_fingerprint"]} legacy @param {FingerprintKeys} keys
 * @param {readonly StoredFact<TextFact>[]} facts @param {Scope} scope @param {boolean} [ignoreKeyFailure] */
export async function rawTextDefinitelyWithheld(content, legacy, keys, facts, scope, ignoreKeyFailure = false) {
  if (content === "") return false;
  const passages = await fingerprintPassages(content, keys, ignoreKeyFailure);
  if (legacy) passages.push(legacyPassage(legacy));
  return facts.some(fact => passages.some(passage => factHidesRow(fact, rawTextRow(scope, content, passage)) === true));
}

/** @param {Scope} scope @param {FingerprintKeys} keys @param {readonly PreparedRowMatchFact[]} facts
 * @param {RawScanFingerprints} [scanFingerprints] @param {ReadonlySet<string>} [grams] */
export function prepareRawTextMatcher(scope, keys, facts, scanFingerprints, grams) {
  /** @type {Map<string, boolean>} */
  const contentMatches = new Map();
  let cachedLength = 0;
  /** @param {string} content @param {PassageFingerprint} passage */
  function matchesPassage(content, passage) {
    const match = prepareTrustedRowMatcher(rawTextRow(scope, content, passage));
    return facts.some(fact => match(fact) === true);
  }
  return async (/** @type {string} */ content, /** @type {LedgerMessage["legacy_fingerprint"]} */ legacy) => {
    if (content === "" || !facts.length) return false;
    let matched = contentMatches.get(content);
    if (matched === undefined) {
      const passages = await fingerprintPassages(content, keys, false, scanFingerprints, grams);
      matched = passages.some(passage => matchesPassage(content, passage));
      if (contentMatches.size < TEXT_MATCH_CACHE_ENTRIES && cachedLength + content.length <= TEXT_MATCH_CACHE_UTF16) {
        contentMatches.set(content, matched);
        cachedLength += content.length;
      }
    }
    // A ledger message can carry different stored evidence from another copy of its content.
    return matched || (!!legacy && matchesPassage(content, legacyPassage(legacy)));
  };
}

/** @param {Query} query @param {Scope} scope @param {readonly SourceAddress[]} addresses
 * @returns {Promise<{client: string | null, sessionId: string, messageId?: string}[]>} */
export async function resolvePurgeAddresses(query, scope, addresses) {
  /** @type {Map<string, {client: string | null, sessionId: string}[]>} */
  const sessions = new Map();
  const targets = [];
  for (const { client, sessionId, messageId } of addresses) {
    const key = JSON.stringify([client, sessionId]);
    let resolved = sessions.get(key);
    if (!resolved) {
      try {
        // The reverse lookup can omit clients with mixed save provenance.
        resolved = client === "mcp" && sessionId.startsWith("mcp-save:")
          ? [{ client: null, sessionId }]
          : await conversationSessions(query, scope, { client, sessionId });
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== "raw_lineage_unavailable" ||
            !sessionId.startsWith("mcp-save:")) throw error;
        // Ambiguous MCP save provenance requires erasing bindings across clients.
        resolved = [{ client: null, sessionId }];
      }
      sessions.set(key, resolved);
    }
    for (const address of resolved) targets.push({ ...address, messageId });
  }
  return targets;
}

/** @param {Query} query @param {Scope} scope @param {readonly SourceAddress[]} addresses */
export async function dropSourceQuantities(query, scope, addresses) {
  if (!addresses.length) return false;
  const targets = (await resolvePurgeAddresses(query, scope, addresses)).map(({ client, sessionId, messageId }) =>
    ({ client, session_id: sessionId, message_id: messageId }));
  const { rows: [result] } = await query(`WITH removed AS (
    DELETE FROM core_quantity_ledger l
    USING jsonb_to_recordset($2::jsonb) AS target(client text, session_id text, message_id text)
    WHERE l.user_id = $1 AND l.core_namespace IS NULL
      AND l.source_session_id = target.session_id
      AND (target.client IS NULL OR l.source_client = target.client)
      AND (target.message_id IS NULL OR l.source_message_id = target.message_id)
    RETURNING 1
  ) SELECT EXISTS (SELECT 1 FROM removed) AS changed`, [scope.owner, JSON.stringify(targets)]);
  return result.changed;
}

/** @param {Query} query @param {Scope} scope @param {readonly MessageAddress[]} sources
 * @param {MessageAddress[]} [fresh] Receives the ones that were not denied before. */
export async function denyForgottenSources(query, scope, sources, fresh) {
  if (!sources.length) return 0;
  const { rows } = await query(`INSERT INTO public.core_forgotten_sources
      (user_id, core_namespace, client, session_id, message_id)
    SELECT $1, $3, p.client, p."sessionId", p."messageId"
    FROM jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
    ON CONFLICT DO NOTHING RETURNING client, session_id AS "sessionId", message_id AS "messageId"`,
  [scope.owner, JSON.stringify(sources), namespaceKey(scope.namespace, true)]);
  fresh?.push(.../** @type {MessageAddress[]} */ (rows));
  return rows.length;
}

/** @param {Query} query @param {{scope: Scope} & Session} source @param {string[]} ids */
export async function readArchivedSources(query, { scope, client, sessionId }, ids) {
  // The hosted Raw table only archives personal turns.
  if (scope.namespace !== null) return new Map();
  const { rows } = await query(`SELECT r.content, ${RAW_SOURCE_COLUMNS} FROM raw_messages r
    WHERE r.user_id = $1 AND r.client = $2 AND r.session_id = $3 AND r.message_id = ANY($4::text[])`,
  [scope.owner, client, sessionId, ids]);
  return new Map(rows.map(row => [row.messageId, row]));
}

/** @param {RawOptions["fingerprintKeys"]} fingerprintKeys @returns {ReadKeys} */
export function archiveDenialKeys(fingerprintKeys) {
  return {
    throwOnKeyFailure: true,
    fingerprintKeys: async owner => (await fingerprintKeys?.(owner) ?? []).map(({ key }) => key),
  };
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawFactVerdictOptions} keys */
export function forgottenSourceFilter(scope, facts, keys) {
  const forget = facts.filter(({ fact }) =>
    fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === scope.namespace);
  if (!forget.length) return undefined;
  const verdict = createRawFactVerdict(scope, forget, keys);
  /** @param {Parameters<SourceMatch>[0]} source @param {boolean} [positiveOnly] */
  const denies = async (source, positiveOnly = false) => {
    const result = await verdict(source, positiveOnly);
    return positiveOnly ? result === "withheld" : result !== "visible";
  };
  return denies;
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawOptions["fingerprintKeys"]} fingerprintKeys */
export function refusedImportSourceFilter(scope, facts, fingerprintKeys) {
  const forget = facts.flatMap(stored => {
    const { fact } = stored;
    return fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === scope.namespace
      ? [{ ...stored, fact }] : [];
  });
  /** @type {FingerprintKeys} */
  let keys = [];
  if (!forget.length) return undefined;
  const verdict = createRawFactVerdict(scope, forget, {
    throwOnKeyFailure: true,
    async fingerprintKeys(owner) {
      keys = await fingerprintKeys?.(owner) ?? [];
      return keys.map(({ key }) => key);
    },
  });
  /** @param {Parameters<SourceMatch>[0]} source @param {boolean} [positiveOnly] */
  const denies = async (source, positiveOnly = false) => {
    const result = await verdict(source, positiveOnly);
    return positiveOnly ? result === "withheld" : result !== "visible";
  };
  /** @type {ReturnType<typeof forgetPassageMatcher> | null} */
  let passage = null;
  return {
    denies,
    /** @param {Parameters<SourceMatch>[0]} source */
    async matchesPrepared(source) { return await verdict(source, true, true) === "withheld"; },
    /** @param {string} content */
    async matchesOriginal(content) {
      if (passage === null) {
        passage = forgetPassageMatcher(scope, forget.map(({ fact }) => fact), { failClosed: false });
      }
      return passage?.(content) ||
        await rawTextDefinitelyWithheld(content, undefined, keys, forget, scope, true).catch(() => false);
    },
  };
}

/** Compare a memory's text with forgotten texts exactly as a Raw message is compared. An uncertain result counts as a match.
 * @param {readonly StoredFact[]} facts @param {SourceMatch} [denies] The filter made from these facts.
 * @returns {ForgottenText | undefined} */
export function forgottenText(facts, denies) {
  if (!denies) return undefined;
  const fact = facts.length === 1 ? facts[0].fact : undefined;
  return { memoryId: fact?.kind === "text" ? fact.sourceMemory?.id : undefined,
    says: text => denies({ client: "", sessionId: "", messageId: "", content: text, occurredAtMs: null }) };
}

/** Whether a text says something that this owner forgot, for a host that decides what to show again. See forgottenText.
 * @param {Query} query @param {string} owner @param {NonNullable<RawFactVerdictOptions["fingerprintKeys"]>} fingerprintKeys */
export async function createForgottenTextCheck(query, owner, fingerprintKeys) {
  const facts = await readVisibilityFacts(query, owner, { textOnly: true, vectors: false });
  const forgotten = forgottenText(facts, forgottenSourceFilter({ owner, namespace: null }, facts, { throwOnKeyFailure: true, fingerprintKeys }));
  return async (/** @type {string} */ text) => forgotten ? await forgotten.says(text).catch(() => true) : false;
}

/** Different sentences with at least four letters, so list numbers and short interjections do not count.
 * Dictated Chinese often has only a space between two sentences. NFKC turns a full-width one into the plain one.
 * @param {string} text */
function countSentences(text) {
  return new Set(text.normalize("NFKC").split(/[.!?。](?![A-Za-z0-9])|[\r\n]|(?<=\p{sc=Han}) +(?=\p{sc=Han})/u).map(normalizeForHash)
    .filter(sentence => (sentence.match(/\p{L}/gu)?.length ?? 0) >= 4)).size;
}

/** The messages a forget must not deny, because other memories can cite them for the rest of what they say.
 * The forgotten memory cites such a message itself, from any conversation, and the message has more sentences
 * than the forgotten text. The message is deleted all the same, and that citation keeps it from being stored again.
 * @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts
 * @returns {Promise<SiblingSources | undefined>} */
async function siblingSources(query, scope, facts) {
  const fact = facts.length === 1 ? facts[0].fact : undefined;
  if (scope.namespace !== null || fact?.kind !== "text" || !fact.sourceMemory) return undefined;
  const { rows } = await query(`SELECT m.text, r.client, r.session_id, r.message_id
    FROM memories m JOIN core_memory_receipts r ON r.user_id = m.user_id AND r.memory_id = m.id
    WHERE m.user_id = $1 AND m.id = $2 AND r.forgotten_at IS NULL`, [scope.owner, fact.sourceMemory.id]);
  if (!rows.length) return undefined;
  const forgotten = countSentences(rows[0].text);
  return ({ client, sessionId, messageId, content }) => rows.some(row =>
    row.session_id === sessionId && row.message_id === messageId && (row.client === client ||
      (sessionId.startsWith("mcp-save:") && (row.client === "mcp") !== (client === "mcp")))) &&
    countSentences(content) > forgotten;
}

// What the memories that cite a freshly denied message cite, except the forgotten memory itself. A message is usable
// when its text is still there and nothing withholds a part of it.
const CITED_SOURCES = `WITH fresh AS MATERIALIZED (
    SELECT client, "sessionId" AS session_id, "messageId" AS message_id
    FROM jsonb_to_recordset($2::jsonb) AS f(client text, "sessionId" text, "messageId" text)
  ), citing AS MATERIALIZED (
    SELECT DISTINCT r.memory_id FROM fresh f JOIN core_memory_receipts r
      ON (r.client, r.session_id, r.message_id) = (f.client, f.session_id, f.message_id)
    WHERE r.user_id = $1 AND r.forgotten_at IS NULL AND r.memory_id <> $3
  )
  SELECT m.id, receipt.client, receipt.session_id, receipt.message_id, r.id AS raw_id, r.role, octet_length(r.content) AS payload_bytes,
    (receipt.client, receipt.session_id, receipt.message_id) IN (SELECT client, session_id, message_id FROM fresh) AS fresh,
    EXISTS (${deniedReceiptAddress("m")}) AS denied,
    r.id IS NOT NULL AND NOT EXISTS (${forgottenReceiptAtAddress("receipt")})
      AND NOT EXISTS (SELECT 1 FROM capture_raw_fences f
        WHERE (f.user_id, f.client, f.session_id) = (receipt.user_id, receipt.client, receipt.session_id))
      AND NOT EXISTS (SELECT 1 FROM core_suppression_facts s
        WHERE s.user_id = receipt.user_id AND s.kind = 'rawSpan' AND s.body ->> 'messageKey' = receipt.message_id) AS usable
  FROM citing JOIN memories m ON m.user_id = $1 AND m.id = citing.memory_id AND m.core_namespace IS NULL
  JOIN core_memory_receipts receipt ON receipt.user_id = m.user_id AND receipt.memory_id = m.id AND receipt.forgotten_at IS NULL
  LEFT JOIN raw_messages r ON (r.user_id, r.client, r.session_id, r.message_id) =
    (receipt.user_id, receipt.client, receipt.session_id, receipt.message_id)
  ORDER BY m.id`;

/** A freshly denied message hides every memory that cites it. Keep those that can do without it, by marking their receipt
 * for that message as forgotten: it can never become their source again. This needs the texts, so it runs before a
 * forget deletes them, and whatever cannot be compared stays hidden. A memory also stays hidden when the denied message
 * is all it cites from that conversation, because withholding the whole conversation later would no longer reach it.
 * @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts @param {readonly MessageAddress[]} fresh
 * @param {SourceMatch} denies @param {CapturedCopies} copies */
async function keepUnrelatedMemories(query, scope, facts, fresh, denies, copies) {
  const { owner } = scope;
  const stored = facts.length === 1 ? facts[0] : undefined;
  if (scope.namespace !== null || stored?.fact.kind !== "text" || !stored.fact.sourceMemory) return;
  const forgottenId = stored.fact.sourceMemory.id;
  const { rows } = await query(CITED_SOURCES, [owner, JSON.stringify(fresh), forgottenId]);
  /** @type {Map<string, any[]>} */
  const cited = new Map();
  for (const row of rows) {
    const sources = cited.get(row.id);
    if (sources) sources.push(row);
    else cited.set(row.id, [row]);
  }
  const wanted = new Set();
  let budget = RAW_PURGE_PAGE_BYTES;
  for (const [id, sources] of cited) {
    const others = sources.filter(source => !source.fresh);
    const reachable = sources.every(source => !source.fresh ||
      others.some(other => other.client === source.client && other.session_id === source.session_id));
    const bytes = sources.reduce((sum, { payload_bytes }) => sum + (payload_bytes ?? 0), 0);
    if (reachable && !others.some(({ denied }) => denied) && bytes <= budget) {
      budget -= bytes;
      for (const { raw_id } of sources) if (raw_id !== null) wanted.add(raw_id);
    } else {
      cited.delete(id);
    }
  }
  if (!cited.size) return;
  const { rows: messages } = await query(`${RAW_TEXTS} AND NOT ${everCorrected("r")}`, [owner, [...wanted]]);
  /** @type {Map<string, string>} */
  const texts = new Map();
  for (const row of messages) {
    // A memory can come from another text of its message: before a correction, or captured later with the same ID.
    const captured = new Set(copies.get(addressKey(row))).add(await sha256Hex(row.content));
    if (captured.size === 1) texts.set(row.id, row.content);
  }
  const { rows: memories } = await query(`SELECT ${visibilityColumns(false)} FROM memories
    WHERE user_id = $1 AND id = ANY($2::text[])`, [owner, [forgottenId, ...cited.keys()]]);
  const entries = new Map(memories.map(row => [row.id, readEntry(row, owner)]));
  const forgotten = entries.get(forgottenId);
  if (!forgotten) return;
  const { says } = /** @type {ForgottenText} */ (forgottenText(facts, denies));
  const prepared = prepareRowMatchFact(stored);
  const kept = [];
  for (const [id, sources] of cited) {
    const entry = entries.get(id);
    const denied = sources.filter(({ fresh }) => fresh);
    const withheld = denied.flatMap(({ raw_id }) => texts.get(raw_id) ?? []);
    const others = sources.flatMap(({ fresh, usable, role, raw_id }) => {
      const content = !fresh && usable ? texts.get(raw_id) : undefined;
      return content === undefined ? [] : [{ role, content }];
    });
    if (!entry || withheld.length < denied.length || !standsWithout(entry.memory.text, [...withheld, forgotten.memory.text], others)) continue;
    const alike = createRowFactCheck(await rowFactCandidate(entry, [stored]), [], rowVisibilityPolicy(), entry.memory);
    if (!alike(stored, prepared) && !await says(entry.memory.text)) kept.push(id);
  }
  if (kept.length) {
    await query(`UPDATE core_memory_receipts r SET forgotten_at = now()
      FROM jsonb_to_recordset($3::jsonb) AS f(client text, "sessionId" text, "messageId" text)
      WHERE r.user_id = $1 AND r.memory_id = ANY($2::text[]) AND r.forgotten_at IS NULL
        AND (r.client, r.session_id, r.message_id) = (f.client, f."sessionId", f."messageId")`, [owner, kept, JSON.stringify(fresh)]);
  }
}

/** @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts @param {ReadKeys} keys
 * @param {RecordDenials} [record] @param {ForgetFactTexts} [forgetTexts] @param {RawScanFingerprints} [scanFingerprints] */
export async function denyWithheldRawText(query, scope, facts, keys, record, forgetTexts, scanFingerprints) {
  const denies = forgottenSourceFilter(scope, facts, {
    ...keys, scanFingerprints, verifyGrams: forgetTexts && (signers => verifyForgetGrams(facts, signers, forgetTexts)),
  });
  if (!denies) return 0;
  const keeps = keys.keepSiblingMemories ? await siblingSources(query, scope, facts) : undefined;
  /** @type {MessageAddress[]} */
  const fresh = [];
  const raw = await scanRawText(query, scope, { denies, keeps,
    record: record ?? (sources => denyForgottenSources(query, scope, sources, fresh)) });
  /** @type {CapturedCopies} */
  const copies = new Map(fresh.map(address => [addressKey(address), new Set()]));
  const ledger = await scrubLedger(query, scope, [], { denies, keeps, record, copies });
  if (keys.keepSiblingMemories && fresh.length) await keepUnrelatedMemories(query, scope, facts, fresh, denies, copies);
  return raw.denied + ledger.denied;
}

/** @param {Query} query @param {Scope} scope @param {readonly StoredFact<TextFact>[]} facts
 * @param {FactOptions} options @param {RawSourceTuple[]} [deletedSources]
 * @param {MessageAddress[]} [ledgerSources] */
export async function purgeRawText(query, scope, facts, options, deletedSources, ledgerSources) {
  if (!facts.length) return { rawDeleted: 0, ledgerBlanked: 0, ledgerChanged: false, denied: false, forgotten: undefined };
  const keys = await options.fingerprintKeys?.(scope.owner) ?? [];
  const signers = () => keys.map(({ key }) => key);
  const grams = options.forgetTexts && await verifyForgetGrams(facts, signers(), options.forgetTexts);
  const scanFingerprints = options.scanFingerprints ?? (grams && createRawScanFingerprints(grams));
  const forget = facts.filter(({ fact }) => fact.origin === "forget");
  const matchText = prepareRawTextMatcher(scope, keys, facts.map(prepareRowMatchFact), scanFingerprints, grams);
  const matchForget = !forget.length ? undefined : forget.length === facts.length ? matchText :
    prepareRawTextMatcher(scope, keys, forget.map(prepareRowMatchFact), scanFingerprints, grams);
  /** @param {LedgerMessage} message */
  const matches = ({ content, legacy_fingerprint }) => matchText(content, legacy_fingerprint);
  /** @type {LedgerMatch | undefined} */
  const matchesForget = matchForget && (({ content, legacy_fingerprint }) => matchForget(content, legacy_fingerprint));
  const denies = forgottenSourceFilter(scope, facts, { fingerprintKeys: signers, scanFingerprints,
    verifyGrams: grams && (() => Promise.resolve(grams)) });
  const keeps = options.keepSiblingMemories ? await siblingSources(query, scope, facts) : undefined;
  // Preserve an archived visible verdict if physical erasure removes the row before the ledger scan.
  /** @type {Set<string>} */
  const visibleBeforePurge = new Set();
  /** @type {Map<string, string>} */
  const deletedOriginals = new Map();
  const { rawDeleted, denied } = await scanRawText(query, scope,
    { matches, matchesForget, denies, keeps, deletedSources, visibleBeforePurge, deletedOriginals });
  const { denied: ledgerDenied, ...scrubbed } = await scrubLedger(query, scope, [],
    { matches, matchesForget, ledgerSources, denies, keeps, visibleBeforePurge, deletedOriginals });
  return { rawDeleted, ...scrubbed, denied: denied + ledgerDenied > 0, forgotten: forgottenText(facts, denies) };
}

/** @param {MessageAddress} address */
function addressKey({ client, sessionId, messageId }) {
  return JSON.stringify([client, sessionId, messageId]);
}

/** @param {Parameters<SourceMatch>[0]} source @param {LedgerMessage} message
 * @param {{matchesForget?: LedgerMatch, denies?: SourceMatch, keeps?: SiblingSources}} options */
async function deniesSource(source, message, { matchesForget, denies, keeps }) {
  const matched = await matchesForget?.(message) ?? false;
  if (!keeps?.(source)) return matched || await denies?.(source) || false;
  // A proven match is the forgotten sentence, and the message says more. An uncertain one still denies it.
  return !matched && !!denies && await denies(source) && !await denies(source, true);
}

/** @param {Query} query @param {Scope} scope
 * @param {{matches?: LedgerMatch, matchesForget?: LedgerMatch, denies?: SourceMatch, keeps?: SiblingSources, record?: RecordDenials,
 *   deletedSources?: RawSourceTuple[], visibleBeforePurge?: Set<string>, deletedOriginals?: Map<string, string>}} options */
async function scanRawText(query, scope, {
  matches, matchesForget, denies, keeps, record = sources => denyForgottenSources(query, scope, sources),
  deletedSources, visibleBeforePurge, deletedOriginals,
}) {
  let rawDeleted = 0;
  let denied = 0;
  /** @type {string | null} */
  let after = null;
  if (scope.namespace !== null) return { rawDeleted, denied };
  for (;;) {
    const { rows } = await query(`SELECT id, octet_length(content) AS payload_bytes FROM raw_messages
      WHERE user_id = $1 AND ($2::text IS NULL OR id > $2)
      ORDER BY id LIMIT ${RAW_PURGE_PAGE}`, [scope.owner, after]);
    if (!rows.length) break;
    const ids = [];
    const corrected = new Map();
    const withheld = [];
    for (const chunk of chunksByBytes(rows, RAW_PURGE_PAGE_BYTES)) {
      const { rows: payloads } = await query(`${selectPostgresCorrectionHistory(RAW_TEXTS)} ORDER BY r.id`,
        [scope.owner, chunk.map(row => row.id)]);
      for (const row of payloads) {
        let purge = false;
        let deny = false;
        for (const version of rawTextVersions(row)) {
          if (matches && !await matches(version)) continue;
          purge = !!matches;
          if (await deniesSource(version, version, { matchesForget, denies, keeps })) {
            deny = true;
            break;
          }
          if (!denies && !matchesForget) break;
        }
        if (purge) {
          ids.push(row.id);
          if (row.steps.length || row.applied) corrected.set(row.id, await sha256Hex(row.content));
        }
        if (deny) {
          const { client, sessionId, messageId } = row;
          withheld.push({ client, sessionId, messageId });
        } else if (purge && denies) {
          visibleBeforePurge?.add(addressKey(row));
        }
      }
    }
    if (withheld.length) denied += await record(withheld);
    if (ids.length) {
      const { rows: deleted } = await query(`DELETE FROM raw_messages r
        WHERE user_id = $1 AND id = ANY($2::text[])
        RETURNING r.id, ${deletedSources ? RAW_SOURCE_COLUMNS : 'client, session_id AS "sessionId", message_id AS "messageId"'}`,
      [scope.owner, ids]);
      await deleteRawCorrections(query, scope.owner, deleted.map(row => row.id));
      for (const row of deleted) {
        const digest = corrected.get(row.id);
        if (digest) deletedOriginals?.set(addressKey(row), digest);
      }
      rawDeleted += deleted.length;
      if (deletedSources) for (const { id, ...source } of deleted) deletedSources.push(source);
      await dropSourceQuantities(query, scope, deleted);
    }
    after = rows.at(-1).id;
  }
  return { rawDeleted, denied };
}

/** @param {LedgerMessage & Parameters<SourceMatch>[0] & {applied: {text: string} | null,
 * steps: import("../../core/src/ports/raw-corrections.d.ts").VersionedRawCorrectionStep[]}} row */
function* rawTextVersions(row) {
  yield row;
  if (row.applied) yield { ...row, content: row.applied.text };
  for (let k = 1; k <= row.steps.length; k++) {
    yield { ...row, content: appliedTextAtVersion(row.content, row.steps, k) };
  }
}

/** @param {Query} query @param {Scope} scope @param {readonly MessageAddress[]} sources */
async function withoutArchivedSources(query, scope, sources) {
  if (!sources.length || scope.namespace !== null) return sources;
  const { rows } = await query(`SELECT p.client, p."sessionId", p."messageId"
    FROM jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
    WHERE NOT EXISTS (SELECT 1 FROM raw_messages r WHERE r.user_id = $1
      AND (r.client, r.session_id, r.message_id) = (p.client, p."sessionId", p."messageId"))`,
  [scope.owner, JSON.stringify(sources)]);
  return /** @type {MessageAddress[]} */ (rows);
}

/** @param {Query} query @param {Run} run @param {Scope} scope @param {string} memoryId
 * @param {RawOptions["purgeCards"]} [purgeCards] */
export async function eraseReceiptRaw(query, run, scope, memoryId, purgeCards) {
  const { rows: receipts } = await query(`SELECT client, session_id, message_id FROM core_memory_receipts
    WHERE user_id = $1 AND memory_id = $2 AND forgotten_at IS NULL`, [scope.owner, memoryId]);
  if (!receipts.length) {
    if (purgeCards) await purgeCards(query, run, scope, [], memoryId);
    return;
  }
  const { rows } = await query(`DELETE FROM raw_messages r
    USING jsonb_to_recordset($2::jsonb) AS p(client text, session_id text, message_id text)
    WHERE r.user_id = $1 AND (r.client, r.session_id, r.message_id) = (p.client, p.session_id, p.message_id)
    RETURNING r.id, r.client, r.session_id AS "sessionId", r.message_id AS "messageId"`, [scope.owner, JSON.stringify(receipts)]);
  await deleteRawCorrections(query, scope.owner, rows.map(row => row.id));
  /** @type {MessageAddress[]} */
  const deleted = rows;
  await dropSourceQuantities(query, scope, deleted);
  const sessions = new Map();
  /** @type {Map<string, Set<string>>} */
  const messageIds = new Map();
  for (const { client, session_id: sessionId, message_id: messageId } of receipts) {
    const key = JSON.stringify([client, sessionId]);
    let ids = messageIds.get(key);
    if (!ids) {
      sessions.set(key, { client, sessionId });
      messageIds.set(key, ids = new Set());
    }
    ids.add(messageId);
  }
  await scrubLedger(query, scope, [...sessions.values()], { messageIds });
  if (purgeCards) {
    await purgeCards(query, run, scope, receipts.map(({ client, session_id, message_id }) =>
      ({ client, sessionId: session_id, messageId: message_id })), memoryId);
  }
}

/** @param {Query} query @param {Scope} scope @param {readonly Session[]} sessions
 * @param {{matches?: LedgerMatch, matchesForget?: LedgerMatch, messageIds?: Map<string, Set<string>>,
 *   ledgerSources?: MessageAddress[], denies?: SourceMatch, keeps?: SiblingSources, record?: RecordDenials, visibleBeforePurge?: Set<string>,
 *   deletedOriginals?: Map<string, string>, copies?: CapturedCopies}} [options] */
export async function scrubLedger(query, scope, sessions, {
  matches, matchesForget, messageIds, ledgerSources, denies, keeps, record = sources => denyForgottenSources(query, scope, sources),
  visibleBeforePurge, deletedOriginals, copies,
} = {}) {
  const targets = JSON.stringify(sessions.map(({ client, sessionId }) => ({ client, session_id: sessionId })));
  const namespace = namespaceKey(scope.namespace, true);
  // Write scans hold the owner lock. Only scrubs need to lock ledger rows for updates.
  const denialOnly = denies !== undefined && matches === undefined;
  let ledgerBlanked = 0;
  let ledgerChanged = false;
  let denied = 0;
  /** @type {string | null} */
  let afterClient = null;
  /** @type {string | null} */
  let afterEvent = null;
  for (;;) {
    const { rows } = await query(`SELECT client, session_id, event_id,
        octet_length(raw_request::text) + coalesce(octet_length(core_outbox_metadata::text), 0) AS payload_bytes
      FROM capture_events e
      WHERE e.user_id = $1 AND ${namespace === null ? "e.core_namespace IS NULL" : "e.core_namespace = $6"}
        AND ($2::text IS NULL OR (e.client, e.event_id) > ($2, $3))
        AND ($5::boolean OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS target(client text, session_id text)
          WHERE (target.client, target.session_id) = (e.client, e.session_id)
        ))
      ORDER BY e.client, e.event_id LIMIT ${LEDGER_SCRUB_PAGE}${denialOnly ? "" : " FOR UPDATE"}`,
    [scope.owner, afterClient, afterEvent, targets, !!(matches || denies), ...(namespace === null ? [] : [namespace])]);
    if (!rows.length) return { ledgerBlanked, ledgerChanged, denied };
    for (const chunk of chunksByBytes(rows, LEDGER_SCRUB_PAGE_BYTES)) {
      /** @type {MessageAddress[]} */
      const withheld = [];
      const { rows: payloads } = await query(`SELECT e.client, e.session_id, e.event_id, e.raw_request, e.core_outbox_metadata
        FROM capture_events e
        JOIN unnest($2::text[], $3::text[]) AS wanted(client, event_id)
          ON (e.client, e.event_id) = (wanted.client, wanted.event_id)
        WHERE e.user_id = $1 AND ${namespace === null ? "e.core_namespace IS NULL" : "e.core_namespace = $4"}
        ORDER BY e.client, e.event_id`,
      [scope.owner, chunk.map(row => row.client), chunk.map(row => row.event_id), ...(namespace === null ? [] : [namespace])]);
      for (const { client, session_id, event_id, raw_request, core_outbox_metadata } of payloads) {
        const legacy = typeof raw_request === "string";
        const request = /** @type {{messages: LedgerMessage[]}} */ (decodeRequest(raw_request));
        const metadata = matches || messageIds || denies ? decodeRequest(core_outbox_metadata) : null;
        const ids = messageIds?.get(JSON.stringify([client, session_id]));
        const removed = [];
        /** @type {MessageAddress[]} */
        const beforeBlank = [];
        let changed = false;
        for (const [index, message] of request.messages.entries()) {
          const messageId = metadata?.[index]?.id ?? message.id;
          const source = { client, sessionId: session_id, messageId };
          const digest = deletedOriginals?.get(addressKey(source));
          if (message.content !== "") copies?.get(addressKey(source))?.add(await sha256Hex(message.content));
          const selected = messageIds ? ids?.has(messageId) : !matches || await matches(message) ||
            (digest !== undefined && digest === await sha256Hex(message.content));
          if (selected && denies && message.content !== "" && pgText(messageId) && messageId &&
              !visibleBeforePurge?.has(addressKey(source)) && await deniesSource({
                ...source, content: message.content, occurredAtMs: metadata?.[index]?.occurredAtMs ?? null,
              }, message, { matchesForget, denies, keeps })) (denialOnly ? withheld : beforeBlank).push(source);
          if (denialOnly) continue;
          if (selected) {
            if (message.content !== "") {
              // Outbox IDs can escape characters that a ledger source's text column cannot store.
              if (matches && pgText(messageId)) removed.push(source);
              message.content = "";
              ledgerBlanked++;
              changed = true;
            }
            for (const field of /** @type {const} */ (["normalized_empty", "legacy_fingerprint", "document_ill_formed"])) {
              if (Object.hasOwn(message, field)) {
                delete message[field];
                changed = true;
              }
            }
          }
          if ((!messageIds || selected) && Object.hasOwn(message, "occurred_at") && !validHostedTime(message.occurred_at)) {
            delete message.occurred_at;
            changed = true;
          }
        }
        if (changed) {
          const outboxOnly = await withoutArchivedSources(query, scope, beforeBlank);
          if (outboxOnly.length) denied += await record(outboxOnly);
          const patch = legacy ? JSON.stringify(JSON.stringify(request)) : jsonbSource(request);
          await query(`UPDATE capture_events SET raw_request = $4::jsonb
            WHERE user_id = $1 AND core_namespace IS NULL AND client = $2 AND event_id = $3`,
          [scope.owner, client, event_id, patch]);
          ledgerChanged = true;
        }
        await dropSourceQuantities(query, scope, removed);
        if (ledgerSources && removed.length) {
          // A matching capture copy is erasure evidence only if no Raw row survived at that address.
          ledgerSources.push(...await withoutArchivedSources(query, scope, removed));
        }
      }
      const outboxOnly = await withoutArchivedSources(query, scope, withheld);
      if (outboxOnly.length) denied += await record(outboxOnly);
    }
    ({ client: afterClient, event_id: afterEvent } = rows.at(-1));
  }
}
