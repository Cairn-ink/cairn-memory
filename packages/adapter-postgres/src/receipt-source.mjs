import { visibleRawCorrection } from "../../core/src/service/raw-correction-verdict.mjs";
import { decodePostgresCorrectionHistory, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { cachedMaskVerdict, maskDigest } from "./regroup-mask-cache.mjs";
import { CoreError } from "../../core/src/index.mjs";
import { cleanContent, receiptExcerpt } from "../../core/src/privacy/text.mjs";
import { filterSources, hasRawFence } from "./capture-source.mjs";
import { FORGOTTEN_RECEIPT, forgottenReceiptAtAddress, readReceipts } from "./memory-rows.mjs";
import { readRawSpanFacts, readVisibilityFacts } from "./memory-visibility.mjs";
import { rawSpanFilter } from "./raw-import.mjs";
import { visiblePostgresRawCorrections } from "./raw-read.mjs";
import { conversationSessionBatch, conversationSessions } from "./raw-session.mjs";
import { createRetainedReceiptVerdict } from "./raw-visibility.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Receipt, Scope } from "../../core/src/ports/common.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { Proof, Signer } from "./capture-source.mjs" */
/** @import { VisibilityFactReader } from "./memory-visibility.mjs" */
/** @typedef {import("./driver.mjs").Connection["query"]} Query */

/** @import { StoredFact } from "../../core/src/index.mjs" */
/** @typedef {Awaited<ReturnType<typeof import("./memory-visibility.mjs").readVisibility>>} Visibility */
/** @typedef {import("./raw-visibility.mjs").RawReadOptions["fingerprintKeys"]} Keys */
/** @typedef {{ cache: import("./regroup-mask-cache.mjs").RegroupMaskCache, context: string }} Prepared */
/** @typedef {{ rows: any[], spans: StoredFact[], texts: StoredFact[], rawFacts: StoredFact[], lineage: boolean,
 *   prepared?: Prepared, memoryId: string, original: boolean }} ReceiptEvidence */

/**
 * @param {Query} query @param {Scope} scope @param {Receipt} receipt
 * @param {Signer | undefined} signer @param {CaptureOptions["hashSessionKey"]} hashSessionKey
 * @param {readonly CaptureMessage[]} [admitted]
 * @param {{times: (number | null)[], proofs: Proof[]}} [lease]
 * @param {VisibilityFactReader} [readFact]
 * @param {boolean} [retained] The address already passed the stored receipt delivery check.
 * @param {Keys} [fingerprintKeys] @param {ReceiptEvidence} [batch]
 */
export async function assertReceiptSource(query, scope, receipt, signer, hashSessionKey, admitted = [], lease, readFact, retained = false,
  fingerprintKeys, batch) {
  const { client, sessionId, messageId, role } = receipt;
  const source = { scope, client, sessionId };
  if (!batch && await hasRawFence(query, source)) throw new CoreError("lineage_fenced");
  const messages = admitted.filter(message => message.id === messageId && message.role === role && message.content !== "");
  const sessions = batch ? [] : await conversationSessions(query, scope, source);
  const params = [scope.owner, sessions.map(session => session.client), sessionId, messageId];
  const address = "user_id = $1 AND client = ANY($2::text[]) AND session_id = $3 AND message_id = $4";
  const { rows: tombstones } = batch ? { rows: [] } : await query(FORGOTTEN_RECEIPT, [...params, client]);
  if (tombstones.length) throw new CoreError("suppressed");
  if (scope.namespace === null) {
    const { rows } = batch ?? await query(`SELECT ${retained ? "id, " : ""}client, role, content,
      floor(EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_at_ms
      FROM raw_messages WHERE ${address}`, params);
    const facts = batch?.spans ?? (rows.length ? await readRawSpanFacts(query, scope, messageId) : []);
    const excerptFacts = batch?.texts ?? (retained
      ? (await readVisibilityFacts(query, scope.owner, { textOnly: true })).filter(({ fact }) => fact.namespace == null)
      : []);
    const excerptVerdict = excerptFacts.length ? createRetainedReceiptVerdict(scope, excerptFacts,
      { hashSessionKey, fingerprintKeys }) : undefined;
    // An address with no archived turn has no text to compare against marked facts.
    if (!rows.length && excerptVerdict?.hasMaskedFacts) throw new CoreError("suppressed");
    /** @type {ReturnType<typeof createRetainedReceiptVerdict> | undefined} */
    let rawVerdict;
    for (const row of rows) {
      const occurredAtMs = row.occurred_at_ms === null ? null : Number(row.occurred_at_ms);
      if (row.role !== role || !row.content || (occurredAtMs !== null && !Number.isSafeInteger(occurredAtMs))) {
        throw new CoreError("suppressed");
      }
      const message = { id: messageId, role, occurredAtMs, content: row.content };
      const spanBlocked = rawSpanFilter(facts, { ...source, client: row.client }, hashSessionKey);
      // The receipt cites the stored message regardless of the excerpt it carries.
      if (spanBlocked(message, row.content.length)) throw new CoreError("suppressed");
      if (retained) {
        const original = { client: row.client, sessionId, messageId, role, occurredAtMs, content: row.content,
          ref: { type: /** @type {const} */ ("raw"), id: row.id, namespace: null } };
        async function checkText() {
          if (excerptVerdict && !await excerptVerdict.visible({ ...original, content: receiptExcerpt(cleanContent(row.content)) })) return false;
          if (excerptVerdict?.hasMaskedFacts && !await excerptVerdict.visible(original)) return false;
          /** @type {boolean | undefined} */
          let originalVisible;
          /** @param {Parameters<typeof visibleRawCorrection>[0]} candidate */
          async function visible(candidate) {
            if (!rawVerdict) {
              const rawFacts = batch ? batch.rawFacts :
                (await readVisibilityFacts(query, scope.owner, { rawSpans: true })).filter(({ fact }) => fact.namespace == null);
              rawVerdict = createRetainedReceiptVerdict(scope, rawFacts, { hashSessionKey, fingerprintKeys });
            }
            originalVisible ??= await rawVerdict.visible(original);
            return originalVisible && await rawVerdict.visible(candidate);
          }
          if (batch) {
            if (!row.steps.length && !row.applied) return true;
            const history = await decodePostgresCorrectionHistory(row, original);
            return Boolean(await visibleRawCorrection(original, history, visible));
          }
          return (await visiblePostgresRawCorrections(query, scope.owner, [original], { visible })).length > 0;
        }
        // Bind the writer's cached text work to this exact receipt, Raw version, facts and key ring.
        // Span, fence, withdrawal and lineage checks still run against the transaction snapshot.
        const prepared = batch?.prepared;
        const clear = prepared ? await cachedMaskVerdict(prepared.cache, scope.owner,
          maskDigest(["receipt", prepared.context, batch?.original, batch?.memoryId, receipt, original, row.steps, row.applied,
            row.applied_version, row.original_digests]), async () => await checkText() ? "clear" : "masked") === "clear"
          : await checkText();
        if (!clear) throw new CoreError("suppressed");
      }
      messages.push(message);
    }
  }
  if (batch && !batch.lineage) return;
  const times = [...messages.map(message => message.occurredAtMs), ...(lease?.times ?? [])];
  if (!times.length && retained) times.push(receipt.occurredAtMs);
  if (!times.length) throw new CoreError("suppressed");
  const proofs = signer ? await signer(source, messages) : [];
  await filterSources(query, source, times, proofs && [...proofs, ...(lease?.proofs ?? [])],
    "assert", signer, hashSessionKey, false, messages, readFact);
}

/** @param {Query} query @param {Scope} scope @param {Receipt} receipt @param {Signer | undefined} signer
 * @param {CaptureOptions["hashSessionKey"]} hashSessionKey @param {VisibilityFactReader | undefined} readFact
 * @param {Keys} [fingerprintKeys] @param {ReceiptEvidence} [batch] */
export async function retainedReceiptVisible(query, scope, receipt, signer, hashSessionKey, readFact, fingerprintKeys, batch) {
  try {
    await assertReceiptSource(query, scope, receipt, signer, hashSessionKey, undefined, undefined, readFact, true, fingerprintKeys, batch);
    return true;
  } catch (error) {
    if (error instanceof CoreError && ["suppressed", "lineage_fenced", "raw_lineage_unavailable"].includes(error.code)) return false;
    throw error;
  }
}

// filterSources can follow different numbers of aliases and legacy pages per receipt.
// Run each round of the same parameterized SELECT as one lateral join. Only the
// adapter's fixed SQL is expanded. Values remain bound, including JSON proofs.
/** @param {Query} query @param {unknown[][]} inputs @param {string} sql */
async function lineageRound(query, inputs, sql) {
  // Keep invariant parameters (owner, limits, mode flags) as ordinary bind values.
  // A shared session typically needs only one lookup, regardless of receipt count.
  /** @type {unknown[]} */
  const constants = [];
  /** @type {string[]} */
  const fields = [];
  const bindings = inputs[0].map((value, i) => {
    if (inputs.every(input => input[i] === value)) return "$" + (1 + constants.push(value));
    fields.push(`p${i} ${typeof value === "boolean" ? "boolean" : "text"}`);
    return "batch.p" + i;
  });
  if (!fields.length) {
    const { rows } = await query(sql, inputs[0]);
    return inputs.map(() => rows);
  }
  const params = inputs.map((values, position) =>
    Object.fromEntries([["position", position], ...values.map((value, i) => ["p" + i, value])]));
  const statement = sql.replace(/\$(\d+)/gu, (_, n) => bindings[Number(n) - 1]);
  const { rows } = await query(`SELECT batch.position, result.* FROM
    jsonb_to_recordset($1::jsonb) AS batch(position integer, ${fields.join(", ")})
    CROSS JOIN LATERAL (${statement}) result`, [JSON.stringify(params), ...constants]);
  /** @type {any[][]} */
  const groups = inputs.map(() => []);
  for (const { position, ...row } of rows) groups[position].push(row);
  return groups;
}

/** @template T @param {Query} query @param {number} size @param {(query: Query, index: number) => Promise<T>} check */
async function batchLineage(query, size, check) {
  /** @typedef {{ values: unknown[], resolve: (result: Awaited<ReturnType<Query>>) => void, reject: (error: unknown) => void }} Request */
  /** @type {Map<string, Request[]>} */
  const pending = new Map();
  let active = size;
  let waiting = 0;
  async function flush() {
    if (!waiting || active !== waiting) return;
    const rounds = [...pending];
    pending.clear();
    waiting = 0;
    for (const [sql, requests] of rounds) {
      try {
        const groups = await lineageRound(query, requests.map(r => r.values), sql);
        requests.forEach((r, i) => r.resolve({ command: "SELECT", rows: groups[i] }));
      } catch (error) {
        for (const r of requests) r.reject(error);
      }
    }
  }
  /** @type {Query} */
  const batched = (sql, values = []) => new Promise((resolve, reject) => {
    const requests = pending.get(sql) ?? [];
    requests.push({ values, resolve, reject });
    pending.set(sql, requests);
    waiting++;
    void flush();
  });
  return Promise.all(Array.from({ length: size }, (_, i) => check(batched, i).finally(() => {
    active--;
    void flush();
  })));
}

const archived = selectPostgresCorrectionHistory(`SELECT r.id, r.user_id, r.client, r.session_id, r.message_id,
    r.role, r.content, floor(EXTRACT(EPOCH FROM r.occurred_at) * 1000)::text AS occurred_at_ms
  FROM raw_messages r JOIN (
    SELECT DISTINCT unnest(clients) AS client, session_id, message_id
    FROM jsonb_to_recordset($2::jsonb) AS a(clients text[], session_id text, message_id text)
  ) requested USING (client, session_id, message_id)
  WHERE r.user_id = $1 AND $3::boolean`);

// Keep an address row even when no turn is archived. A marked fact needs archived text.
const sourcePage = `SELECT a.position, r.*,
    EXISTS (SELECT 1 FROM capture_raw_fences f WHERE f.user_id = $1 AND f.client = ANY(a.clients)
      AND f.session_id = a.session_id) AS fenced,
    EXISTS (${forgottenReceiptAtAddress("a")}) OR EXISTS (SELECT 1 FROM core_memory_receipts f
      WHERE f.user_id = $1 AND f.forgotten_at IS NOT NULL AND f.client = ANY(a.clients)
        AND f.session_id = a.session_id AND f.message_id = a.message_id) AS withdrawn
  FROM (SELECT $1::text AS user_id, input.* FROM jsonb_to_recordset($2::jsonb)
    AS input(position int, client text, clients text[], session_id text, message_id text)) a
  LEFT JOIN (${archived}) r ON r.session_id = a.session_id AND r.message_id = a.message_id
    AND r.client = ANY(a.clients)`;

/** @param {Query} query @param {Scope} scope @param {string[]} ids @param {Visibility} visibility
 * @param {{ signer?: Signer, hashSessionKey?: CaptureOptions["hashSessionKey"], fingerprintKeys?: Keys,
 *   regroup?: boolean, prepared?: Prepared }} options */
export async function retainedReceipts(query, scope, ids, visibility, options) {
  const { signer, hashSessionKey, fingerprintKeys, regroup, prepared } = options;
  const receipts = await readReceipts(query, scope.owner, ids, undefined, !visibility.checkReceipts);
  /** @type {Set<string>} */
  const hidden = new Set();
  /** @type {Set<string>} */
  const originalHidden = new Set();
  if (!visibility.checkReceipts || !receipts.size) return { receipts, hidden, originalHidden };
  const entries = [...receipts].flatMap(([memoryId, list]) => list.map(receipt => ({ memoryId, receipt })));
  const personal = scope.namespace === null;
  const facts = visibility.selectedFacts([null]);
  const texts = facts.filter(({ fact }) => fact.kind === "text");
  const plain = texts.filter(({ fact }) => fact.kind === "text" && fact.text.maskedSpans === undefined);
  const spans = personal && visibility.spans ? (await readVisibilityFacts(query, scope.owner, { rawSpans: true }))
    .filter(({ fact }) => fact.kind === "rawSpan" && fact.namespace == null) : [];
  const rawFacts = [...facts, ...spans];
  const originalFacts = [...plain, ...spans];
  receipts.clear();
  for (let start = 0; start < entries.length; start += 512) {
    const page = entries.slice(start, start + 512);
    const aliases = await conversationSessionBatch(query, scope, page.map(entry => entry.receipt));
    const addresses = page.map(({ receipt: { client, sessionId, messageId } }, position) => ({
      position, client, clients: aliases[position]?.clients ?? [], session_id: sessionId, message_id: messageId,
    }));
    const { rows } = await query(sourcePage, [scope.owner, JSON.stringify(addresses), personal]);
    /** @type {any[][]} */
    const sources = page.map(() => []);
    const denied = new Set();
    for (const row of rows) {
      if (row.withdrawn || (personal && row.fenced)) denied.add(row.position);
      if (personal && row.id !== null) sources[row.position].push(row);
    }
    /** @param {Query} run @param {number} index */
    async function check(run, index) {
      const { memoryId, receipt } = page[index];
      if (!aliases[index]) return false;
      const evidence = { memoryId, rows: sources[index], texts, rawFacts, lineage: visibility.lineage, original: false, prepared,
        spans: spans.filter(({ fact }) => fact.kind === "rawSpan" && fact.messageKey === receipt.messageId) };
      // Only original text and span suppression remove an otherwise eligible member from the decision basis.
      if (regroup && (spans.length || plain.length) && !await retainedReceiptVisible(run, scope, receipt,
        signer, hashSessionKey, undefined, fingerprintKeys, { ...evidence, texts: plain, rawFacts: originalFacts, original: true, lineage: false })) {
        originalHidden.add(memoryId);
        return false;
      }
      if (denied.has(index)) return false;
      if (regroup && !visibility.lineage && texts.length === plain.length && (plain.length || spans.length)) return true;
      return retainedReceiptVisible(run, scope, receipt, signer, hashSessionKey, undefined, fingerprintKeys, evidence);
    }
    const visible = visibility.lineage ? await batchLineage(query, page.length, check)
      : await Promise.all(page.map((_, i) => check(query, i)));
    page.forEach(({ memoryId, receipt }, i) => {
      if (!visible[i]) hidden.add(memoryId);
      else {
        const kept = receipts.get(memoryId) ?? [];
        kept.push(receipt);
        receipts.set(memoryId, kept);
      }
    });
  }
  return { receipts, hidden, originalHidden };
}
