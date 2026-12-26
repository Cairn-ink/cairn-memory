import {
  allDigests, coreDigest, coreFingerprintLabels, CoreError, factHidesRow, fingerprintLegacyCapture, legacyExactMac,
  normalizeForHash, passageShingles, prepareRowMatchFact, PRIVACY_REDACTION_VERSIONS, redactHostedCurrent, redactV1,
} from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { forgetPassageMatcher } from "../../core/src/privacy/legacy-passages.mjs";
import { lastMarkSpellings, MEMORY_MASK_RULES, withoutLastMark } from "../../core/src/privacy/text.mjs";
import { appliedTextAtVersion } from "../../core/src/raw-corrections/applied.mjs";
import { decodeRequest, hostedTime, jsonbSource, pgText } from "./capture-input.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "./fingerprint-labels.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";
import { copiesOfSources } from "./message-copies.mjs";
import { deleteRawCorrections, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { conversationSessions, isSavedDocument, savedDocumentSql } from "./raw-session.mjs";
import { createRawScanFingerprints, createUnrelatedCheck, messageNumbers, verifyForgetGrams } from "./raw-text-fingerprints.mjs";
import { createRawFactVerdict } from "./raw-visibility.mjs";
import { citedWords, markForgotten } from "./said-again.mjs";

/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { ForgetFactTexts, PassageFingerprint, RawSourceTuple } from "../../core/src/ports/privacy.d.ts" */
/** @import { PreparedRowMatchFact } from "../../core/src/privacy/fact-match.mjs" */
/** @import { StoredFact, TextFact, TextDigest } from "../../core/src/suppression-fact.mjs" */
/** @import { Signer } from "./capture-source.mjs" */
/** @import { Connection } from "./driver.mjs" */
/** @import { RawOptions } from "./raw-options.d.mts" */
/** @import { KnownMessages, RawScanFingerprints, ScannedMessages } from "./raw-text-fingerprints.mjs" */
/** @import { RawFactVerdictOptions } from "./raw-visibility.mjs" */
/** @import { Repeat } from "./said-again.mjs" */
/** @import { Run } from "./uow.mjs" */
/** @typedef {Connection["query"]} Query */
/** @typedef {Awaited<ReturnType<NonNullable<RawOptions["fingerprintKeys"]>>>} FingerprintKeys */
/** @typedef {{client: string, sessionId: string}} Session */
/** @typedef {Session & {messageId?: string}} SourceAddress */
/** @typedef {Session & {messageId: string}} MessageAddress */
/** @typedef {Pick<RawOptions, "fingerprintKeys" | "keepSiblingMemories" | "wholeDocuments" | "forgottenDocuments"> & {forgetTexts?: ForgetFactTexts,
 *   scanFingerprints?: RawScanFingerprints, scannedMessages?: ScannedMessages, signer: Signer}} FactOptions */
/** @typedef {{skips: (row: string, version: string, source: Session) => boolean, remember: KnownMessages["remember"]}} KnownRows
 *   Which rows a scan can leave unread, because an earlier one of the same transaction found nothing in them for this forget. */
/** @typedef {Pick<RawFactVerdictOptions, "fingerprintKeys" | "throwOnKeyFailure" | "wholeDocuments"> &
 *   Pick<RawOptions, "keepSiblingMemories">} ReadKeys */
/** @typedef {{id: string, role?: string, content: string, occurred_at?: string, normalized_empty?: true,
 *   legacy_fingerprint?: {text_hmac: string, key_id: string, shingles: string[]}, document_ill_formed?: true}} LedgerMessage */
/** @typedef {(message: LedgerMessage, source?: MessageAddress) => Promise<boolean>} LedgerMatch */
/** @typedef {(source: MessageAddress & {content: string, occurredAtMs: number | null}, positiveOnly?: boolean) => Promise<boolean>} SourceMatch */
/** @typedef {(source: MessageAddress & {content: string}) => boolean} SiblingSources */
/** @typedef {{memoryId?: string, says: (text: string) => boolean | Promise<boolean>}} ForgottenText */
/** @typedef {(sources: readonly MessageAddress[]) => Promise<number>} RecordDenials */
/** @typedef {(source: Repeat, content: string) => void} OnErase Receives the address and the matching text of each message a scan erases. */

const HOSTED_TIME = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
export const RAW_PURGE_PAGE = 2000;
export const RAW_PURGE_PAGE_BYTES = 8 * 1024 * 1024;
export const LEDGER_SCRUB_PAGE = 2000;
export const LEDGER_SCRUB_PAGE_BYTES = 16 * 1024 * 1024;
const TEXT_MATCH_CACHE_ENTRIES = 4_096;
const TEXT_MATCH_CACHE_UTF16 = 1_048_576;
export const RAW_SOURCE_COLUMNS = `r.client, r.session_id AS "sessionId", r.message_id AS "messageId", r.role,
  (EXTRACT(EPOCH FROM r.occurred_at) * 1000)::double precision AS "occurredAtMs"`;
/** Another one after every change of the row. @param {string} row */
const versionOf = row => `${row}.xmin::text || ${row}.ctid::text AS row_version`;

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
 * @param {RawScanFingerprints} [scanFingerprints] @param {ReadonlySet<string>} [grams]
 * @param {(content: string) => boolean} [unrelated] Tells whether a message needs no fingerprints. */
export function prepareRawTextMatcher(scope, keys, facts, scanFingerprints, grams, unrelated) {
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
      matched = !unrelated?.(content) && (await fingerprintPassages(content, keys, false, scanFingerprints, grams))
        .some(passage => matchesPassage(content, passage));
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

/** @param {Query} query @param {Scope} scope @param {readonly MessageAddress[]} sources */
export async function denyForgottenSources(query, scope, sources) {
  if (!sources.length) return 0;
  const { rows } = await query(`INSERT INTO public.core_forgotten_sources
      (user_id, core_namespace, client, session_id, message_id)
    SELECT $1, $3, p.client, p."sessionId", p."messageId"
    FROM jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
    ON CONFLICT DO NOTHING RETURNING 1`, [scope.owner, JSON.stringify(sources), namespaceKey(scope.namespace, true)]);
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

/** @param {RawOptions["fingerprintKeys"]} fingerprintKeys @param {boolean} [wholeDocuments] @returns {ReadKeys} */
export function archiveDenialKeys(fingerprintKeys, wholeDocuments) {
  return {
    throwOnKeyFailure: true, wholeDocuments,
    fingerprintKeys: async owner => (await fingerprintKeys?.(owner) ?? []).map(({ key }) => key),
  };
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawFactVerdictOptions} keys
 * @param {(content: string) => boolean} [unrelated] Tells whether a message needs no fingerprints. */
export function forgottenSourceFilter(scope, facts, keys, unrelated) {
  const forget = facts.filter(({ fact }) =>
    fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === scope.namespace);
  if (!forget.length) return undefined;
  const verdict = createRawFactVerdict(scope, forget, keys);
  /** Whether these facts can settle any message: one without words is visible then.
   * It is judged as a message, because a document is compared with less. @type {Promise<boolean> | undefined} */
  let settles;
  /** @param {Parameters<SourceMatch>[0]} source @param {boolean} [positiveOnly] */
  const denies = async (source, positiveOnly = false) => {
    if (unrelated?.(source.content) &&
        await (settles ??= verdict({ ...source, sessionId: "", content: "-" }).then(result => result === "visible"))) return false;
    const result = await verdict(source, positiveOnly);
    return positiveOnly ? result === "withheld" : result !== "visible";
  };
  return denies;
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {RawOptions["fingerprintKeys"]} fingerprintKeys @param {boolean} [wholeDocuments] */
export function refusedImportSourceFilter(scope, facts, fingerprintKeys, wholeDocuments) {
  const forget = facts.flatMap(stored => {
    const { fact } = stored;
    return fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === scope.namespace
      ? [{ ...stored, fact }] : [];
  });
  /** @type {FingerprintKeys} */
  let keys = [];
  if (!forget.length) return undefined;
  const verdict = createRawFactVerdict(scope, forget, {
    throwOnKeyFailure: true, wholeDocuments,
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
  return async (/** @type {string} */ text) => {
    try { return await forgotten?.says(text) ?? false; } catch { return true; }
  };
}

// Signs that people write in two ways, and the space that some put between Chinese and other letters.
/** @type {[RegExp, string][]} */
const SAME_SIGNS = [[/[‘’]/gu, "'"], [/[“”]/gu, '"'], [/[\u2010-\u2013]/gu, "-"],
  [/(?<=\p{Script=Han}) (?=[\p{Script=Latin}\p{N}\[])|(?<=[\p{Script=Latin}\p{N}\]]) (?=\p{Script=Han})/gu, ""]];
/** @param {string} text */
const wordsOf = text => SAME_SIGNS.reduce((words, [signs, plain]) => words.replace(signs, plain), withoutLastMark(normalizeForHash(text)));

const LETTER = "[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{N}]", CHINESE = "零一二三四五六七八九十百千萬万億亿兩两";
// Where a left part, a sign and a right part meet, one word or number goes on. The number in 週三 is a day.
const GOES_ON = [[LETTER, "['-]?", LETTER], ["\\p{N}", "[.,:/]", "\\p{N}"], [`(?<![週周期拜])[${CHINESE}]`, "", `[\\p{N}${CHINESE}]`]];
const STARTS = GOES_ON.map(([left, sign, right]) => `(?<!${left}${sign}(?=${right}))`).join("") + "(?<!(?<!不得)不|[沒没])";
// A time goes on only after the text. In front of it, 時 and 點 belong to words such as 平時.
const ENDS = [...GOES_ON, ["[點点時时]", "", "(?:[\\p{N}零二三四五六七八九十兩两]|一刻|半)"]]
  .map(([left, sign, right]) => `(?!(?<=${left})${sign}${right})`).join("");
const SINGLE_WORD = new RegExp(`^(?:${LETTER}|[':-])+$`, "u");

/** Whether a text has a forgotten one in it word for word, with any last mark. A text that is only alike can say something else,
 * such as another day. Very short ones and single words are in many other texts, so they have to be the whole text.
 * @param {string} forgotten @returns {(text: string) => boolean} */
function wordForWord(forgotten) {
  const words = wordsOf(forgotten), escaped = words.replace(/[$()*+./?[\\\]^{|}]/gu, "\\$&");
  const unmasked = words.replaceAll("[redacted]", "").trim();
  const whole = Array.from(unmasked).length < 4 || SINGLE_WORD.test(unmasked);
  const pattern = new RegExp(whole ? `^${escaped}$` : STARTS + escaped + ENDS, "u");
  return text => pattern.test(wordsOf(text));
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
 * A copy of such a message, with the same ID and the same text in another conversation, is treated in the same way.
 * @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts
 * @returns {Promise<SiblingSources | undefined>} */
async function siblingSources(query, scope, facts) {
  const fact = facts.length === 1 ? facts[0].fact : undefined;
  if (scope.namespace !== null || fact?.kind !== "text" || !fact.sourceMemory) return undefined;
  const { rows } = await query(`SELECT m.text, r.client, r.session_id, r.message_id, said.content
    FROM memories m JOIN core_memory_receipts r ON r.user_id = m.user_id AND r.memory_id = m.id
    LEFT JOIN raw_messages said ON (said.user_id, said.client, said.session_id, said.message_id) =
      (r.user_id, r.client, r.session_id, r.message_id)
    WHERE m.user_id = $1 AND m.id = $2 AND r.forgotten_at IS NULL`, [scope.owner, fact.sourceMemory.id]);
  if (!rows.length) return undefined;
  const forgotten = countSentences(rows[0].text);
  return ({ client, sessionId, messageId, content }) => rows.some(row => row.message_id === messageId &&
    (row.session_id !== sessionId ? row.client === client && row.content === content : row.client === client ||
      (sessionId.startsWith("mcp-save:") && (row.client === "mcp") !== (client === "mcp")))) &&
    countSentences(content) > forgotten;
}

/** @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts @param {ReadKeys} keys
 * @param {RecordDenials} [record] @param {ForgetFactTexts} [forgetTexts] @param {RawScanFingerprints} [scanFingerprints]
 * @param {ScannedMessages} [scannedMessages] */
export async function denyWithheldRawText(query, scope, facts, keys, record, forgetTexts, scanFingerprints, scannedMessages) {
  // The first message that is compared brings the keys and the grams. From then on, others can be skipped.
  /** @type {Awaited<ReturnType<typeof createUnrelatedCheck>>} */
  let unrelated;
  /** @type {KnownMessages | undefined} */
  let messages;
  const denies = forgottenSourceFilter(scope, facts, {
    ...keys, scanFingerprints, verifyGrams: forgetTexts && (async signers => {
      const grams = await verifyForgetGrams(facts, signers, forgetTexts);
      unrelated = grams && await createUnrelatedCheck(facts, signers, forgetTexts, grams);
      messages = grams && unrelated && knownMessages(facts, forgetTexts, grams, signers.length, scannedMessages);
      if (messages) unrelated = messages.unrelated;
      return grams;
    }),
  }, content => unrelated?.(content) === true);
  if (!denies) return 0;
  const keeps = keys.keepSiblingMemories ? await siblingSources(query, scope, facts) : undefined;
  // The first message that is compared brings what earlier scans found out. If there is something, a message without words goes
  // first. It also tells whether these facts can settle any message.
  const settles = !!scannedMessages?.size() &&
    !await denies({ client: "", sessionId: "", messageId: "", content: "-", occurredAtMs: null }).catch(() => true);
  /** @type {KnownRows | undefined} */
  const known = scannedMessages && {
    skips: (row, version) => settles && messages?.skips(row, version) === true,
    remember: (row, version, contents) => messages?.remember(row, version, contents),
  };
  const raw = await scanRawText(query, scope, { denies, keeps, record, known });
  const ledger = await scrubLedger(query, scope, [], { denies, keeps, record, known });
  return raw.denied + ledger.denied;
}

/** @param {Query} query @param {Scope} scope @param {readonly StoredFact<TextFact>[]} facts
 * @param {FactOptions} options @param {RawSourceTuple[]} [deletedSources]
 * @param {MessageAddress[]} [ledgerSources] */
export async function purgeRawText(query, scope, facts, options, deletedSources, ledgerSources) {
  if (!facts.length) return { rawDeleted: 0, ledgerBlanked: 0, ledgerChanged: false, denied: false, forgotten: undefined, repeats: undefined, documents: [] };
  const keys = await options.fingerprintKeys?.(scope.owner) ?? [];
  const signers = () => keys.map(({ key }) => key);
  // Without the signer nobody can tell which documents say the text among other things.
  if (options.wholeDocuments && facts.some(({ fact }) => fact.origin === "forget" && fact.text.shingles?.length &&
      !keys.some(({ key }) => key.id === fact.text.keyId))) throw new CoreError("forget_key_unavailable");
  const grams = options.forgetTexts && await verifyForgetGrams(facts, signers(), options.forgetTexts);
  const scanFingerprints = options.scanFingerprints ?? (grams && createRawScanFingerprints(grams));
  const { forgetTexts } = options;
  const alone = grams && forgetTexts && await createUnrelatedCheck(facts, signers(), forgetTexts, grams);
  const messages = alone && knownMessages(facts, forgetTexts, grams, keys.length, options.scannedMessages);
  const unrelated = messages?.unrelated ?? alone;
  const forget = facts.filter(({ fact }) => fact.origin === "forget");
  const matchText = prepareRawTextMatcher(scope, keys, facts.map(prepareRowMatchFact), scanFingerprints, grams, unrelated);
  const matchForget = !forget.length ? undefined : forget.length === facts.length ? matchText :
    prepareRawTextMatcher(scope, keys, forget.map(prepareRowMatchFact), scanFingerprints, grams, unrelated);
  const cited = options.keepSiblingMemories ? await citedWords(query, scope, facts) : undefined;
  // The memory's own messages are deleted later, when it is erased. Their copies are found while it still cites them.
  const [{ fact }] = facts;
  const memoryId = facts.length === 1 && scope.namespace === null && fact.origin === "forget" ? fact.sourceMemory?.id : undefined;
  const copies = memoryId === undefined ? [] : await copiesOfSources(query, scope, memoryId, options.signer);
  const copied = new Set(copies.map(addressKey)), copiedSessions = new Set(copies.map(sessionKey));
  const citedNumbers = messages && cited && messageNumbers(cited.said);
  /** @type {Repeat[]} */
  const repeated = [];
  /** @type {OnErase | undefined} */
  const onErase = cited && (({ client, sessionId, messageId, role }, content) => {
    if (cited.has(content)) repeated.push({ client, sessionId, messageId, role });
  });
  /** @type {LedgerMatch} */
  const matches = async ({ content, legacy_fingerprint }, source) =>
    (copied.size > 0 && source && copied.has(addressKey(source))) || cited?.has(content) ||
    await matchText(content, legacy_fingerprint);
  /** @type {LedgerMatch | undefined} */
  const matchesForget = matchForget && (({ content, legacy_fingerprint }) => matchForget(content, legacy_fingerprint));
  const { wholeDocuments, forgottenDocuments = [] } = options;
  const denies = forgottenSourceFilter(scope, facts, { fingerprintKeys: signers, scanFingerprints, wholeDocuments,
    verifyGrams: grams && (() => Promise.resolve(grams)) }, unrelated);
  const keeps = options.keepSiblingMemories ? await siblingSources(query, scope, facts) : undefined;
  const namedDocuments = wholeDocuments ? forgottenDocuments : undefined;
  const masked = facts.some(({ fact }) => fact.text.maskedSpans !== undefined);
  const passage = wholeDocuments ? forgetPassageMatcher(scope, facts.map(({ fact }) => fact), { failClosed: false }) : undefined;
  /** A text can say in full what the forgotten memory has masked. @param {string} text */
  const spellings = text => [...new Set([text, ...(masked ? MEMORY_MASK_RULES.map(({ mask }) => mask(text)) : [])])];
  /** Whether a document says a forgotten text. Without a key only its sentences can be compared. @type {LedgerMatch} */
  const mentions = async (message, source) => {
    if (await matches(message, source)) return true;
    for (const content of spellings(message.content)) {
      if ((content !== message.content && await matches({ id: message.id, content })) || passage?.(content)) return true;
    }
    return false;
  };
  const says = grams && options.forgetTexts ? [...options.forgetTexts.values()].map(wordForWord) :
    [(/** @type {string} */ text) => [text, ...lastMarkSpellings(text)].some(spelling => passage?.(spelling) === true)];
  /** Whether a memory of a document says a forgotten text. @param {string} text */
  const repeats = text => spellings(text).some(spelling => says.some(matches => matches(spelling)));
  // Preserve an archived visible verdict if physical erasure removes the row before the ledger scan.
  /** @type {Set<string>} */
  const visibleBeforePurge = new Set();
  /** @type {Map<string, string>} */
  const deletedOriginals = new Map();
  // A copy and a repeat match without the text. What a document is compared with besides, its sentences, has all letters of it.
  /** @type {KnownRows | undefined} */
  const known = messages && {
    skips: (row, version, source) => !copiedSessions.has(sessionKey(source)) && messages.skips(row, version, citedNumbers),
    remember: messages.remember,
  };
  const { rawDeleted, denied, documents } = await scanRawText(query, scope,
    { matches, mentions, matchesForget, denies, keeps, namedDocuments, deletedSources, visibleBeforePurge, deletedOriginals, onErase,
      known });
  const { denied: ledgerDenied, ...scrubbed } = await scrubLedger(query, scope, [],
    { matches, mentions, matchesForget, ledgerSources, denies, keeps, namedDocuments, documents, visibleBeforePurge, deletedOriginals, onErase,
      // The original of a corrected message is found by its address.
      known: deletedOriginals.size ? undefined : known });
  if (cited) await markForgotten(query, scope.owner, cited.memoryId, repeated);
  if (memoryId !== undefined) await markForgotten(query, scope.owner, memoryId, copies);
  for (const copy of copies) ledgerSources?.push(copy);
  const forgotten = forgottenText(facts, denies);
  return { rawDeleted, ...scrubbed, denied: denied + ledgerDenied > 0, forgotten, repeats,
    documents: documents.size ? await stayingDocuments(query, scope.owner, [...documents], forgotten?.memoryId) : [] };
}

/** What earlier scans found out for the forget of this one text.
 * @param {readonly StoredFact[]} facts @param {ForgetFactTexts} texts @param {ReadonlySet<string>} grams @param {number} keys
 * @param {ScannedMessages} [scannedMessages] */
function knownMessages(facts, texts, grams, keys, scannedMessages) {
  const [{ fact, factId }] = facts, text = factId === undefined ? undefined : texts.get(factId);
  if (facts.length !== 1 || text === undefined || fact.kind !== "text") return undefined;
  return scannedMessages?.forgetting(text, fact.text.shingles?.length ?? 0, grams, keys);
}

/** @param {Session} session */
const sessionKey = ({ client, sessionId }) => JSON.stringify([client, sessionId]);

/** Never an ID of a Raw message. @param {{client?: string, event_id?: string}} event */
const eventKey = ({ client, event_id }) => JSON.stringify([client, event_id]);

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

/** A document with a mark is hidden, and the forget erases every document that its memory still comes from.
 * @param {Query} query @param {string} owner @param {string[]} documents @param {string} [memoryId] */
async function stayingDocuments(query, owner, documents, memoryId) {
  const { rows } = await query(`SELECT document FROM unnest($2::text[]) AS said(document)
    WHERE NOT EXISTS (SELECT 1 FROM core_forgotten_sources f WHERE f.user_id = $1 AND f.core_namespace IS NULL AND f.session_id = document)
      AND NOT EXISTS (SELECT 1 FROM core_memory_receipts r
        WHERE r.user_id = $1 AND r.memory_id = $3 AND r.session_id = document AND r.forgotten_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.user_id = $1 AND m.id = $3 AND m.source_session_id = document
        AND m.source_client IS NOT NULL)`,
  [owner, documents, memoryId ?? null]);
  return rows.map(row => row.document);
}

/** A forget looks for its words in the documents that it is about, and leaves the others.
 * @param {string} sessionId @param {readonly string[] | undefined} namedDocuments Undefined if documents are judged like conversations.
 * @returns {"named" | "other" | undefined} */
const documentRole = (sessionId, namedDocuments) => namedDocuments === undefined || !isSavedDocument(sessionId) ? undefined
  : namedDocuments.includes(sessionId) ? "named" : "other";

/** @param {Query} query @param {Scope} scope
 * @param {{matches?: LedgerMatch, mentions?: LedgerMatch, matchesForget?: LedgerMatch, denies?: SourceMatch, keeps?: SiblingSources,
 *   record?: RecordDenials, namedDocuments?: readonly string[], deletedSources?: RawSourceTuple[], visibleBeforePurge?: Set<string>,
 *   deletedOriginals?: Map<string, string>, onErase?: OnErase, known?: KnownRows}} options */
async function scanRawText(query, scope, {
  matches, mentions, matchesForget, denies, keeps, record = sources => denyForgottenSources(query, scope, sources),
  namedDocuments, deletedSources, visibleBeforePurge, deletedOriginals, onErase, known,
}) {
  let rawDeleted = 0;
  let denied = 0;
  /** @type {Set<string>} */
  const documents = new Set();
  /** @type {string | null} */
  let after = null;
  if (scope.namespace !== null) return { rawDeleted, denied, documents };
  for (;;) {
    const { rows } = await query(`SELECT id, octet_length(content) AS payload_bytes${known ? `, client, session_id AS "sessionId",
        ${versionOf("raw_messages")}` : ""} FROM raw_messages
      WHERE user_id = $1 AND ($2::text IS NULL OR id > $2)
      ORDER BY id LIMIT ${RAW_PURGE_PAGE}`, [scope.owner, after]);
    if (!rows.length) break;
    const ids = [];
    const corrected = new Map();
    const withheld = [];
    const unknown = known ? rows.filter(row => !known.skips(row.id, row.row_version, row)) : rows;
    for (const chunk of chunksByBytes(unknown, RAW_PURGE_PAGE_BYTES)) {
      const payload = `SELECT r.user_id, r.id, r.content, ${RAW_SOURCE_COLUMNS}${known ? `, ${versionOf("r")}` : ""} FROM raw_messages r
        WHERE r.user_id = $1 AND r.id = ANY($2::text[])`;
      const { rows: payloads } = await query(`${selectPostgresCorrectionHistory(payload)} ORDER BY r.id`,
        [scope.owner, chunk.map(row => row.id)]);
      for (const row of payloads) {
        const role = documentRole(row.sessionId, namedDocuments);
        const stays = role === "other";
        const finds = role ? mentions : matches;
        const forgets = stays ? undefined : role ? matchesForget && mentions : matchesForget;
        let says = false;
        let deny = false;
        for (const version of rawTextVersions(row)) {
          if (finds && !await finds(version, version)) continue;
          says = !!matches;
          if (!stays) onErase?.(version, version.content);
          if (await deniesSource(version, version, { matchesForget: forgets, denies, keeps })) {
            deny = true;
            break;
          }
          if (!denies && !matchesForget) break;
        }
        // Corrections are in another table, so the version of the row says nothing about them. Writing one takes the owner's lock,
        // which this transaction holds, so a message without one stays without.
        if (!row.steps.length && !row.applied) known?.remember(row.id, row.row_version, [row.content]);
        const purge = says && !stays;
        if (says && stays) documents.add(row.sessionId);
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
  return { rawDeleted, denied, documents };
}

/** @param {LedgerMessage & Parameters<SourceMatch>[0] & {applied: {text: string} | null,
 * steps: import("../../core/src/ports/raw-corrections.d.ts").VersionedRawCorrectionStep[]}} row */
export function* rawTextVersions(row) {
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
 * @param {{matches?: LedgerMatch, mentions?: LedgerMatch, matchesForget?: LedgerMatch, messageIds?: Map<string, Set<string>>,
 *   ledgerSources?: MessageAddress[], denies?: SourceMatch, keeps?: SiblingSources, record?: RecordDenials,
 *   namedDocuments?: readonly string[], documents?: Set<string>, visibleBeforePurge?: Set<string>,
 *   deletedOriginals?: Map<string, string>, onErase?: OnErase, known?: KnownRows}} [options] */
export async function scrubLedger(query, scope, sessions, {
  matches, mentions, matchesForget, messageIds, ledgerSources, denies, keeps, record = sources => denyForgottenSources(query, scope, sources),
  namedDocuments, documents, visibleBeforePurge, deletedOriginals, onErase, known,
} = {}) {
  const targets = JSON.stringify(sessions.map(({ client, sessionId }) => ({ client, session_id: sessionId })));
  const namespace = namespaceKey(scope.namespace, true);
  const parameter = namespace ?? namedDocuments;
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
        octet_length(raw_request::text) + coalesce(octet_length(core_outbox_metadata::text), 0) AS payload_bytes${known ? `,
        ${versionOf("e")}` : ""}
      FROM capture_events e
      WHERE e.user_id = $1 AND ${namespace === null ? "e.core_namespace IS NULL" : "e.core_namespace = $6"}
        AND ($2::text IS NULL OR (e.client, e.event_id) > ($2, $3))
        AND ($5::boolean OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS target(client text, session_id text)
          WHERE (target.client, target.session_id) = (e.client, e.session_id)
        ))${namespace === null && namedDocuments ? `
        AND (e.session_id = ANY($6::text[]) OR ${savedDocumentSql("e.user_id", "e.client", "e.session_id")} IS NOT TRUE)` : ""}
      ORDER BY e.client, e.event_id LIMIT ${LEDGER_SCRUB_PAGE}${denialOnly ? "" : " FOR UPDATE"}`,
    [scope.owner, afterClient, afterEvent, targets, !!(matches || denies), ...(parameter == null ? [] : [parameter])]);
    if (!rows.length) return { ledgerBlanked, ledgerChanged, denied };
    const unknown = known ? rows.filter(({ client, session_id: sessionId, event_id, row_version }) =>
      !known.skips(eventKey({ client, event_id }), row_version, { client, sessionId })) : rows;
    for (const chunk of chunksByBytes(unknown, LEDGER_SCRUB_PAGE_BYTES)) {
      /** @type {MessageAddress[]} */
      const withheld = [];
      const { rows: payloads } = await query(`SELECT e.client, e.session_id, e.event_id, e.raw_request, e.core_outbox_metadata${namedDocuments ? `,
          e.status <> 'completed' AND e.core_failure_code IS NULL AS waiting` : ""}${known ? `, ${versionOf("e")}` : ""}
        FROM capture_events e
        JOIN unnest($2::text[], $3::text[]) AS wanted(client, event_id)
          ON (e.client, e.event_id) = (wanted.client, wanted.event_id)
        WHERE e.user_id = $1 AND ${namespace === null ? "e.core_namespace IS NULL" : "e.core_namespace = $4"}
        ORDER BY e.client, e.event_id`,
      [scope.owner, chunk.map(row => row.client), chunk.map(row => row.event_id), ...(namespace === null ? [] : [namespace])]);
      for (const { client, session_id, event_id, raw_request, core_outbox_metadata, waiting, row_version } of payloads) {
        const role = documentRole(session_id, namedDocuments);
        const legacy = typeof raw_request === "string";
        const request = /** @type {{messages: LedgerMessage[]}} */ (decodeRequest(raw_request));
        const metadata = matches || messageIds || denies ? decodeRequest(core_outbox_metadata) : null;
        const ids = messageIds?.get(JSON.stringify([client, session_id]));
        // Stored fingerprints are compared too, and a time that cannot be read is taken out.
        if (known && request.messages.every(message => typeof message.content === "string" && !message.legacy_fingerprint &&
            (!Object.hasOwn(message, "occurred_at") || validHostedTime(message.occurred_at)))) {
          known.remember(eventKey({ client, event_id }), row_version, request.messages.map(({ content }) => content));
        }
        const removed = [];
        /** @type {MessageAddress[]} */
        const beforeBlank = [];
        let changed = false;
        for (const [index, message] of request.messages.entries()) {
          const messageId = metadata?.[index]?.id ?? message.id;
          const source = { client, sessionId: session_id, messageId };
          const digest = deletedOriginals?.get(addressKey(source));
          const occurredAtMs = metadata?.[index]?.occurredAtMs ?? null;
          // A document that still waits to be stored is judged like a stored one.
          const waits = !!matches && role === "other" && waiting;
          const finds = waits || role === "named" ? mentions : matches;
          const forgets = role === "other" && waiting ? undefined : role === "named" ? matchesForget && mentions : matchesForget;
          const says = await finds?.(message, source) === true;
          const forgotten = waits ? await denies?.({ ...source, content: message.content, occurredAtMs }, true) === true : says;
          if (says && !forgotten) documents?.add(session_id);
          const selected = messageIds ? ids?.has(messageId) : !matches || forgotten ||
            (digest !== undefined && digest === await sha256Hex(message.content));
          if (selected && denies && message.content !== "" && pgText(messageId) && messageId &&
              !visibleBeforePurge?.has(addressKey(source)) && await deniesSource({ ...source, content: message.content, occurredAtMs },
                message, { matchesForget: forgets, denies, keeps })) (denialOnly ? withheld : beforeBlank).push(source);
          if (denialOnly) continue;
          if (selected) {
            if (message.content !== "") {
              // Outbox IDs can escape characters that a ledger source's text column cannot store.
              if (matches && pgText(messageId)) {
                removed.push(source);
                onErase?.({ ...source, role: message.role }, message.content);
              }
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
