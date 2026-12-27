import { CoreError, validateSuppressionFact } from "../../core/src/index.mjs";
import { prepareTrustedIncomingMatcher } from "../../core/src/privacy/fact-match.mjs";
import { finishedReceiptMessages } from "./capture-finish.mjs";
import { copyMessages } from "./capture-input.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { copyReceipts, inputText } from "./memory-input.mjs";
import { readReceipts, selectVisibilityMemory } from "./memory-rows.mjs";
import {
  createRowFactCheck, needsTextMarks, readPreparedVisibilityFacts, rowFactCandidate, rowVisibilityPolicy, usesSource, visibilityFactReader,
} from "./memory-visibility.mjs";
import { assertReceiptSource } from "./receipt-source.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { FactMatchPolicy, StoredFact, TextFact } from "../../core/src/index.mjs" */
/** @import { Scope, Tx } from "../../core/src/ports/index.d.ts" */
/** @import { PassageFingerprint, SuppressionStore } from "../../core/src/ports/privacy.d.ts" */
/** @import { Connection } from "./driver.mjs" */
/** @import { VisibilityFactReader } from "./memory-visibility.mjs" */

const MAX_FACTS = 4096;
const MAX_POSITIONS = 16384;
const MAX_COMPARISONS = 262144;
const STORABLE = /^[^\u0000\uD800-\uDFFF]+$/u;
const overFactCap = Symbol("over suppression fact cap");

const factColumns = (/** @type {string} */ body) => `f.fact_id, f.action_id, f.kind, f.origin, f.mode, ${body}, f.slot,
  f.incarnation, f.epoch::text, trunc(EXTRACT(EPOCH FROM f.created_at) * 1000000)::text AS created_at_us`;
const FACT_SCOPE = `f.user_id = $1 AND (f.body ->> 'namespace') COLLATE "C" IS NOT DISTINCT FROM $2`;

// Only a canonical singleton SHA exact fact can be pruned, and only when every
// passage has SHA evidence. Full, mixed, keyed, and inconsistent projections
// still reach core, without their vectors: a snapshot is compared with texts only.
// Check the body against the lookup row before ruling it out.
const SNAPSHOT_FACTS = `WITH hits AS (
    SELECT DISTINCT fact_id FROM core_fact_digests
    WHERE user_id = $1 AND value = ANY($6::text[])
  )
  SELECT ${factColumns("f.body #- '{text,embedding}' AS body")} FROM core_suppression_facts f
  LEFT JOIN hits USING (fact_id)
  WHERE ${FACT_SCOPE} AND (
    ($3 AND f.kind = 'session') OR ($4 AND f.kind = 'window') OR
    ($5 AND f.kind = 'text' AND (
      $6::text[] IS NULL OR hits.fact_id IS NOT NULL OR f.mode IS DISTINCT FROM 'exact' OR
      NOT EXISTS (
        SELECT 1 FROM core_fact_digests d
        WHERE d.user_id = f.user_id AND d.fact_id = f.fact_id AND d.alg = 'sha256'
          AND d.key_id IS NULL AND d.label = d.pipeline
          AND f.body -> 'text' = jsonb_build_object('digests', jsonb_build_array(jsonb_build_object(
            'alg', d.alg, 'value', d.value, 'pipeline', d.pipeline,
            'redactionVersion', d.redaction_version, 'keyId', d.key_id)))
          AND f.body - 'text' - 'namespace' = jsonb_build_object('kind', f.kind, 'origin', f.origin, 'mode', f.mode)
          AND (f.body -> 'namespace' IS NULL OR jsonb_typeof(f.body -> 'namespace') IN ('null', 'string'))
          AND f.slot IN (
            $7 || to_json(d.value)::text || ']],null]',
            $7 || to_json(d.value)::text || ',null,' || to_json(d.label)::text || ',' ||
              to_json(d.pipeline)::text || ',' || d.redaction_version::text || ']],null]')
      )
    ))
  )
  ORDER BY f.epoch LIMIT ${MAX_FACTS + 1}`;

const TARGET_FACTS = `SELECT ${factColumns("f.body")} FROM core_suppression_facts f
  WHERE ${FACT_SCOPE} AND (
    (f.kind = 'identity' AND (f.body ->> 'memoryId') COLLATE "C" = $3)
    OR ($4 AND f.kind IN ('text', 'session', 'window'))
  )
  ORDER BY f.epoch LIMIT ${MAX_FACTS + 1}`;

/** @returns {never} */
function ineligible() {
  throw new CoreError("ineligible");
}

/** @param {unknown} value @param {number} [max] @returns {value is string} */
function validString(value, max = 512) {
  return typeof value === "string" && value.length <= max && STORABLE.test(value);
}

/** @param {unknown} object @param {PropertyKey} key */
function field(object, key) {
  if (object === null || typeof object !== "object") ineligible();
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor && !Object.hasOwn(descriptor, "value")) ineligible();
  return descriptor?.value;
}

/** @template T @param {unknown} value @param {(value: any) => T} copy @param {number} [max] */
function copyList(value, copy, max = MAX_POSITIONS) {
  const length = field(value, "length");
  if (!Array.isArray(value) || !Number.isSafeInteger(length) || length < 0 || length > max) ineligible();
  return Array.from({ length }, (_, index) => copy(field(value, index)));
}

/** @param {unknown} value @returns {PassageFingerprint} */
function copyPassage(value) {
  const digests = copyList(field(value, "digests"), (digest) => ({
    alg: field(digest, "alg"), value: field(digest, "value"), keyId: field(digest, "keyId"),
    pipeline: field(digest, "pipeline"), redactionVersion: field(digest, "redactionVersion"), label: field(digest, "label"),
  }), 128);
  const shingleList = field(value, "shingles");
  const shingles = shingleList == null ? null : copyList(shingleList, copyShingle);
  const keyId = field(value, "keyId") ?? null;
  const retained = field(value, "retainedShingles");
  const retainedShingles = retained === undefined ? undefined : copyList(retained, (entry) => {
    const keyId = field(entry, "keyId");
    if (!validString(keyId, 64)) ineligible();
    return { keyId, shingles: copyList(field(entry, "shingles"), copyShingle) };
  });
  validateSuppressionFact({
    owner: "validation", actionId: "validation", kind: "text", mode: "full", origin: "forget",
    text: { digests, shingles, keyId },
  });
  return { digests, shingles, keyId, retainedShingles };
}

/** @param {unknown} item */
function copyShingle(item) {
  if (typeof item !== "string" || item.length > 64 || !/^[0-9a-f]+$/u.test(item)) ineligible();
  return item;
}

/** @param {Parameters<SuppressionStore["snapshot"]>[2]} candidates */
function copyCandidates(candidates) {
  const client = field(candidates, "client");
  const sessionId = field(candidates, "sessionId");
  if ((client !== undefined && !validString(client, 128)) ||
      (sessionId !== undefined && !validString(sessionId))) ineligible();
  const times = field(candidates, "occurredAtMs");
  const occurredAtMs = times === undefined ? [] : copyList(times, (value) => {
    if (value !== null && !Number.isSafeInteger(value)) ineligible();
    return /** @type {number | null} */ (value);
  });
  const evidence = field(candidates, "passages");
  const passages = evidence === undefined ? undefined : copyList(evidence, copyPassage, 4096);
  const otherMarks = field(candidates, "otherMarks");
  if (passages && otherMarks !== undefined) passages.push(...copyList(otherMarks, copyPassage, 4096));
  return { client, sessionId, occurredAtMs, passages, edit: field(candidates, "edit") === true };
}

/** @param {Tx} tx @param {Scope} scope @param {boolean} allowNonNullNamespace @param {boolean} [snapshot] */
function readScope(tx, scope, allowNonNullNamespace, snapshot = false) {
  const run = requireLiveRun(tx);
  let owner;
  let namespace;
  try {
    owner = field(scope, "owner");
    namespace = field(scope, "namespace");
  } catch {
    ineligible();
  }
  if (owner !== tx.owner) throw new CoreError("internal_error");
  if (namespace !== null && (!allowNonNullNamespace || !validString(namespace))) {
    // The ports are configured independently. Share the snapshot's scope
    // decision with the deny-only write on this transaction.
    if (snapshot) (run.importDenialIneligibleNamespaces ??= new Set()).add(namespace);
    ineligible();
  }
  return { owner: tx.owner, namespace };
}

/** @param {any[]} rows @param {Scope} scope @param {VisibilityFactReader} readFact */
function decodeFacts(rows, scope, readFact) {
  if (rows.length > MAX_FACTS) throw overFactCap;
  return rows.map((row) => {
    const entry = readFact(row, scope.owner);
    if ((entry.stored.fact.namespace ?? null) !== scope.namespace) ineligible();
    return entry;
  });
}

/** @param {Connection["query"]} query @param {Scope} scope @param {VisibilityFactReader} readFact
 * @param {{ textOnly?: boolean, vectors?: boolean }} [options] */
async function legacyFacts(query, scope, readFact, { textOnly = false, vectors = true } = {}) {
  const facts = await readPreparedVisibilityFacts(query, scope.owner, { legacyOnly: true, textOnly, vectors, limit: MAX_FACTS + 1 }, readFact);
  if (facts.length > MAX_FACTS) throw overFactCap;
  return scope.namespace === null ? facts : [];
}

/** @param {Pick<FactMatchPolicy, "hashSessionKey" | "vectorSuppression"> & {textMarks?: boolean, allowNonNullNamespace?: boolean, lineageSecret?: string}} options */
export function createSuppressionReads({ textMarks = false, hashSessionKey, allowNonNullNamespace = false, lineageSecret }) {
  const policy = rowVisibilityPolicy(hashSessionKey);
  const capture = /** @type {const} */ ({ hashSessionKey, mode: "capture" });
  const captureProofs = lineageSecret === undefined ? undefined : createCaptureProofs(lineageSecret);

  /** @type {NonNullable<SuppressionStore["hasMarkedTextFacts"]>} */
  async function hasMarkedTextFacts(tx, scope) {
    const { owner, namespace } = readScope(tx, scope, allowNonNullNamespace);
    return runOperation(tx, async query => {
      const { rows } = await query(`SELECT 1 FROM core_suppression_facts f
        WHERE ${FACT_SCOPE} AND f.kind = 'text' AND (f.body -> 'text') ? 'maskedSpans' LIMIT 1`, [owner, namespace]);
      return rows.length !== 0;
    });
  }

  /** @type {SuppressionStore["snapshot"]} */
  async function snapshot(tx, scope, candidates) {
    const scoped = readScope(tx, scope, allowNonNullNamespace, true);
    let copy;
    try {
      copy = copyCandidates(candidates);
    } catch {
      ineligible();
    }
    const { client, sessionId, occurredAtMs, passages, edit } = copy;
    let digestValues = null;
    if (passages?.length && passages.every(({ digests }) =>
      digests.some(({ alg, label }) => alg === "sha256" && label === undefined))) {
      const values = new Set(passages.flatMap(({ digests }) => digests.map(({ value }) => value)));
      if (values.size <= MAX_POSITIONS) digestValues = [...values];
    }
    const slotPrefix = JSON.stringify([scoped.namespace, "text", "exact"]).slice(0, -1) + ',[["sha256",';
    const session = client !== undefined && sessionId !== undefined ? { client, sessionId } : undefined;
    const messageSession = client === undefined ? undefined : { client, sessionId: sessionId ?? "" };
    const textOnly = session === undefined && occurredAtMs.length === 0;
    const emptyRetry = textOnly && client === undefined && sessionId === undefined && passages === undefined;
    const result = await runOperation(tx, async (query, run) => {
      try {
        // A text-only retry does not spend its fact budget on legacy windows or sessions.
        const readFact = visibilityFactReader(tx, run);
        // The host's rows come first: a row can be left out because of its core fact, so that has to be read afterwards.
        const legacy = await legacyFacts(query, scoped, readFact, { textOnly, vectors: false });
        const { rows } = await query(SNAPSHOT_FACTS, [
          scoped.owner, scoped.namespace, session !== undefined, occurredAtMs.length > 0,
          passages?.length !== 0, digestValues, slotPrefix,
        ]);
        const facts = [...decodeFacts(rows, scoped, readFact), ...legacy];
        if (facts.length > MAX_FACTS) throw overFactCap;
        const windows = facts.filter(({ stored }) => stored.fact.kind === "window");
        const texts = facts.filter(({ stored }) => stored.fact.kind === "text");
        if (windows.length * occurredAtMs.length + texts.length * (passages?.length ?? 0) > MAX_COMPARISONS) return null;
        const matchesSession = prepareTrustedIncomingMatcher({ scope: scoped, passages: [], session }, capture);
        const blockedSession = session !== undefined && facts.some(({ stored, prepared }) =>
          stored.fact.kind === "session" && !(edit && stored.rawOnly) && matchesSession(prepared) !== false);
        const blockedMessages = [];
        for (const [position, time] of occurredAtMs.entries()) {
          const matchesTime = prepareTrustedIncomingMatcher(
            { scope: scoped, passages: [], session: messageSession, occurredAtMs: time }, capture);
          if (windows.some(({ prepared }) => matchesTime(prepared) !== false)) {
            blockedMessages.push(position);
          }
        }
        // Core decides containment at capture and write time. Keep the full evidence
        // for every scoped full fact, including facts decoded from hosted rows.
        const matchesText = prepareTrustedIncomingMatcher({ scope: scoped, passages: passages ?? [] }, capture);
        const projected = passages === undefined ? texts : passages.length === 0 ? [] :
          texts.filter(({ stored, prepared }) => (stored.fact.kind === "text" && stored.fact.mode === "full") ||
            matchesText(prepared) !== false);
        return { blockedSession, blockedMessages, passages: /** @type {StoredFact<TextFact>[]} */ (projected.map(({ stored }) => stored)) };
      } catch (error) {
        // SQL errors still invalidate the transaction. Logical refusals leave
        // it available for the import's text-only snapshot and denial write.
        if (run.statementFailure) throw run.statementFailure;
        // The empty retry may waive the volume cap. A different failure in
        // that retry leaves no eligible text snapshot to fall back from.
        if (emptyRetry && error !== overFactCap) (run.importDenialIneligibleNamespaces ??= new Set()).add(scoped.namespace);
        return null;
      }
    });
    return result ?? ineligible();
  }

  /** @type {NonNullable<SuppressionStore["receiptWithheld"]>} */
  async function receiptWithheld(tx, scope, input, admitted) {
    const scoped = readScope(tx, scope, allowNonNullNamespace);
    const [receipt] = copyReceipts([input]);
    const excerpt = inputText(input.excerpt);
    const supplied = admitted === undefined ? undefined : copyMessages([admitted]);
    if (supplied?.some(message => message.id !== receipt.messageId || message.role !== receipt.role || !message.content)) {
      return true;
    }
    return runOperation(tx, async (query, run) => {
      try {
        // The transaction-local outbox can supply proof only while Raw would accept it.
        const messages = supplied ?? await finishedReceiptMessages(query, tx, scoped, receipt, excerpt);
        await assertReceiptSource(query, scoped, receipt, captureProofs, hashSessionKey, messages,
          undefined, visibilityFactReader(tx, run));
        return false;
      } catch (error) {
        if (error instanceof CoreError &&
            (error.code === "suppressed" || error.code === "lineage_fenced" || error.code === "raw_lineage_unavailable")) {
          return true;
        }
        throw error;
      }
    });
  }

  /** @type {SuppressionStore["factsFor"]} */
  async function factsFor(tx, scope, target) {
    let scoped;
    let memoryId;
    try {
      scoped = readScope(tx, scope, allowNonNullNamespace);
      memoryId = field(target, "memoryId");
    } catch (error) {
      if (error instanceof CoreError && error.code === "internal_error") throw error;
      return "ineligible";
    }
    if (!validString(memoryId)) return "ineligible";
    return runOperation(tx, async (query, run) => {
      // PostgreSQL statement failures poison the transaction via runOperation.
      // Classification errors return the port's ineligible result.
      try {
        const readFact = visibilityFactReader(tx, run);
        const legacy = await legacyFacts(query, scoped, readFact);
        const namespace = scoped.namespace === null ? null : JSON.stringify(scoped.namespace);
        // TARGET_FACTS depends on row existence. Probe SHA demand without decoding
        // unrelated facts or changing classification for a missing target.
        const marks = textMarks && (needsTextMarks(legacy.map(({ stored }) => stored)) ||
          (await query(`SELECT 1 FROM core_suppression_facts f WHERE ${FACT_SCOPE} AND f.kind = 'text'
            AND jsonb_path_exists(f.body, '$.text.digests[*] ? (@.alg == "sha256")') LIMIT 1`,
          [scoped.owner, scoped.namespace])).rows.length > 0);
        const entry = await selectVisibilityMemory(query, scoped.owner, namespace, memoryId, marks);
        const { rows } = await query(TARGET_FACTS, [scoped.owner, scoped.namespace, memoryId, entry !== null]);
        const entries = decodeFacts(rows, scoped, readFact);
        if (entry) entries.push(...legacy);
        const facts = entries.map(({ stored }) => stored);
        if (!entry) return facts;
        if (facts.length > MAX_FACTS) ineligible();
        if (!facts.length) return facts;
        const row = await rowFactCandidate(entry, facts);
        const receipts = facts.some(usesSource)
          ? (await readReceipts(query, scoped.owner, [memoryId], MAX_POSITIONS + 1)).get(memoryId) ?? []
          : [];
        if (receipts.length > MAX_POSITIONS || receipts.length * facts.length > MAX_COMPARISONS) ineligible();
        const matches = createRowFactCheck(row, receipts, policy, entry.memory);
        return entries.filter(({ stored, prepared }) => matches(stored, prepared)).map(({ stored }) => stored);
      } catch {
        return "ineligible";
      }
    });
  }

  return { hasMarkedTextFacts, snapshot, receiptWithheld, factsFor };
}
