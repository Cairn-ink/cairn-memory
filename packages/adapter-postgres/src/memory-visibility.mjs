import { decodeTextMarks, projectedTextMarks, unicodeIdentity } from "./text-marks.mjs";
import {
  allDigests, compareUtf8, CoreError, factBlocksIncoming, PRIVACY_REDACTION_VERSIONS,
  validateSuppressionFact,
} from "../../core/src/index.mjs";
import {
  prepareTrustedIncomingMatcher, prepareTrustedRowMatchFact, prepareTrustedRowMatcher, SUPPRESSION_DISTANCE,
} from "../../core/src/privacy/fact-match.mjs";
import { saveVisibilityContext } from "../../core/src/privacy/withholds.mjs";
import { factBody } from "../../core/src/suppression-fact.mjs";
import { factSlot, matchesDecodedFactSlot } from "./facts.mjs";
import { CREATED_AT_US, CREATED_MS, deniedMemorySourcesSql, MATCH_COLUMNS, readReceipts, storageHash, TEXT_HASH, WRITE_TIME_US } from "./memory-rows.mjs";

/** @import { FactMatchIncoming, FactMatchPolicy, FactMatchRow, StoredFact, SuppressionFact, TextDigest } from "../../core/src/index.mjs" */
/** @import { PreparedRowMatchFact } from "../../core/src/privacy/fact-match.mjs" */
/** @import { CaptureKey, DuplicateQuery, Receipt, Scope, SourceRef, Tx } from "../../core/src/ports/index.d.ts" */
/** @import { Run } from "./uow.mjs" */
/** @import { CandidateEntry, MemoryEntry, Query } from "./memory-rows.mjs" */
/** @import { KeptFacts, LegacySuppressionRow } from "./index.mjs" */

/** @typedef {{ representative: number, byValue: Map<string, number[]> }} DigestBucket */
/** @typedef {{ legacyHashes: Map<string, number[]>, buckets: DigestBucket[], other: number[] }} FactIndex */
/** @typedef {StoredFact & { rawOnly?: boolean }} VisibilityFact See rawOnlySession. */
/** @typedef {{ facts: VisibilityFact[], prepared: PreparedRowMatchFact[], evidence: Set<string>, needsSha: boolean,
 * brief: boolean, index?: FactIndex }} NamespaceFacts brief: see MANY_VECTORS. */
/** @typedef {Promise<Map<Scope["namespace"], NamespaceFacts>>} VisibilityFactsPromise */
// One entry per owner; facts decoded for row checks never share an entry with frozen facts.
/** @typedef {{ frozen?: VisibilityFactsPromise, rows?: VisibilityFactsPromise, brief?: VisibilityFactsPromise,
 * near?: Map<string, NearFacts | null> }} VisibilityFactsEntry near: by memory ID, null when no forgotten vector is near. */
/** @typedef {Map<string, VisibilityFactsEntry>} VisibilityFactsCache */
/** @typedef {{ embedding: string, facts: [legacy: boolean, factId: string][] }} NearFacts */
/** @typedef {{ stored: VisibilityFact, prepared: PreparedRowMatchFact }} PreparedVisibilityFact */
/** @typedef {Map<string, { row: any, value: PreparedVisibilityFact }[]>} PreparedVisibilityFacts */
/** @typedef {(row: any, owner: string) => PreparedVisibilityFact} VisibilityFactReader */
/** @typedef {{ textOnly?: boolean, rawSpans?: boolean, source?: Pick<CaptureKey, "scope" | "client" | "sessionId">,
 * legacyOnly?: boolean, allowPendingLegacy?: boolean, limit?: number, vectors?: boolean }} VisibilityFactOptions
 * vectors: false leaves out the vector of every text fact, for a caller that only compares texts. */

const SHA256 = /^(?:sha256:)?[0-9a-f]{64}$/u;
// With more forgotten vectors than this, a read-only row check reads brief facts: without vectors and shingles. The
// database picks the facts whose vectors could match, and the matcher decides with those whole facts. A hosted forget
// stores two vectors.
const MANY_VECTORS = 64;
const FACT_BATCH = 64;
// A margin over the matcher's distance, because PostgreSQL adds up single-precision numbers.
const NEAR_DISTANCE = SUPPRESSION_DISTANCE + 0.001;

/** @param {string} value */
function digestValue(value) {
  // The hosted column can contain a legacy bare SHA-256.
  return SHA256.test(value) ? value.replace(/^sha256:/u, "") : null;
}

/** @param {Pick<DuplicateQuery, "textHash" | "legacyHash" | "digests">} candidate @param {TextDigest[]} [sha] */
function digestAliases({ textHash, legacyHash, digests = [] }, sha) {
  const result = sha ? [...digests, ...sha] : [...digests];
  for (const hash of [textHash, legacyHash]) {
    const value = hash === undefined ? null : digestValue(hash);
    if (value && !result.some(digest => digest.alg === "sha256" && digest.label === undefined && digest.value === value)) {
      /** @type {TextDigest["pipeline"]} */
      const pipeline = hash === legacyHash ? "engine-legacy" : "core";
      result.push({ alg: "sha256", value, pipeline, redactionVersion: PRIVACY_REDACTION_VERSIONS.core, keyId: null });
    }
  }
  return result;
}

/**
 * Forgetting one memory marks its conversation's row with this subject. Such a row withholds the
 * conversation's Raw, later captures and cards, but none of its other memories. A row with any other
 * subject, or none, withholds the whole conversation.
 * @param {LegacySuppressionRow} row
 */
function rawOnlySession(row) {
  return row.kind === "session" && row.origin === "forget" && row.subject_kind === "memory";
}

/** @param {LegacySuppressionRow} row @param {string} owner */
export function legacySuppressionToFact(row, owner) {
  return legacyFact(row, owner, false);
}

/** @param {LegacySuppressionRow} row @param {string} owner @param {boolean} rows Decode for row checks only. */
function legacyFact(row, owner, rows) {
  const { kind, origin } = row;
  const base = { owner, kind, origin: origin ?? "backfill", actionId: "legacy" };
  let body;
  if (kind === "session") {
    body = { ...base, session: { client: row.client, sessionId: row.session_id } };
  } else if (kind === "window") {
    body = { ...base, client: row.client, window: { startMs: Number(row.start_ms), endMs: Number(row.end_ms) } };
  } else {
    const { text_hash, text_hmac, key_id, shingles, embedding, redaction_version, created_at_us } = row;
    /** @type {TextDigest[]} */
    const digests = [];
    const sha = digestValue(text_hash);
    const hmacs = new Set([text_hash.startsWith("hmac:") ? text_hash.slice(5) : null, text_hmac]);
    const domain = /** @type {const} */ ({ pipeline: "hosted-v1", redactionVersion: redaction_version });
    if (sha) digests.push({ ...domain, alg: "sha256", value: sha, keyId: null });
    for (const value of hmacs) {
      if (value) digests.push({ ...domain, alg: "hmac", label: "hosted-v1", value, keyId: key_id });
    }
    if (origin === "edit") {
      body = { ...base, mode: "exact", legacyTextHash: text_hash, text: { digests } };
    } else {
      body = { ...base, mode: "full", legacyTextHash: text_hash,
        text: { digests, embedding: JSON.parse(embedding), shingles, keyId: key_id },
        explicitSaveExemptAfterUs: origin === null ? "infinity" : created_at_us.toLowerCase() };
    }
  }
  return rows ? validateParsedFact(body, fact => validateSuppressionFact(fact)) : validateSuppressionFact(body);
}

/**
 * Row checks only: validate a JSON-parsed text fact's embedding with a plain loop, then the
 * rest of the fact with the strict validator. The input always comes from JSON.parse (the
 * driver's jsonb or the legacy column above), so it has no holes, accessors or proxies, and
 * this accepts and rejects exactly what the strict per-element check does on that input.
 * @param {any} body @param {(body: any) => SuppressionFact} validate @returns {SuppressionFact}
 */
function validateParsedFact(body, validate) {
  const text = body?.kind === "text" && body.text !== null && typeof body.text === "object" ? body.text : undefined;
  if (text === undefined || text.embedding == null) return validate(body);
  const { embedding, ...rest } = text;
  if (!Array.isArray(embedding)) throw new CoreError("invalid_input");
  for (let index = 0; index < embedding.length; index++) {
    const value = embedding[index];
    if (typeof value !== "number" || !Number.isFinite(value)) throw new CoreError("invalid_input");
  }
  const fact = validate({ ...body, text: rest });
  return /** @type {SuppressionFact} */ ({ ...fact, text: { .../** @type {any} */ (fact).text, embedding } });
}

/** @param {SuppressionFact} fact */
function legacyCutoff(fact) {
  const cutoff = fact.kind === "text" ? fact.explicitSaveExemptAfterUs : undefined;
  if (cutoff === "infinity") return Infinity;
  if (cutoff === undefined || cutoff === "-infinity") return -Infinity;
  return BigInt(cutoff);
}

/** @param {SuppressionFact} fact */
function legacyMatchingBody(fact) {
  // The legacy matcher treats non-edit origins alike. The cutoff value can be
  // merged by taking the maximum only when both facts have a cutoff.
  const origin = fact.origin === "edit" ? "edit" : "backfill";
  return factBody(fact.kind === "text" && fact.explicitSaveExemptAfterUs !== undefined
    ? { ...fact, origin, explicitSaveExemptAfterUs: "infinity" }
    : { ...fact, origin });
}

/** @param {readonly (LegacySuppressionRow & { id: string })[]} rows @param {string} owner */
export function legacySuppressionsToFacts(rows, owner) {
  /** @type {Map<string, { fact: SuppressionFact | null, rowIds: string[] }>} */
  const bySlot = new Map();
  const uncopyable = [];
  for (const row of rows) {
    if (typeof row.id !== "string") throw new CoreError("invalid_input");
    if (rawOnlySession(row)) {
      // A core session fact always withholds the whole conversation.
      uncopyable.push(row.id);
      continue;
    }
    const fact = legacySuppressionToFact(row, owner);
    const slot = factSlot(fact);
    const previous = bySlot.get(slot);
    if (!previous) {
      bySlot.set(slot, { fact, rowIds: [row.id] });
      continue;
    }
    previous.rowIds.push(row.id);
    if (previous.fact === null) continue;
    if (legacyMatchingBody(fact) !== legacyMatchingBody(previous.fact)) {
      previous.fact = null;
      continue;
    }
    const cutoff = legacyCutoff(fact);
    const previousCutoff = legacyCutoff(previous.fact);
    if (cutoff > previousCutoff ||
      (cutoff === previousCutoff && compareUtf8(factBody(fact), factBody(previous.fact)) < 0)) {
      previous.fact = fact;
    }
  }
  const facts = [];
  for (const [, { fact, rowIds }] of [...bySlot].sort(([a], [b]) => compareUtf8(a, b))) {
    if (fact === null) {
      for (const id of rowIds) uncopyable.push(id);
    } else {
      facts.push(fact);
    }
  }
  return { facts, uncopyable: uncopyable.sort(compareUtf8) };
}

/** @param {unknown} value @param {bigint} minimum */
export function readEpoch(value, minimum) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new CoreError("internal_error");
  const epoch = BigInt(value);
  if (epoch < minimum || epoch > 9223372036854775807n) throw new CoreError("internal_error");
  return epoch;
}

/** @param {unknown} value */
export function readCreatedAtMs(value) {
  if (typeof value !== "string" || !/^-?(?:0|[1-9][0-9]*)$/u.test(value)) throw new CoreError("internal_error");
  const us = BigInt(value);
  const ms = Number((us - (us < 0n ? 999n : 0n)) / 1000n);
  if (!Number.isSafeInteger(ms)) throw new CoreError("internal_error");
  return ms;
}

/** @param {any} row @param {string} owner @returns {StoredFact} */
export function decodeCoreFact(row, owner) {
  return decodeStoredCoreFact(row, owner, false);
}

/** @param {any} row @param {string} owner @param {boolean} rows Decode for row checks only. @returns {StoredFact} */
function decodeStoredCoreFact(row, owner, rows) {
  const body = { ...row.body, owner, actionId: row.action_id };
  const read = (/** @type {any} */ input) => validateSuppressionFact(input, { preimageByteLengths: "read" });
  const fact = rows ? validateParsedFact(body, read) : read(body);
  if (fact.kind !== row.kind || fact.origin !== row.origin ||
      (fact.kind === "text" ? fact.mode : null) !== row.mode || !matchesDecodedFactSlot(fact, row.slot) ||
      typeof row.fact_id !== "string" || row.fact_id.length > 512 || !/^[^\u0000\uD800-\uDFFF]+$/u.test(row.fact_id) ||
      typeof row.incarnation !== "string" || !/^[0-9a-f]{64}$/u.test(row.incarnation)) {
    throw new CoreError("ineligible");
  }
  return { fact, factId: row.fact_id, incarnation: row.incarnation,
    epoch: readEpoch(row.epoch, 1n), createdAtMs: readCreatedAtMs(row.created_at_us) };
}

/** @param {VisibilityFact} stored */
export function usesSource({ fact, rawOnly }) {
  return (fact.kind === "session" && !rawOnly) || fact.kind === "window";
}

const FACT_KIND = "COALESCE(kind, body->>'kind')";
const TEXT_FACT = `${FACT_KIND} = 'text'`;
// The operators that return text would write out a whole vector only to compare it with NULL.
const present = (/** @type {string} */ value) => `COALESCE(jsonb_typeof(${value}), 'null') <> 'null'`;
const CORE_VECTOR = present("body #> '{text,embedding}'");
// Select candidate evidence from the same live fact rows that the matcher decodes.
const ROW_EVIDENCE = {
  needs_digests: { when: TEXT_FACT, columns: { logical_hash: TEXT_HASH, core_digests: "core_digests" } },
  needs_text: { when: `${TEXT_FACT} AND CASE WHEN legacy THEN (body->>'text_hash') ~ '${SHA256.source}'
    ELSE jsonb_path_exists(body, '$.text.digests[*] ? (@.alg == "sha256")') END`, columns: { text: "text" } },
  needs_source: { when: `${FACT_KIND} IN ('session', 'window')`,
    columns: { source_client: "source_client", source_session_id: "source_session_id" } },
  needs_window: { when: `${FACT_KIND} = 'window'`,
    columns: { created_ms: `${CREATED_MS}::text` } },
  needs_vector: { when: `${TEXT_FACT} AND CASE WHEN legacy THEN (body->>'origin') IS DISTINCT FROM 'edit' AND ${present("body->'embedding'")}
    ELSE mode = 'full' AND ${CORE_VECTOR} END`, columns: { embedding: "embedding::text" } },
  needs_physical_source: { when: `${TEXT_FACT} AND CASE WHEN legacy THEN body->>'origin' IN ('forget', 'correct', 'backfill')
    ELSE body->>'explicitSaveExemptAfterUs' IS NOT NULL OR (origin = 'forget' AND mode = 'full') END`,
    columns: { source_kind: "source_kind", created_at_us: `${CREATED_AT_US}::text` } },
};

const evidence = Object.entries(ROW_EVIDENCE);

/** @param {string} namespace SQL expression for the JSON-encoded namespace. */
export function scopedEvidenceSql(namespace) {
  // The encoded scope can contain an escaped NUL, which PostgreSQL jsonb cannot decode.
  return `SELECT ${evidence.map(([key]) => `bool_or(${key}) AS ${key}`).join(", ")} FROM facts
    WHERE NULLIF(body->'namespace', 'null'::jsonb)::text IS NOT DISTINCT FROM ${namespace}`;
}

/** @param {boolean} currentness */
export function endpointEvidenceSql(currentness) {
  return [
    `jsonb_build_object('id', id, 'core_namespace', core_namespace, 'revision', revision${currentness ? ", 'currentness', currentness" : ""})`,
    ...evidence.map(([key, { columns }]) => {
      const fields = Object.entries(columns).map(([name, expression]) => `'${name}', ${expression}`);
      if (key === "needs_window") fields.push(`'updated_us', ${WRITE_TIME_US}::text`);
      return `CASE WHEN ${key} THEN jsonb_build_object(${fields.join(", ")}) ELSE '{}'::jsonb END`;
    }),
  ].join(" || ");
}

const coreColumns = (/** @type {string} */ body) => `fact_id, action_id, incarnation, epoch::text, ${body},
  ${CREATED_AT_US}::text AS created_at_us, kind, origin, mode, slot`;
const CORE_VISIBILITY_COLUMNS = coreColumns("body");
const OWNER_STATE = `owner_state AS (
    SELECT legacy_facts_ready AS ready, legacy_writes_reconciled AS reconciled
    FROM core_owner_state WHERE user_id = $1
  )`;
const LEGACY_LIVE = "NOT COALESCE((SELECT ready AND reconciled FROM owner_state), false)";
const ONE_SNAPSHOT_EXPR = `current_setting('transaction_isolation') IN ('repeatable read', 'serializable')
  AND current_setting('transaction_read_only')::boolean`;
const ONE_SNAPSHOT = `SELECT ${ONE_SNAPSHOT_EXPR} AS snapshot`;
// One value for the stored version of every record that counts in the current statement. PostgreSQL never changes a row
// version: each write makes another one, with the ID of its transaction and a place of its own.
const FACT_VERSIONS = `WITH ${OWNER_STATE}
  SELECT (SELECT ready FROM owner_state) AS ready,
    (SELECT reconciled FROM owner_state) AS reconciled,
    ${ONE_SNAPSHOT_EXPR} AS snapshot,
    encode(sha256(convert_to(string_agg(version, ',' ORDER BY version COLLATE "C"), 'UTF8')), 'hex') AS versions
  FROM (
    SELECT 'core ' || fact_id || ' ' || xmin || ctid AS version FROM core_suppression_facts WHERE user_id = $1
    UNION ALL
    SELECT 'legacy ' || id || ' ' || xmin || ctid FROM suppressions WHERE user_id = $1 AND ${LEGACY_LIVE}
  ) records`;
export const PENDING_LEGACY_SQL = `WITH ${OWNER_STATE}
  SELECT EXISTS (
    SELECT 1 FROM suppressions WHERE user_id = $1
      AND NOT COALESCE((SELECT ready FROM owner_state), false)
  ) AS pending`;
// A host adds a row of its own for each forget and edit. For a text with a secret in it, that row has only a keyed digest that no
// memory has, so it would hide them all. The core fact that was written with it says the same and can be compared.
// The row can be a moment later than its fact, but a later forget hides what somebody asked to save in between.
// The list is read once: with a condition for every row, the planner expects so much work that it compiles the statement.
const COVERED_BY_FACT = `SELECT s.id FROM suppressions s JOIN core_suppression_facts f ON f.user_id = s.user_id AND f.kind = 'text'
        AND f.origin = s.origin AND f.shingles = s.shingles AND f.body ->> 'namespace' IS NULL
        AND (f.origin = 'edit' OR f.embedding IS NOT NULL AND f.created_at >= s.created_at - interval '1 minute')
      WHERE s.user_id = $1 AND s.kind = 'text' AND s.text_hash LIKE 'hmac:%'`;

/** CTEs that end in forgotten, every live forgotten vector. A core fact keeps its vector in a column as well.
 * At unit length, even tiny numbers keep their direction in single precision.
 * @param {string} core @param {string} legacy What else to read of each record.
 * @param {boolean} [materialize] */
const forgottenVectors = (core, legacy, materialize = true) => `${OWNER_STATE}, forgotten AS ${materialize ? "MATERIALIZED" : "NOT MATERIALIZED"} (
    SELECT l2_normalize(COALESCE(embedding, (body #>> '{text,embedding}')::vector(1536))) AS embedding, ${core}
    WHERE user_id = $1 AND kind = 'text' AND mode = 'full' AND (embedding IS NOT NULL OR ${CORE_VECTOR})
    UNION ALL
    SELECT l2_normalize(embedding), ${legacy} FROM suppressions
    WHERE user_id = $1 AND kind = 'text' AND origin IS DISTINCT FROM 'edit' AND embedding IS NOT NULL AND ${LEGACY_LIVE}
  )`;
/** CTEs that end in vector_facts, each forgotten vector once per scope. An explicit save is exempt when it is later than
 * all the forgets of that vector: infinity means never. Strip the large 'text' object once before reading metadata fields. */
export const VECTOR_FACTS = `${OWNER_STATE}, forgotten AS NOT MATERIALIZED (
    SELECT l2_normalize(COALESCE(embedding, (body #>> '{text,embedding}')::vector(1536))) AS embedding,
      NULLIF(meta -> 'namespace', 'null'::jsonb)::text AS namespace,
      COALESCE((meta ->> 'explicitSaveExemptAfterUs')::numeric, CASE WHEN origin = 'forget' THEN ${CREATED_AT_US} END) AS exempt_after_us
    FROM core_suppression_facts CROSS JOIN LATERAL (SELECT body - 'text' AS meta OFFSET 0) b
    WHERE user_id = $1 AND kind = 'text' AND mode = 'full' AND (embedding IS NOT NULL OR ${CORE_VECTOR})
    UNION ALL
    SELECT l2_normalize(embedding), NULL, CASE WHEN origin IS NULL THEN 'infinity' ELSE ${CREATED_AT_US} END
    FROM suppressions
    WHERE user_id = $1 AND kind = 'text' AND origin IS DISTINCT FROM 'edit' AND embedding IS NOT NULL AND ${LEGACY_LIVE}
  ), vector_facts AS MATERIALIZED (
    SELECT namespace, embedding, max(COALESCE(exempt_after_us, 'infinity')) AS exempt_after_us FROM forgotten GROUP BY namespace, embedding
  )`;
/** Join a memory m to its vector v. The cast reads the stored vector once, not once for every forgotten one. */
export const MEMORY_VECTOR = "CROSS JOIN LATERAL (SELECT m.embedding::real[]::vector AS embedding OFFSET 0) v";
/** Whether v is within a distance of the forgotten vector f. A distance that cannot be computed counts as near.
 * @param {number} distance */
export const nearFact = distance => `COALESCE(NULLIF(v.embedding <=> f.embedding, 'NaN'::float8) <= ${distance}, v.embedding IS NOT NULL)`;
// Materialize core and legacy vectors separately so each half stays under work_mem instead of spilling to temp files.
const NEAR_FACTS = `WITH ${OWNER_STATE}, core_forgotten AS MATERIALIZED (
    SELECT l2_normalize(COALESCE(embedding, (body #>> '{text,embedding}')::vector(1536))) AS embedding, fact_id
    FROM core_suppression_facts
    WHERE user_id = $1 AND kind = 'text' AND mode = 'full' AND (embedding IS NOT NULL OR ${CORE_VECTOR})
  ), legacy_forgotten AS MATERIALIZED (
    SELECT l2_normalize(embedding) AS embedding, id AS fact_id
    FROM suppressions
    WHERE user_id = $1 AND kind = 'text' AND origin IS DISTINCT FROM 'edit' AND embedding IS NOT NULL AND ${LEGACY_LIVE}
  )
  SELECT m.id, m.embedding::text AS embedding, near.facts FROM memories m ${MEMORY_VECTOR}
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(found) AS facts FROM (
      SELECT jsonb_build_array(false, f.fact_id) AS found FROM core_forgotten f WHERE ${nearFact(NEAR_DISTANCE)}
      UNION ALL
      SELECT jsonb_build_array(true, f.fact_id) AS found FROM legacy_forgotten f WHERE ${nearFact(NEAR_DISTANCE)}
    ) matched
  ) near
  WHERE m.user_id = $1 AND m.id = ANY($2::text[]) AND near.facts IS NOT NULL`;
const NEAR_FACTS_STREAM = `WITH ${forgottenVectors("false AS legacy, fact_id FROM core_suppression_facts", "true, id", false)}
  SELECT m.id, m.embedding::text AS embedding, near.facts FROM memories m ${MEMORY_VECTOR}
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_array(f.legacy, f.fact_id)) AS facts FROM forgotten f WHERE ${nearFact(NEAR_DISTANCE)}
  ) near
  WHERE m.user_id = $1 AND m.id = ANY($2::text[]) AND near.facts IS NOT NULL`;

/** @param {Query} query @param {Scope} scope @param {string} messageId */
export async function readRawSpanFacts(query, scope, messageId) {
  const { rows } = await query(`SELECT ${CORE_VISIBILITY_COLUMNS}
    FROM core_suppression_facts WHERE user_id = $1 AND kind = 'rawSpan'
      AND (body ->> 'namespace') IS NOT DISTINCT FROM $2::text AND body ->> 'messageKey' = $3`,
  [scope.owner, scope.namespace, messageId]);
  return rows.map(row => decodeCoreFact(row, scope.owner));
}

/** Non-span facts already came from readVisibility. Keep one personal span
 * even if its message is absent. Correction checks require a usable session
 * hash whenever any personal span exists, before comparing message keys.
 * @param {Query} query @param {string} owner @param {string[]} ids */
export async function readReceiptSpanFacts(query, owner, ids) {
  const personal = `FROM core_suppression_facts WHERE user_id = $1 AND kind = 'rawSpan'
    AND body ->> 'namespace' IS NULL`;
  const { rows } = await query(`SELECT ${CORE_VISIBILITY_COLUMNS} ${personal}
    AND body ->> 'messageKey' IN (
      SELECT message_id FROM core_memory_receipts
      WHERE user_id = $1 AND memory_id = ANY($2::text[]) AND forgotten_at IS NULL
    )
    UNION
    (SELECT ${CORE_VISIBILITY_COLUMNS} ${personal} LIMIT 1)`, [owner, ids]);
  return rows.map(row => decodeCoreFact(row, owner));
}

export function visibilityFactsSql({
  textOnly = "false", legacyOnly = "false", limit = "NULL", allowPendingLegacy = "false", rawSpans = "false",
  hasSource = "false", namespace = "NULL", client = "NULL", sessionId = "NULL", rowEvidence = false, forgetOnly = false,
  brief = false, selected = false, vectors = true,
} = {}) {
  const forget = forgetOnly ? "\n      AND kind = 'text' AND origin = 'forget'" : "";
  const only = (/** @type {string} */ ids) => selected ? ` AND ${ids}` : "";
  const many = "(SELECT many FROM vectors)";
  const coreBody = brief
    ? `CASE WHEN ${many} AND kind = 'text' THEN body #- '{text,embedding}' #- '{text,shingles}' ELSE body END AS body`
    : rowEvidence ? "body || '{}'::jsonb AS body"
    : vectors ? "body"
    : "body #- '{text,embedding}' AS body";
  const coreHasVector = brief ? `embedding IS NOT NULL OR ${CORE_VECTOR}` : CORE_VECTOR;
  // Concatenation returns the stored body as is, read once for all the expressions over it.
  const liveFacts = `SELECT false AS legacy, false AS pending, ${coreColumns(coreBody)}${brief ? `, (${coreHasVector}) AS core_has_vector` : ""}
    FROM core_suppression_facts WHERE user_id = $1${only("fact_id = ANY($2::text[])")}
      AND (kind IN ('identity', 'text', 'session', 'window') OR (${rawSpans} AND kind = 'rawSpan'))
      AND (NOT ${textOnly} OR kind = 'text') AND NOT ${legacyOnly}${forget}
      AND (NOT ${hasSource} OR (
        kind IN ('session', 'window') AND (body ->> 'namespace') IS NOT DISTINCT FROM ${namespace}::text
        OR kind = 'session' AND body #>> '{session,client}' = ${client}::text AND (
          body #>> '{session,sessionId}' <> ${sessionId}::text OR body #>> '{session,sessionKeyHash}' IS NOT NULL
        )
      ))
  UNION ALL
  SELECT true, NOT COALESCE((SELECT ready FROM owner_state), false), id, NULL, NULL, NULL,
    jsonb_build_object('id', id, 'kind', kind, 'origin', origin, 'client', client, 'session_id', session_id,
      'subject_kind', CASE WHEN kind = 'session' THEN to_jsonb(suppressions) ->> 'subject_kind' END,
      'start_ms', floor(EXTRACT(EPOCH FROM window_start) * 1000),
      'end_ms', ceil(EXTRACT(EPOCH FROM window_end) * 1000),
      'text_hash', text_hash, 'text_hmac', text_hmac, 'key_id', key_id,
      'embedding', ${brief ? `CASE WHEN embedding IS NULL THEN NULL WHEN ${many} THEN 'true'::jsonb ELSE to_jsonb(embedding::text) END` : vectors ? "embedding::text" : "NULL::text"},
      'redaction_version', redaction_version, 'shingles', ${brief ? `CASE WHEN ${many} THEN NULL ELSE shingles END` : "shingles"}),
    ${CREATED_AT_US}::text, NULL, NULL, NULL, NULL${brief ? ", false" : ""}
    FROM suppressions WHERE user_id = $1${only("id = ANY($3::text[])")}
      AND (NOT ${textOnly} OR kind = 'text' OR (NOT ${allowPendingLegacy} AND NOT COALESCE((SELECT ready FROM owner_state), false)))
      AND ${LEGACY_LIVE}${forget} AND id <> ALL (ARRAY(${COVERED_BY_FACT}))
      AND (NOT ${hasSource} OR (
        kind IN ('session', 'window') AND ${namespace}::text IS NULL
        OR kind = 'session' AND client = ${client}::text AND session_id <> ${sessionId}::text
      ))
    LIMIT ${limit}`;
  const flags = () => evidence.map(([key, { when }]) => {
    const cond = brief && key === "needs_vector"
      ? `${TEXT_FACT} AND CASE WHEN legacy THEN (body->>'origin') IS DISTINCT FROM 'edit' AND ${present("body->'embedding'")} ELSE mode = 'full' AND core_has_vector END`
      : when;
    return `(${cond}) AS ${key}`;
  }).join(", ");
  // Both halves see the same statement snapshot while legacy writers are still active.
  if (!brief) return `WITH ${OWNER_STATE}
  ${rowEvidence ? `SELECT f.*, ${flags()}
    FROM (${liveFacts}) f` : liveFacts}`;
  return `WITH ${OWNER_STATE}, vectors AS (
    SELECT count(*) > ${MANY_VECTORS} AS many FROM (
      SELECT 1 FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text' AND embedding IS NOT NULL
      UNION ALL SELECT 1 FROM suppressions WHERE user_id = $1 AND kind = 'text' AND embedding IS NOT NULL
      LIMIT ${MANY_VECTORS + 1}) v
  )
  SELECT legacy, pending, fact_id, action_id, incarnation, epoch, created_at_us, kind, origin, mode, slot, ${flags()},
      many AS brief, body
    FROM (${liveFacts}) f CROSS JOIN vectors`;
}

/** @template {object} T @param {T} value @param {object} [keep] One array left unfrozen. @returns {T} */
function freezeFactTree(value, keep) {
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (child !== null && typeof child === "object" && child !== keep) freezeFactTree(child, keep);
  }
  return Object.freeze(value);
}

/** What somebody asks to be saved after a forget is new, unless it is the same text.
 * @param {any} stored @param {any} row */
function exemptLater(stored, row) {
  const { fact } = stored;
  return fact.kind !== "text" || fact.origin !== "forget" || fact.mode !== "full" || fact.explicitSaveExemptAfterUs !== undefined ? stored
    : { ...stored, fact: { ...fact, explicitSaveExemptAfterUs: String(row.created_at_us) } };
}

/** @param {any} row @param {string} owner @param {boolean} [rows] Decode for row checks only. @returns {VisibilityFact} */
function decodeVisibilityFact(row, owner, rows = false) {
  const stored = row.legacy ? {
    fact: legacyFact({ ...row.body, created_at_us: row.created_at_us, ...(row.brief && { embedding: null }) }, owner, rows),
    factId: row.fact_id, incarnation: "", epoch: 0n,
    createdAtMs: row.created_at_us === "Infinity" || row.created_at_us === "-Infinity"
      ? Number(row.created_at_us) : readCreatedAtMs(row.created_at_us),
    ...(rawOnlySession(row.body) && { rawOnly: true }),
  } : exemptLater(decodeStoredCoreFact(row, owner, rows), row);
  // Branch selection and prepared matching must use the same immutable evidence. Row checks
  // leave only the text embedding unfrozen: V8 boxes every element of a frozen double array,
  // which triples its size. No engine code writes to an embedding (a test guards this), and
  // these facts stay inside their unit of work: no port, public export or shared cache gets them.
  const embedding = rows && stored.fact.kind === "text" ? stored.fact.text.embedding ?? undefined : undefined;
  return freezeFactTree(stored, embedding);
}

/** @param {any[]} rows @param {boolean} allowPendingLegacy */
function checkPending(rows, allowPendingLegacy) {
  if (!allowPendingLegacy && rows.some(row => row.pending)) throw new CoreError("ineligible");
}

/** @param {any[]} rows @param {string} owner @param {boolean} [allowPendingLegacy] */
export function decodeVisibilityFacts(rows, owner, allowPendingLegacy = false) {
  checkPending(rows, allowPendingLegacy);
  return rows.map(row => decodeVisibilityFact(row, owner));
}

/** @type {VisibilityFactReader} */
function prepareVisibilityFact(row, owner) {
  const stored = decodeVisibilityFact(row, owner);
  return { stored, prepared: prepareTrustedRowMatchFact(stored) };
}

/** Readers whose facts may carry an unfrozen embedding: row checks only. The second set also takes brief facts. */
const rowReaders = new WeakSet(), briefReaders = new WeakSet();

/**
 * Opt-in for row-check decoding (see decodeVisibilityFact). Only engine modules import it; the package
 * index does not export it, so no caller of the public readVisibility can ask for unfrozen facts.
 */
export const ROW_CHECKS = Object.freeze({ rowChecks: true });
const BRIEF_ROW_CHECKS = Object.freeze({ rowChecks: true });

/**
 * The mode for the row checks of one transaction. Only a read-only one, which sees a single snapshot, may read brief
 * facts (see MANY_VECTORS). A write reads every fact whole.
 * @param {Tx} tx
 */
export const rowChecks = tx => tx.readOnly ? BRIEF_ROW_CHECKS : ROW_CHECKS;

/** @param {VisibilityFactReader} reader */
function rowReader(reader) {
  rowReaders.add(reader);
  return reader;
}

/** For row visibility checks that keep their facts inside the unit of work. */
export const prepareRowVisibilityFact = rowReader((row, owner) => {
  const stored = decodeVisibilityFact(row, owner, true);
  return { stored, prepared: prepareTrustedRowMatchFact(stored) };
});

/** Compare the driver JSON directly so large evidence lists need no serialization or copy.
 * @param {any} left @param {any} right @returns {boolean} */
function sameJson(left, right) {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index]));
  }
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}

/** @param {any} row @param {any} previous */
function sameFactProjection(row, previous) {
  return row.created_at_us === previous.created_at_us &&
    (row.legacy || (row.action_id === previous.action_id && row.incarnation === previous.incarnation &&
      row.epoch === previous.epoch && row.kind === previous.kind && row.origin === previous.origin &&
      row.mode === previous.mode && row.slot === previous.slot)) &&
    sameJson(row.body, previous.body);
}

/** @param {Tx} tx @param {Run} run @param {typeof ROW_CHECKS} [mode] Row checks only (see decodeVisibilityFact).
 * @returns {VisibilityFactReader} */
export function visibilityFactReader(tx, run, mode) {
  const rows = mode === ROW_CHECKS || mode === BRIEF_ROW_CHECKS;
  const context = saveVisibilityContext(tx);
  /** @type {VisibilityFactReader} */
  const reader = (row, owner) => {
    const key = JSON.stringify([owner, context?.keyId ?? null, row.legacy === true, row.fact_id, rows]);
    const versions = run.preparedVisibilityFacts.get(key);
    let value = versions?.find(previous => sameFactProjection(row, previous.row))?.value;
    if (!value) {
      value = rows ? prepareRowVisibilityFact(row, owner) : prepareVisibilityFact(row, owner);
      const entry = { row, value };
      if (versions) versions.unshift(entry);
      else run.preparedVisibilityFacts.set(key, [entry]);
    }
    context?.trustedFacts.add(value.stored.fact);
    return value;
  };
  if (mode === BRIEF_ROW_CHECKS) briefReaders.add(reader);
  return rows ? rowReader(reader) : reader;
}

const filteredVisibilityFactsSql = (/** @type {boolean} */ vectors) => visibilityFactsSql({
  textOnly: "$2::boolean", legacyOnly: "$3::boolean", limit: "$4", allowPendingLegacy: "$5::boolean",
  hasSource: "$6::boolean", namespace: "$7", client: "$8", sessionId: "$9", rawSpans: "$10::boolean", vectors,
});
const FACTS_SQL = filteredVisibilityFactsSql(true), VECTORLESS_FACTS_SQL = filteredVisibilityFactsSql(false);

/** @param {Query} query @param {string} owner @param {VisibilityFactOptions} [options] */
async function selectVisibilityFacts(query, owner, {
  textOnly = false, rawSpans = false, source, legacyOnly = false, allowPendingLegacy = false, limit, vectors = true,
} = {}) {
  const { rows } = await query(vectors ? FACTS_SQL : VECTORLESS_FACTS_SQL, [owner, textOnly, legacyOnly, limit ?? null,
    allowPendingLegacy, source !== undefined, source?.scope.namespace ?? null, source?.client ?? null,
    source?.sessionId ?? null, rawSpans]);
  checkPending(rows, allowPendingLegacy);
  return rows;
}

/** @param {Query} query @param {string} owner @param {VisibilityFactOptions} [options] */
export async function readVisibilityFacts(query, owner, options) {
  const rows = await selectVisibilityFacts(query, owner, options);
  return rows.map(row => decodeVisibilityFact(row, owner));
}

/** @param {Query} query @param {string} owner @param {VisibilityFactOptions} options
 * @param {VisibilityFactReader} readFact */
export async function readPreparedVisibilityFacts(query, owner, options, readFact) {
  const rows = await selectVisibilityFacts(query, owner, options);
  return rows.map(row => readFact(row, owner));
}

/** @param {readonly StoredFact[]} facts */
export function needsTextMarks(facts) {
  return facts.some(({ fact }) => fact.kind === "text" && fact.text.digests.some(d => d.alg === "sha256"));
}

export const textMarkFallback = { allDigests };

/** @param {MemoryEntry | CandidateEntry} entry @param {readonly StoredFact[]} facts @param {boolean} [needsSha] @returns {Promise<FactMatchRow>} */
export async function rowFactCandidate({ memory, digests, sourceKind, createdAtUs }, facts, needsSha) {
  const { scope, id, revision, text, textHash, embedding } = memory;
  /** @type {FactMatchRow} */
  const candidate = { type: "memory", scope, memoryId: id, revision, embedding: embedding?.vector, sourceKind, createdAtUs };
  if (facts.some(({ fact }) => fact.kind === "text")) {
    const aliases = text !== undefined && (needsSha ?? needsTextMarks(facts));
    const marks = aliases ? projectedTextMarks(memory) : undefined;
    if (marks != null) await unicodeIdentity();
    const sha = aliases ? decodeTextMarks(marks, revision) ?? await textMarkFallback.allDigests(text) : undefined;
    candidate.digests = digestAliases({ textHash, digests: digests ?? [] }, sha);
  }
  return candidate;
}

/** @param {FactMatchRow} row @param {readonly Pick<Receipt, "client" | "sessionId">[]} receipts
 * @param {FactMatchPolicy} policy @param {Pick<CandidateEntry["memory"], "source" | "createdAtMs" | "updatedAtMs" | "textHash">} legacySource */
export function createRowFactCheck(row, receipts, policy, legacySource) {
  const matches = prepareTrustedRowMatcher(row, policy);
  /** @type {ReturnType<typeof prepareTrustedRowMatcher>[]} */
  const sessionMatches = [];
  /** @type {ReturnType<typeof prepareTrustedRowMatcher>[]} */
  const windowMatches = [];

  /** @param {VisibilityFact} stored @param {PreparedRowMatchFact} matchFact */
  return function matchesRowFact(stored, matchFact) {
    const { fact } = stored;
    if (fact.kind === "text" && fact.legacyTextHash !== undefined) {
      if (fact.owner !== row.scope.owner || (fact.namespace ?? null) !== row.scope.namespace) return false;
      // The logical hash is a reversible projection of the hosted text_hash column.
      const physicalHit = typeof legacySource.textHash === "string" && storageHash(legacySource.textHash) === fact.legacyTextHash;
      if (physicalHit || fact.mode === "exact") return physicalHit;
    }
    if (fact.kind === "session") {
      if (stored.rawOnly) return false;
      const { client, sessionId } = legacySource.source;
      const sources = receipts.length || client == null || sessionId == null ? receipts : [{ client, sessionId }];
      return sources.some(({ client, sessionId }, index) => {
        const match = sessionMatches[index] ??= prepareTrustedRowMatcher({ ...row, source: { client, sessionId } }, policy);
        return match(matchFact) !== false;
      });
    }
    if (fact.kind !== "window") return matches(matchFact) !== false;
    // On receipt-backed memories, windows govern admission only.
    if (receipts.length) return false;
    const { source: { client, sessionId }, createdAtMs, updatedAtMs } = legacySource;
    return [createdAtMs, updatedAtMs].some((occurredAtMs, index) => {
      const match = windowMatches[index] ??=
        prepareTrustedRowMatcher({ ...row, source: { client: client ?? "", sessionId, occurredAtMs } }, policy);
      return match(matchFact) !== false;
    });
  };
}

/** @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey] */
export function rowVisibilityPolicy(hashSessionKey) {
  return { vectorSuppression: true, rowShingles: false, hashSessionKey };
}

/** @param {VisibilityFactsCache} cache @param {string} owner */
function factsEntry(cache, owner) {
  let entry = cache.get(owner);
  if (!entry) cache.set(owner, entry = {});
  return entry;
}

/** Keep what a read gives. Its failure does not stay: the next transaction of a job can succeed.
 * @template {"frozen" | "rows" | "brief"} Slot @param {VisibilityFactsEntry} entry @param {Slot} slot
 * @param {NonNullable<VisibilityFactsEntry[Slot]>} read */
function keepRead(entry, slot, read) {
  entry[slot] = read;
  read.catch(() => { delete entry[slot]; });
  return read;
}

/** @type {WeakMap<KeptFacts, Map<string, { known: string, facts: VisibilityFactsCache }>>} */
const keptFactsOf = new WeakMap();

/** For a host's own query function, which may run outside a transaction. There a connection pool can answer a statement it
 * knows from a cache. A job must not keep such an answer, so these statements ask for the time as well.
 * @param {Query} query @returns {Query} */
const uncached = query => (sql, values) => query(`SELECT * FROM (${sql}) answer WHERE clock_timestamp() IS NOT NULL`, values);

/** The host gets an empty object. The records stay in this module. @returns {KeptFacts} */
export function createKeptFacts() {
  return /** @type {any} */ (Object.freeze({}));
}

/** The facts kept for a job, if the current statement would read the same ones, and an empty cache if not. So they decide
 * what a new read would, also in a write and in a later transaction. Near-vector hits are never kept across transactions.
 * @param {KeptFacts} keptFacts @param {Query} query @param {string} owner */
export async function confirmedFacts(keptFacts, query, owner) {
  const { rows: [{ ready, reconciled, snapshot, versions }] } = await query(FACT_VERSIONS, [owner]);
  const known = JSON.stringify([ready, reconciled, versions]);
  let byOwner = keptFactsOf.get(keptFacts);
  if (!byOwner) keptFactsOf.set(keptFacts, byOwner = new Map());
  let kept = byOwner.get(owner);
  if (kept?.known !== known) byOwner.set(owner, kept = { known, facts: new Map() });
  return { facts: kept.facts, snapshot: snapshot === true };
}

/** @param {Query} query @param {string} owner @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey]
 * @param {VisibilityFactsCache} [cache] @param {VisibilityFactReader} [readFact]
 * @param {typeof ROW_CHECKS} [mode] Without readFact: decode for row checks only (see decodeVisibilityFact).
 * @param {KeptFacts} [keptFacts] Optional cross-transaction cache verified per snapshot; never holds `near`.
 * The package exports this function as is but not ROW_CHECKS or any row reader, so its public callers
 * always get frozen facts. */
export async function readVisibility(query, owner, hashSessionKey, cache, readFact, mode, keptFacts) {
  return readVisibilityInternal(query, owner, hashSessionKey, cache, readFact, mode, keptFacts);
}

/** @param {Query} query @param {string} owner @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey]
 * @param {VisibilityFactsCache} [cache] @param {VisibilityFactReader} [readFact]
 * @param {typeof ROW_CHECKS} [mode] @param {KeptFacts} [keptFacts] @param {VisibilityFactsCache} [verifiedFacts] */
async function readVisibilityInternal(query, owner, hashSessionKey, cache, readFact, mode, keptFacts, verifiedFacts) {
  // The reader decides whether facts may carry an unfrozen embedding; the cache keeps the two apart.
  const brief = readFact === undefined ? mode === BRIEF_ROW_CHECKS : briefReaders.has(readFact);
  const rowMode = brief || (readFact === undefined ? mode === ROW_CHECKS : rowReaders.has(readFact));
  const entry = cache && factsEntry(cache, owner);
  const slot = brief ? "brief" : rowMode ? "rows" : "frozen";
  const reader = readFact ?? (rowMode ? prepareRowVisibilityFact : prepareVisibilityFact);
  /** @param {{ brief?: boolean, selected?: boolean }} [options] @param {string[][]} ids */
  const load = async (options, ...ids) => prepareVisibilityFacts(
    (await query(visibilityFactsSql({ rowEvidence: true, ...options }), [owner, ...ids])).rows, owner, reader);
  let facts = entry?.[slot];
  if (facts === undefined) {
    if ((verifiedFacts || keptFacts) && (brief || rowMode) && readFact === undefined) {
      const verified = verifiedFacts ?? (await confirmedFacts(/** @type {KeptFacts} */ (keptFacts), uncached(query), owner)).facts;
      const keptEntry = factsEntry(verified, owner);
      facts = keptEntry[slot] ?? keepRead(keptEntry, slot, load({ brief }));
      if (entry) keepRead(entry, slot, facts);
    } else {
      facts = load({ brief });
      if (entry) keepRead(entry, slot, facts);
    }
  }
  const loaded = await facts;
  return visibilityForFacts(loaded, ids => readReceipts(query, owner, ids), hashSessionKey, async ids => {
    if (!ids.length) return new Set();
    const { rows } = await query(deniedMemorySourcesSql("$2::text[]"), [owner, ids]);
    return new Set(rows.map(({ memory_id }) => memory_id));
  }, readFact !== undefined, [...loaded.values()].some(({ brief }) => brief) ? {
    async near(ids) {
      const known = entry ? entry.near ??= new Map() : new Map();
      const unknown = ids.filter(id => !known.has(id));
      if (unknown.length) {
        const { rows } = await query(unknown.length === 1 ? NEAR_FACTS_STREAM : NEAR_FACTS, [owner, unknown]);
        // Only now: until the answer arrives, or after an error, nobody may take these memories for checked.
        for (const id of unknown) known.set(id, null);
        for (const { id, ...found } of rows) known.set(id, found);
      }
      return known;
    },
    facts: ids => load({ selected: true }, ...[false, true].map(legacy => ids.flatMap(id => id[0] === legacy ? [id[1]] : []))),
    whole: () => entry ? entry.rows ??= load() : load(),
  } : undefined);
}

/** Which rows are hidden, for a host that gets nothing but that answer. So no fact has to be frozen for it.
 * @param {Query} query @param {string} owner @param {readonly MemoryEntry[]} entries
 * @param {{ hashSessionKey?: FactMatchPolicy["hashSessionKey"], keptFacts?: KeptFacts }} [options] */
export async function checkRows(query, owner, entries, { hashSessionKey, keptFacts } = {}) {
  const ask = keptFacts ? uncached(query) : query;
  if (!entries.length) {
    const { rows: [state] } = await ask(PENDING_LEGACY_SQL, [owner]);
    if (state?.pending) throw new CoreError("ineligible");
    return [];
  }
  if (keptFacts) {
    const { facts: verified, snapshot } = await confirmedFacts(keptFacts, ask, owner);
    const visibility = await readVisibilityInternal(ask, owner, hashSessionKey, undefined, undefined,
      snapshot ? BRIEF_ROW_CHECKS : ROW_CHECKS, undefined, verified);
    return (await visibility.check(entries)).map(({ memory, hidden }) => ({ id: memory.id, hidden }));
  }
  const brief = (await query(ONE_SNAPSHOT)).rows[0].snapshot === true;
  const visibility = await readVisibilityInternal(ask, owner, hashSessionKey, undefined, undefined,
    brief ? BRIEF_ROW_CHECKS : ROW_CHECKS);
  return (await visibility.check(entries)).map(({ memory, hidden }) => ({ id: memory.id, hidden }));
}

/** @template {Pick<Receipt, "client" | "sessionId">} R
 * @param {any[]} rows @param {string} owner @param {(ids: string[]) => Promise<Map<string, R[]>>} loadReceipts
 * @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey]
 * @param {ReadonlySet<string>} [deniedMemoryIds] @param {VisibilityFactReader} [readFact] */
export function createVisibility(rows, owner, loadReceipts, hashSessionKey, deniedMemoryIds, readFact) {
  return visibilityForFacts(prepareVisibilityFacts(rows, owner, readFact), loadReceipts, hashSessionKey,
    deniedMemoryIds && (async () => deniedMemoryIds));
}

/** Build an exact hash/digest index for text facts without vectors so row checks stay O(digests) per memory.
 * @param {readonly VisibilityFact[]} facts @param {string} owner @returns {FactIndex} */
function indexNamespaceFacts(facts, owner) {
  /** @type {Map<string, number[]>} */
  const legacyHashes = new Map();
  /** @type {Map<string, DigestBucket>} */
  const byDomain = new Map();
  /** @type {number[]} */
  const other = [];
  for (let i = 0; i < facts.length; i++) {
    const { fact } = facts[i];
    if (fact.kind !== "text" || fact.text.embedding != null || fact.owner !== owner) {
      other.push(i);
      continue;
    }
    if (fact.legacyTextHash !== undefined) {
      let list = legacyHashes.get(fact.legacyTextHash);
      if (!list) legacyHashes.set(fact.legacyTextHash, list = []);
      list.push(i);
      if (fact.mode === "exact") continue;
    }
    const sig = [...new Set(fact.text.digests.map(d =>
      JSON.stringify([d.alg, d.keyId, d.label ?? null, d.label === undefined, d.pipeline, d.redactionVersion]),
    ))].sort().join("\0");
    let bucket = byDomain.get(sig);
    if (!bucket) byDomain.set(sig, bucket = { representative: i, byValue: new Map() });
    for (const d of fact.text.digests) {
      let list = bucket.byValue.get(d.value);
      if (!list) bucket.byValue.set(d.value, list = []);
      list.push(i);
    }
  }
  return { legacyHashes, buckets: [...byDomain.values()], other };
}

/** @param {any[]} rows @param {string} owner @param {VisibilityFactReader} [readFact] */
function prepareVisibilityFacts(rows, owner, readFact = prepareVisibilityFact) {
  checkPending(rows, false);
  /** @type {Map<Scope["namespace"], NamespaceFacts>} */
  const byNamespace = new Map();
  for (const row of rows) {
    const { stored, prepared } = readFact(row, owner);
    const ns = stored.fact.namespace ?? null;
    let selected = byNamespace.get(ns);
    if (!selected) byNamespace.set(ns, selected = { facts: [], prepared: [], evidence: new Set(), needsSha: false, brief: row.brief === true });
    selected.facts.push(stored);
    selected.prepared.push(prepared);
    for (const [key] of evidence) {
      if (row[key]) selected.evidence.add(key);
    }
    if (stored.fact.kind === "text" && stored.fact.mode === "full" && stored.fact.text.embedding) selected.evidence.add("needs_vector");
  }
  for (const selected of byNamespace.values()) {
    selected.needsSha = needsTextMarks(selected.facts);
    if (selected.facts.length > 16) selected.index = indexNamespaceFacts(selected.facts, owner);
  }
  return byNamespace;
}

/** Reads what brief facts leave out: the facts near these memories, some facts whole, and all of them whole.
 * @typedef {{ near: (ids: string[]) => Promise<ReadonlyMap<string, NearFacts | null>>,
 *   facts: (ids: NearFacts["facts"]) => VisibilityFactsPromise, whole: () => VisibilityFactsPromise }} LeftOut */

/** @template {Pick<Receipt, "client" | "sessionId">} R
 * @param {Map<Scope["namespace"], NamespaceFacts>} byNamespace
 * @param {(ids: string[]) => Promise<Map<string, R[]>>} loadReceipts
 * @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey]
 * @param {(ids: string[]) => Promise<ReadonlySet<string>>} [loadDeniedMemoryIds]
 * @param {boolean} [trustedIncoming] The write port copies candidates before matching.
 * @param {LeftOut} [leftOut] Given with brief facts. Only the row checks below may use those: for anything else, what
 *   they leave out would look like evidence that does not match. */
function visibilityForFacts(byNamespace, loadReceipts, hashSessionKey, loadDeniedMemoryIds, trustedIncoming = false, leftOut) {
  const policy = rowVisibilityPolicy(hashSessionKey);
  const capture = /** @type {const} */ ({ ...policy, mode: "capture" });
  const explicitSave = /** @type {const} */ ({ ...policy, mode: "explicitSave" });

  /** @param {FactMatchIncoming} candidate @param {import("../../core/src/privacy/fact-match.mjs").IncomingFactMatchPolicy} rules */
  function incomingCheck(candidate, rules) {
    const match = trustedIncoming ? prepareTrustedIncomingMatcher(candidate, rules) : undefined;
    return (/** @type {StoredFact} */ stored, /** @type {PreparedRowMatchFact} */ prepared) =>
      (match ? match(prepared) : factBlocksIncoming(stored, candidate, rules)) !== false;
  }

  function refuseBrief() {
    if (leftOut) throw new CoreError("internal_error");
  }

  /** @param {readonly Scope["namespace"][]} namespaces */
  function selectedFacts(namespaces) {
    refuseBrief();
    return namespaces.flatMap(namespace => byNamespace.get(namespace)?.facts ?? []);
  }

  /** Every fact of these namespaces with all its evidence, also after a brief read.
   * @param {readonly Scope["namespace"][]} namespaces */
  async function wholeFacts(namespaces) {
    const whole = leftOut ? await leftOut.whole() : byNamespace;
    return namespaces.flatMap(namespace => whole.get(namespace)?.facts ?? []);
  }

  /** @param {readonly Scope["namespace"][]} namespaces */
  function identityFacts(namespaces) {
    return namespaces.flatMap(namespace => byNamespace.get(namespace)?.facts ?? [])
      .flatMap(({ fact }) => fact.kind === "identity" ? [fact] : []);
  }

  /** @param {readonly Scope["namespace"][]} namespaces */
  const hasVectors = namespaces => namespaces.some(namespace => byNamespace.get(namespace)?.evidence.has("needs_vector"));
  /** @param {readonly Scope["namespace"][]} namespaces */
  const needsMarks = namespaces => namespaces.some(namespace => byNamespace.get(namespace)?.needsSha === true);

  /** @param {readonly Scope["namespace"][]} namespaces @param {{exact?: boolean, distance?: boolean, skipEmbedding?: boolean, textMarks?: boolean}} [options] */
  function candidateColumns(namespaces, { exact, distance, skipEmbedding, textMarks = false } = {}) {
    const projections = new Set(namespaces.flatMap(namespace => [...(byNamespace.get(namespace)?.evidence ?? [])]));
    if (skipEmbedding || leftOut) projections.delete("needs_vector");
    if (!skipEmbedding && distance) projections.add("needs_vector");
    const columns = [MATCH_COLUMNS];
    if (exact && !projections.has("needs_digests")) columns.push(`${TEXT_HASH} AS logical_hash`);
    for (const [key, { columns: required }] of evidence) {
      if (projections.has(key)) columns.push(...Object.entries(required).map(([name, sql]) => `${sql} AS ${name}`));
    }
    if (textMarks && projections.has("needs_text")) columns.push("core_text_marks AS core_text_marks");
    return columns.join(", ");
  }

  /** @param {MemoryEntry | CandidateEntry} entry @param {readonly R[]} evidence @param {typeof byNamespace} [groups] */
  async function hides(entry, evidence, groups = byNamespace) {
    const selected = groups.get(entry.memory.scope.namespace);
    if (!selected) return false;
    const { facts, prepared, index } = selected;
    const candidate = await rowFactCandidate(entry, facts, selected.needsSha);
    const matches = createRowFactCheck(candidate, evidence, policy, entry.memory);
    if (!index || policy.rowShingles !== false) {
      return facts.some((stored, i) => matches(stored, prepared[i]));
    }
    for (const i of index.other) {
      if (matches(facts[i], prepared[i])) return true;
    }
    if (index.legacyHashes.size && typeof entry.memory.textHash === "string") {
      const hits = index.legacyHashes.get(storageHash(entry.memory.textHash));
      if (hits) {
        for (const i of hits) if (matches(facts[i], prepared[i])) return true;
      }
    }
    if (index.buckets.length) {
      const digests = candidate.digests;
      for (const bucket of index.buckets) {
        if (matches(facts[bucket.representative], prepared[bucket.representative])) return true;
        if (digests) {
          for (const d of digests) {
            const hits = bucket.byValue.get(d.value);
            if (hits) {
              for (const i of hits) if (matches(facts[i], prepared[i])) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /** Compare vectors for brief facts. The database picks the facts near each memory, and the matcher decides with them.
   * @template {MemoryEntry | CandidateEntry} T @param {(T & { evidence: R[], hidden: boolean })[]} checked @param {LeftOut} source */
  async function hideNear(checked, source) {
    const open = checked.filter(entry => !entry.hidden && hasVectors([entry.memory.scope.namespace]));
    if (!open.length) return;
    const near = await source.near(open.map(({ memory }) => memory.id));
    const compared = new Set();
    while (true) {
      /** @type {Map<string, NearFacts["facts"][number]>} */
      const batch = new Map();
      const waiting = open.filter(entry => {
        const keys = entry.hidden ? [] : (near.get(entry.memory.id)?.facts ?? []).flatMap(id => {
          const key = JSON.stringify(id);
          if (compared.has(key)) return [];
          if (batch.size < FACT_BATCH) batch.set(key, id);
          return [key];
        });
        return keys.some(key => batch.has(key));
      });
      if (!waiting.length) return;
      const groups = await source.facts([...batch.values()]);
      for (const entry of waiting) {
        const vector = entry.memory.embedding?.vector ?? JSON.parse(/** @type {NearFacts} */ (near.get(entry.memory.id)).embedding);
        entry.hidden = await hides(/** @type {CandidateEntry} */ ({ ...entry, memory: { ...entry.memory, embedding: { vector } } }), entry.evidence, groups);
      }
      for (const key of batch.keys()) compared.add(key);
    }
  }

  /** @template {MemoryEntry | CandidateEntry} T @param {readonly T[]} entries @param {boolean} [includeReceipts]
   * @param {ReadonlySet<string>} [projectedDenials] @param {boolean} [vectors] False when the caller's statement compares them. */
  async function check(entries, includeReceipts = false, projectedDenials, vectors = true) {
    const ids = entries.filter(({ memory }) => includeReceipts ||
      byNamespace.get(memory.scope.namespace)?.facts.some(usesSource)).map(({ memory }) => memory.id);
    const receipts = await loadReceipts(ids);
    const denied = projectedDenials ?? await loadDeniedMemoryIds?.(entries.map(({ memory }) => memory.id));
    const checked = await Promise.all(entries.map(async (entry) => {
      const evidence = receipts.get(entry.memory.id) ?? [];
      return { ...entry, evidence, hidden: denied?.has(entry.memory.id) === true || await hides(entry, evidence) };
    }));
    if (leftOut && vectors) await hideNear(checked, leftOut);
    return checked;
  }

  /** @param {Scope} scope @param {DuplicateQuery} incoming @param {"hash" | "full"} mode
   * @param {FactMatchIncoming["sourceMemory"]} sourceMemory */
  function blocks(scope, incoming, mode, sourceMemory) {
    refuseBrief();
    const passages = [{ digests: digestAliases(incoming), embedding: incoming.embedding }];
    const selected = byNamespace.get(scope.namespace);
    const matches = incomingCheck({ scope, passages, sourceMemory }, mode === "hash" ? explicitSave : capture);
    return selected?.facts.some((stored, index) => stored.fact.kind === "text" &&
      matches(stored, selected.prepared[index])) ?? false;
  }

  /** @param {Scope} scope @param {Pick<SourceRef, "client" | "sessionId">} source
   * @param {boolean} [edit] The write edits a visible memory from this conversation. */
  function blocksSession(scope, { client, sessionId }, edit = false) {
    refuseBrief();
    if (client === null || sessionId === null) return false;
    const selected = byNamespace.get(scope.namespace);
    const matches = incomingCheck({ scope, passages: [], session: { client, sessionId } }, capture);
    return selected?.facts.some((stored, index) => stored.fact.kind === "session" && !(edit && stored.rawOnly) &&
      matches(stored, selected.prepared[index])) ?? false;
  }

  /** @param {ReadonlySet<StoredFact>} facts @returns {{ candidateColumns: typeof candidateColumns, check: typeof check }} */
  function restrictTo(facts) {
    refuseBrief();
    const selected = new Map([...byNamespace].map(([namespace, group]) => [namespace, {
      ...group,
      index: undefined,
      facts: group.facts.filter(fact => facts.has(fact)),
      prepared: group.prepared.filter((_, index) => facts.has(group.facts[index])),
    }]));
    return visibilityForFacts(selected, loadReceipts, hashSessionKey);
  }

  return { check, blocks, blocksSession, candidateColumns, selectedFacts, restrictTo, wholeFacts, identityFacts, hasVectors, needsMarks };
}
