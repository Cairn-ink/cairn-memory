import { createCapturePreparation, createWithheldMarker } from "../../core/src/privacy/capture-denials.mjs";
import { CoreError, isErrorCode } from "../../core/src/index.mjs";
import { copyFinishItems, finishMemories, readIndexRevision, refreshFinishRevisions, trackFinish } from "./capture-finish.mjs";
import {
  clockMs, copyKey, copyMessages, copyPositions, copyScope, decodeOutboxMessages, hostedTime, identifier, jsonbSource, pgText, readFailure,
  readInput, readLease, readSelection, readToken,
} from "./capture-input.mjs";
import { pauseLockedWrite } from "./capture-lock.mjs";
import { createCaptureProofs, filterSources, hasRawFence } from "./capture-source.mjs";
import { hostCaptureEffects } from "./host-write-context.mjs";
import { copyReceipts, guardOwner, inputText, namespaceKey } from "./memory-input.mjs";
import { advanceIndex, canonicalReceiptId, decodeReceipts, FORGOTTEN_MESSAGE_IDS, memoryReceiptsSql,
  sourceAddressClientPredicates } from "./memory-rows.mjs";
import { createPostgresMemoryStore } from "./memory-store.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";
import { denyForgottenSources, forgottenSourceFilter, readArchivedSources } from "./raw-purge.mjs";
import { conversationSessions } from "./raw-session.mjs";
import { assertReceiptSource } from "./receipt-source.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { CaptureClaim, CaptureFinish, CaptureKey, FinishResult, SourceFilter } from "../../core/src/ports/capture.d.ts" */
/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Receipt } from "../../core/src/ports/common.d.ts" */
/** @import { Tx } from "../../core/src/ports/unit-of-work.d.ts" */
/** @import { CaptureOptions } from "./capture.d.mts" */
/** @import { Run } from "./uow.mjs" */
/** @import { Connection } from "./driver.mjs" */
/** @typedef {Required<CaptureClaim> & SourceFilter & Required<CaptureFinish>} CapturePorts */
/** @typedef {Connection["query"]} Query */
/** @typedef {{
 *   session_id: string, status: string, core_namespace: string | null, core_payload_digest: string | null,
 *   core_admitted: boolean | null, core_failure_code: string | null, core_result: FinishResult | null,
 *   legacy_failed: boolean, raw_archive_from: number | null,
 *   core_lease_expires_at_ms: string | null, core_lease_sources: {
 *     times: (number | null)[], proofs: Awaited<ReturnType<ReturnType<typeof createCaptureProofs>>>,
 *     roles?: CaptureMessage["role"][],
 *     unmatchableIdPositions?: number[]
 *   } | null
 * }} CaptureRow */

const IDENTITY = "user_id = $1 AND client = $2 AND event_id = $3";
const TOKEN = "user_id = $1 AND core_lease_token = $2";
// A failed attempt leaves the hosted event queued. Only its ingest job records the failure.
const LEGACY_FAILED = `core_payload_digest IS NULL AND status <> 'completed' AND EXISTS (
  SELECT 1 FROM jobs j WHERE j.user_id = capture_events.user_id AND j.kind = 'ingest' AND j.status = 'failed'
    AND j.capture_id = CASE WHEN capture_events.client = 'mcp'
      THEN '["mcp",' || to_json(capture_events.event_id)::text || ']'
      ELSE capture_events.client || ':' || capture_events.event_id END
)`;
const SELECT_EVENT = `SELECT session_id, status, raw_archive_from, core_namespace, core_payload_digest, core_admitted,
    core_failure_code, core_result, core_lease_expires_at_ms::text, core_lease_sources, ${LEGACY_FAILED} AS legacy_failed
  FROM capture_events WHERE ${IDENTITY}`;
const LOAD = `SELECT core_failure_code, raw_request, core_payload_digest, core_outbox_metadata FROM capture_events
  WHERE ${IDENTITY} AND session_id = $4 AND core_namespace IS NOT DISTINCT FROM $5 AND core_admitted`;
const LOCK_LEASE_SOURCE = `SELECT session_id, core_namespace, core_payload_digest, core_admitted,
    core_lease_token, core_lease_expires_at_ms::text, core_lease_sources, raw_request, core_outbox_metadata
  FROM capture_events WHERE ${IDENTITY} FOR UPDATE`;
const STATUS = `SELECT core_failure_code,
    CASE WHEN status = 'completed' THEN 2
      WHEN core_failure_code IS NOT NULL OR (${LEGACY_FAILED}) THEN 1 ELSE 0 END AS status_rank
  FROM capture_events
  WHERE user_id = $1 AND event_id = $2 AND core_namespace IS NOT DISTINCT FROM $3
    AND (core_admitted OR core_payload_digest IS NULL) AND ($4::text IS NULL OR client = $4)
  ORDER BY status_rank, arrival_order
  LIMIT 1`;
const INSERT_EVENT = `INSERT INTO capture_events
    (user_id, client, event_id, session_id, core_namespace, core_payload_digest, received_at,
     raw_request, core_admitted, core_outbox_metadata)
  VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), $7::jsonb, $8, $9::jsonb)
  ON CONFLICT (user_id, client, event_id) DO NOTHING RETURNING 1`;
const SET_LEASE = `UPDATE capture_events SET core_lease_token = $4, core_lease_expires_at_ms = $5,
    core_lease_sources = $6::jsonb, core_dispatched = false WHERE ${IDENTITY}`;
const WAS_ABANDONED = `SELECT 1 FROM capture_events WHERE user_id = $1 AND core_abandoned_tokens IS NOT NULL
  AND core_abandoned_tokens @> ARRAY[$2::uuid] LIMIT 1`;
const RETIRE_LEASE = `core_lease_token = NULL, core_lease_expires_at_ms = NULL,
    core_lease_sources = NULL, core_dispatched = false,
    core_abandoned_tokens = CASE WHEN core_lease_token IS NOT NULL
      THEN array_append(core_abandoned_tokens, core_lease_token) ELSE core_abandoned_tokens END`;
const ABANDON = `UPDATE capture_events SET ${RETIRE_LEASE}, core_failure_code = $3 WHERE ${TOKEN}`;
const TERMINATE_DIRECT_CLAIMS = `UPDATE capture_events SET ${RETIRE_LEASE}, core_failure_code = 'stale_admission'
  WHERE user_id = $1 AND client = $2 AND session_id = $3 AND core_admitted IS FALSE
    AND core_payload_digest IS NOT NULL AND status = 'pending' AND raw_archive_from IS NULL
    AND core_failure_code IS NULL RETURNING 1`;
const COMPLETE = `UPDATE capture_events SET status = 'completed', memory_count = GREATEST(memory_count, $3),
    core_result = $4::jsonb, core_lease_token = NULL, core_lease_expires_at_ms = NULL,
    core_lease_sources = NULL, core_dispatched = false, core_failure_code = NULL
  WHERE ${TOKEN} AND status = 'pending' RETURNING client, event_id`;

/** @param {Pick<CaptureKey, "scope" | "client" | "eventId">} key */
function identity({ scope, client, eventId }) {
  return [scope.owner, client, eventId];
}

/** @param {CaptureKey} key */
function selectionIdentity(key) {
  return JSON.stringify([...identity(key), key.scope.namespace, key.sessionId, key.payloadDigest]);
}

/** @param {Pick<CaptureRow, "core_payload_digest" | "session_id">} row @param {CaptureKey} key */
function assertSameEvent(row, key) {
  if (row.core_payload_digest !== key.payloadDigest || row.session_id !== key.sessionId) {
    throw new CoreError("event_payload_conflict");
  }
}

/** @param {CaptureRow} row @param {CaptureKey} key */
function storedRetry(row, key) {
  // Hosted completion records the ledger status without a Core result.
  if (row.status === "completed" && row.core_result === null) return /** @type {const} */ ({ status: "duplicate" });
  if (row.core_payload_digest === null) {
    const acknowledged = row.status === "completed" || (row.status === "queued" && row.legacy_failed);
    return /** @type {const} */ ({ status: acknowledged ? "duplicate" : "processing" });
  }
  assertSameEvent(row, key);
  if (row.status === "completed" && row.core_result !== null) {
    return /** @type {const} */ ({ status: "rawReplay", result: row.core_result });
  }
  // Both writers start at pending. A persisted raw archive cut identifies work the hosted consumer has planned.
  if (row.status === "queued" || (row.status === "pending" && row.raw_archive_from !== null)) {
    return /** @type {const} */ ({ status: "processing" });
  }
}

/** @param {Pick<CaptureRow, "core_lease_expires_at_ms">} row @param {bigint} now */
function hasLiveLease(row, now) {
  return row.core_lease_expires_at_ms !== null && now < BigInt(row.core_lease_expires_at_ms);
}

/** @param {Query} query @param {string} owner @param {{client: string, sessionId: string}} source */
export async function terminateDirectClaims(query, owner, { client, sessionId }) {
  const { rows } = await query(TERMINATE_DIRECT_CLAIMS, [owner, client, sessionId]);
  return rows.length > 0;
}

/** @param {Query} query @param {Pick<CaptureKey, "scope" | "client" | "sessionId">} key
 * @param {CaptureMessage[]} batch */
export async function blankForgottenMessages(query, { scope, client, sessionId }, batch) {
  const ids = batch.map(({ id }) => id).filter(pgText);
  const { rows } = await query(FORGOTTEN_MESSAGE_IDS, [scope.owner, client, sessionId, ids]);
  const forgotten = new Set(rows.map(({ message_id }) => message_id));
  for (const message of batch) {
    if (forgotten.has(message.id)) message.content = "";
  }
}

/** A missing domain is a retryable configuration problem, never evidence about a source.
 * @param {readonly import("../../core/src/index.mjs").TextFact[]} facts
 * @param {readonly import("../../core/src/privacy/fingerprint.mjs").FingerprintKey[]} keys */
function requireForgetSigners(facts, keys) {
  const ids = new Set(keys.filter(key => key?.signingKey).map(key => key.id));
  for (const fact of facts) {
    if (fact.text.digests.some(d => d.keyId !== null && !ids.has(d.keyId)) ||
        (fact.mode === "full" && !!fact.text.shingles?.length && !ids.has(fact.text.keyId ?? ""))) {
      throw Object.assign(new CoreError("fingerprint_unavailable"), { detail: "missing_forget_signer" });
    }
  }
}

const preparations = createCapturePreparation();
const withheld = createWithheldMarker();

/** @param {object} token @param {CaptureKey} key @param {CaptureMessage[]} batch
 * @param {Parameters<typeof preparations.restore>[3]} snapshot */
export function preparedArchive(token, key, batch, snapshot) {
  return preparations.restore(token, key, batch, snapshot);
}

/** @param {Query} query @param {CaptureKey} key @param {CaptureOptions["fingerprintKeys"]} fingerprintKeys */
async function captureForgetFilter(query, { scope }, fingerprintKeys) {
  const facts = await readVisibilityFacts(query, scope.owner, { textOnly: true });
  const texts = facts.flatMap(({ fact }) => fact.kind === "text" && fact.origin === "forget" &&
    (fact.namespace ?? null) === scope.namespace ? [fact] : []);
  if (!texts.length) return;
  const keyed = texts.some(fact => fact.text.digests.some(digest => digest.keyId !== null) ||
    (fact.mode === "full" && !!fact.text.shingles?.length));
  let keys;
  try {
    keys = keyed ? (await fingerprintKeys?.(scope.owner) ?? []).map(entry => {
      const { id, signingKey } = "key" in entry ? entry.key : entry;
      return { id, signingKey };
    }) : [];
  } catch {
    throw new CoreError("fingerprint_unavailable");
  }
  requireForgetSigners(texts, keys);
  const denies = forgottenSourceFilter(scope, facts, { throwOnKeyFailure: true, fingerprintKeys: () => keys });
  if (!denies) throw new CoreError("internal_error");
  return { denies, facts: texts, keys };
}

/** @param {Tx} tx @param {Query} query @param {Run} run @param {CaptureKey} key
 * @param {CaptureMessage[]} batch @param {NonNullable<Awaited<ReturnType<typeof captureForgetFilter>>>} snapshot
 * @param {object} [preparation] */
async function denyAdmissionSources(tx, query, run, key, batch, snapshot, preparation) {
  const { denies } = snapshot;
  const marker = withheld.take(tx, key, batch);
  const prepared = marker && !marker.verified ? undefined :
    await preparations.restore(preparation, key, marker?.copies ?? batch, snapshot);
  const copies = batch.filter(({ content }, index) => content !== "" || marker?.marked.has(index));
  if (!copies.length) return;
  // Use the private post-scrub snapshot, before wire IDs and times were substituted.
  const { scope, client, sessionId } = key;
  const ids = [...new Set(copies.map(({ id }) => id).filter(id => id && pgText(id)))];
  const winners = await readArchivedSources(query, key, ids);
  const blocked = new Set();
  for (const [index, { id: messageId, content, occurredAtMs }] of batch.entries()) {
    const marked = marker?.marked.has(index);
    if (!content && !marked) continue;
    const original = marked && marker ? marker.copies[index].content : content;
    const hidden = prepared ? prepared.has(index) : await denies({ client, sessionId, messageId, content: original, occurredAtMs });
    if (hidden && !winners.has(messageId)) blocked.add(identifier(messageId));
  }
  for (const [id, row] of winners) if (await denies(row)) blocked.add(id);
  const sources = Array.from(blocked, messageId => ({ client, sessionId, messageId }));
  if (await denyForgottenSources(query, scope, sources)) {
    await advanceIndex(query, scope.owner, run);
    await refreshFinishRevisions(tx, query);
  }
}

/** An amendment from a capture must cite a non-empty slot of that capture's stored outbox in the same session,
 * with no durable denial on the address and no Raw deletion fence on the session.
 * @param {Query} query @param {CaptureKey} capture @param {{client: string, sessionId: string, messageId: string} | null} source */
export async function amendmentSourceDenied(query, capture, source) {
  if (!source || source.client !== capture.client || source.sessionId !== capture.sessionId) return true;
  const { rows: [row] } = await query(`SELECT session_id, core_namespace, core_admitted, raw_request, core_outbox_metadata
    FROM capture_events WHERE ${IDENTITY}`, [capture.scope.owner, capture.client, capture.eventId]);
  if (!row || row.session_id !== capture.sessionId || (row.core_namespace ?? null) !== (capture.scope.namespace ?? null)) return true;
  // A missing or unreadable outbox slot is no evidence: refuse.
  let slots = null;
  try { slots = row.core_admitted ? decodeOutboxMessages(row.raw_request, row.core_outbox_metadata) : null; } catch { return true; }
  if (!slots?.some(message => message?.id === source.messageId && typeof message.content === "string" &&
      message.content !== "")) return true;
  const session = { scope: capture.scope, client: capture.client, sessionId: capture.sessionId };
  return (await deniedAddresses(query, session, [source.messageId])).size > 0 || await hasRawFence(query, session);
}

/** What a capture finished in a transaction may still write: its lease's message IDs and its unchanged,
 * non-empty messages.
 * @typedef {{session: string, leaseIds: ReadonlySet<string>, messages: ReadonlyArray<Pick<CaptureMessage, "id" | "role" | "content">>}} CaptureSources */
/** @type {WeakMap<Tx, Map<string, CaptureSources>>} */
const boundSources = new WeakMap();

/** @param {{scope: Scope, client: string, eventId: string}} key */
function captureEventKey({ scope, client, eventId }) {
  return JSON.stringify([scope.owner, scope.namespace, client, eventId]);
}

/** A Raw message for a capture finished in this transaction must be one of its lease's unchanged, non-empty messages.
 * @param {Tx} tx @param {{scope: Scope, client: string, eventId: string}} key
 * @param {ReadonlyArray<Pick<CaptureMessage, "id" | "role" | "content">>} messages */
export function assertCaptureRaw(tx, key, messages) {
  const bound = boundSources.get(tx)?.get(captureEventKey(key));
  if (bound && messages.some(message => !bound.messages.some(({ id, role, content }) =>
    id === message.id && role === message.role && content === message.content))) throw new CoreError("suppressed");
}

/** A card or sentence source that names a message of a capture finished in this transaction must be one of
 * its lease's unchanged, non-empty messages.
 * @param {Tx} tx @param {ReadonlyArray<{client: string, sessionId: string, messageId: string} | null | undefined>} sources */
export function assertCaptureCardSources(tx, sources) {
  for (const bound of boundSources.get(tx)?.values() ?? []) {
    for (const source of sources) {
      if (source && JSON.stringify([source.client, source.sessionId]) === bound.session && bound.leaseIds.has(source.messageId) &&
          !bound.messages.some(({ id }) => id === source.messageId)) throw new CoreError("suppressed");
    }
  }
}

/** @param {Query} query @param {Pick<CaptureKey, "scope" | "client" | "sessionId">} source @param {string[]} ids */
async function deniedAddresses(query, { scope, client, sessionId }, ids) {
  const { rows } = await query(`SELECT message_id FROM public.core_forgotten_sources d
    WHERE d.user_id = $1 AND d.session_id = $3 AND d.message_id = ANY($4::text[])
      AND d.core_namespace IS NOT DISTINCT FROM $5 AND (${deniedClients})`,
  [scope.owner, client, sessionId, ids, namespaceKey(scope.namespace, true)]);
  return new Set(rows.map(row => row.message_id));
}

const deniedClients = sourceAddressClientPredicates("d.client", "$2::text", "$3::text").join(" OR ");

/** @param {Tx} tx @param {Run} run @param {CaptureOptions["fingerprintKeys"]} fingerprintKeys
 * @param {Query} query @param {CaptureKey} key @param {boolean} fenced @param {CaptureMessage[]} [batch] @param {object} [preparation]
 * @returns {Promise<CaptureRow | null | undefined>} Null when a fence refuses a new event.
 */
async function reserveEvent(tx, run, fingerprintKeys, query, key, fenced, batch, preparation) {
  const params = identity(key);
  const select = SELECT_EVENT + " FOR UPDATE";
  const { rows: [existing] } = await query(select, params);
  if (existing) return existing;
  if (fenced) return null;
  if (batch && batch.length > 24) throw new CoreError("invalid_input");
  // Keep the caller's digest for redelivery and scrub the copied outbox before persisting it.
  if (batch?.length) await blankForgottenMessages(query, key, batch);
  const { raw, metadata } = encodeRequest(key, batch ?? []);
  // A direct claim also reserves an event. Refuse an unwired ring before either insert.
  const snapshot = await captureForgetFilter(query, key, fingerprintKeys);
  const { rows } = await query(INSERT_EVENT, [
    ...params, key.sessionId, key.scope.namespace, key.payloadDigest, raw, batch !== undefined, metadata,
  ]);
  if (rows.length) {
    if (batch && snapshot) await denyAdmissionSources(tx, query, run, key, batch, snapshot, preparation);
    return undefined;
  }
  // The existing ledger can also be written by the hosted producer.
  const { rows: [concurrent] } = await query(select, params);
  if (!concurrent) throw new CoreError("storage_busy");
  return concurrent;
}

/** @param {Query} query @param {string} owner @param {string} token @param {() => number} now @param {string} [columns] */
async function requireLiveToken(query, owner, token, now, columns = "") {
  const { rows: [row] } = await query(`SELECT core_lease_expires_at_ms::text, core_dispatched
    ${columns}
    FROM capture_events WHERE ${TOKEN} FOR UPDATE`, [owner, token]);
  if (!row) throw new CoreError("stale_admission");
  const nowMs = now();
  if (!hasLiveLease(row, clockMs(nowMs))) throw new CoreError("stale_admission");
  return { row, nowMs };
}

/** @param {CaptureOptions} options @returns {CapturePorts} */
export function createPostgresCapturePorts(options) {
  const { now = Date.now, lineageSecret, fingerprintKeys, hashSessionKey, textMarks, nearDuplicate, allowNonNullNamespace } = options ?? {};
  const captureProofs = createCaptureProofs(lineageSecret);
  const memories = createPostgresMemoryStore({ textMarks, nearDuplicate, allowNonNullNamespace, hashSessionKey });
  /** @type {WeakMap<Tx, Map<string, { lease: string, positions: Set<number> }>>} */
  const selections = new WeakMap();
  // Only the opaque handle travels by identity. The writer validates it
  // against its private copies of the complete event, facts and ring.
  /** @type {WeakMap<readonly CaptureMessage[], object>} */
  const byBatch = new WeakMap();

  return {
    prepareAtClaim: true,
    bindSourceCopies: withheld.bind,

    async retainedReceiptIds(tx, scope, memoryId, receipts) {
      guardOwner(tx, scope);
      const namespace = namespaceKey(scope.namespace, allowNonNullNamespace);
      const id = inputText(memoryId);
      const incoming = copyReceipts(receipts);
      return runOperation(tx, async query => {
        const { rows } = await query(memoryReceiptsSql(`ARRAY(SELECT id FROM memories WHERE user_id = $1
          AND core_namespace IS NOT DISTINCT FROM $2 AND id = $3)`, undefined, true), [tx.owner, namespace, id]);
        // The hosted receipt table has a composite key and does not store excerpts.
        /** @param {Receipt} receipt */
        const address = ({ client, sessionId, messageId, role, occurredAtMs }) =>
          JSON.stringify([client, sessionId, messageId, role, occurredAtMs]);
        const retained = new Set((decodeReceipts(rows).get(id) ?? []).map(address));
        return Promise.all(incoming.map(receipt => retained.has(address(receipt))
          ? canonicalReceiptId(tx.owner, namespace, id, receipt) : null));
      });
    },

    async claim(tx, key, messages, options) {
      return pauseLockedWrite(tx, () => {
        const copy = copyKey(tx, key);
        const batch = copyMessages(messages);
        const leaseMs = readLease(options);
        return async (query, run) => {
          const fenced = await hasRawFence(query, copy);
          const row = await reserveEvent(tx, run, fingerprintKeys, query, copy, fenced);
          if (row === null) return { status: "duplicate" };
          if (row) {
            const retry = storedRetry(row, copy);
            if (retry) return retry;
            if (row.core_failure_code !== null) return { status: "duplicate" };
          }
          const current = clockMs(now());
          if (row && hasLiveLease(row, current)) return { status: "processing" };

          const source = row?.core_admitted ? await loadAdmission(query, copy, row.core_namespace) : null;
          if (row?.core_admitted && !source) throw new CoreError("internal_error");
          if (fenced && !isBlankOutbox(source?.messages)) return { status: "duplicate" };
          // A forget may have arrived after the event was queued.
          if (row) {
            const snapshot = await captureForgetFilter(query, source?.key ?? copy, fingerprintKeys);
            if (source && snapshot) await denyAdmissionSources(tx, query, run, source.key, source.messages, snapshot, options.preparation);
          }
          const stored = source?.messages ?? batch;
          const times = stored.map(({ occurredAtMs }) => occurredAtMs);
          const proofs = await captureProofs(copy, stored);
          // UTF-8 signing replaces unpaired surrogates. For a direct claim, retain only the
          // positions with lossy IDs so their proofs cannot match a different receipt ID.
          const unmatchableIdPositions = source ? undefined :
            stored.flatMap(({ id }, position) => id.isWellFormed() ? [] : [position]);
          const token = crypto.randomUUID();
          await query(SET_LEASE, [
            ...identity(copy), token, (current + BigInt(leaseMs)).toString(),
            JSON.stringify({ times, proofs, roles: source?.messages.map(message => message.role), unmatchableIdPositions }),
          ]);
          return { status: "claimed", token };
        };
      });
    },

    async beginDispatch(tx, token) {
      return pauseLockedWrite(tx, () => {
        const lease = readToken(token);
        return async (query) => {
          if (lease === null) throw new CoreError("stale_admission");
          const { row } = await requireLiveToken(query, tx.owner, lease, now);
          if (!row.core_dispatched) {
            await query(`UPDATE capture_events SET core_dispatched = true WHERE ${TOKEN}`, [tx.owner, lease]);
          }
          return { token: lease };
        };
      });
    },

    async abandon(tx, token, failure) {
      return pauseLockedWrite(tx, () => {
        const lease = readToken(token);
        const { code, retryable } = readFailure(failure);
        return async (query) => {
          if (lease === null) throw new CoreError("stale_admission");
          const params = [tx.owner, lease];
          const { rows } = await query(WAS_ABANDONED, params);
          if (rows.length) return;
          await requireLiveToken(query, tx.owner, lease, now);
          await query(ABANDON, [...params, retryable ? null : code]);
        };
      });
    },

    async finish(tx, token, items, options) {
      const approximateNear = options?.approximateNear === true;
      const { scope, source, batch, lease, nowMs, current, bound, checkReceipts } = await pauseLockedWrite(tx, () => {
        const lease = readToken(token);
        const batch = copyFinishItems(items);
        return async (query) => {
          if (lease === null) throw new CoreError("stale_admission");
          const { row, nowMs } = await requireLiveToken(query, tx.owner, lease, now,
            `, status, core_namespace, client, session_id, event_id, core_payload_digest,
              core_admitted, core_lease_sources, raw_request, core_outbox_metadata`);
          if (row.status !== "pending" || !row.core_lease_sources) throw new CoreError("stale_admission");
          const scope = { owner: tx.owner, namespace: row.core_namespace };
          const source = { kind: /** @type {const} */ ("capture"), client: row.client, sessionId: row.session_id };
          const { proofs, times, roles, unmatchableIdPositions } =
            /** @type {NonNullable<CaptureRow["core_lease_sources"]>} */ (row.core_lease_sources);
          const current = row.core_admitted ? decodeOutboxMessages(row.raw_request, row.core_outbox_metadata) : null;
          const leaseSource = { scope, ...source };
          if (current) {
            const currentProofs = await captureProofs({ scope, client: row.client }, current);
            const blankIds = new Set(current.filter(({ content }) => !content).map(({ id }) => id));
            if ((batch.length > 0 && isBlankOutbox(current)) ||
                !proofs || !currentProofs || proofs.length !== currentProofs.length ||
                currentProofs.some((proof, i) => proof.message_mac !== proofs[i].message_mac ||
                  current[i].role !== roles?.[i] || current[i].occurredAtMs !== times[i]) ||
                batch.some(({ receipts }) => receipts.some((receipt) => receipt.client === source.client &&
                  receipt.sessionId === source.sessionId && blankIds.has(receipt.messageId)))) {
              throw new CoreError("suppressed");
            }
            const changed = current.flatMap((message, i) =>
              currentProofs[i].content_mac === proofs[i].content_mac ? [] : [{ message, i }]);
            // Raw and card writes later in this transaction may cite only the lease's valid messages: the checks
            // above fixed ID, role and time, so these are the slots whose content is unchanged and not cleared.
            const bound = boundSources.get(tx) ?? new Map();
            bound.set(captureEventKey({ scope, client: row.client, eventId: row.event_id }), {
              session: JSON.stringify([row.client, row.session_id]), leaseIds: new Set(current.map(({ id }) => id)),
              messages: current.flatMap((message, i) => message.content && currentProofs[i].content_mac === proofs[i].content_mac
                ? [{ id: message.id, role: message.role, content: message.content }] : []),
            });
            boundSources.set(tx, bound);
            if (changed.length) {
              const key = selectionIdentity({ ...leaseSource, eventId: row.event_id, payloadDigest: row.core_payload_digest });
              const selected = selections.get(tx)?.get(key)?.positions;
              // Only a cleared slot can pass, never when every slot was cleared, and never when no position survives.
              if (!selected?.size || isBlankOutbox(current) ||
                  changed.some(({ message, i }) => message.content !== "" || selected?.has(i) || !pgText(message.id))) {
                throw new CoreError("suppressed");
              }
              const denied = await deniedAddresses(query, leaseSource, changed.map(({ message }) => message.id));
              if (changed.some(({ message }) => !denied.has(message.id)) && !await hasRawFence(query, leaseSource)) {
                throw new CoreError("suppressed");
              }
            }
          }
          if (batch.length || await hasRawFence(query, leaseSource)) {
            await filterSources(query, leaseSource, [], proofs, "assert", captureProofs, hashSessionKey,
              !batch.length && isBlankOutbox(current), current ?? undefined);
          }
          const receipts = new Map(batch.flatMap(({ receipts }) => receipts.map(receipt =>
            [JSON.stringify([receipt.client, receipt.sessionId, receipt.messageId, receipt.role]), receipt])));
          /** @type {{ key: string, binding: { lease: string, positions: Set<number> } } | null} */
          let bound = null;
          if (receipts.size) {
            const key = selectionIdentity({ ...leaseSource, eventId: row.event_id, payloadDigest: row.core_payload_digest });
            const binding = selections.get(tx)?.get(key);
            if (binding?.lease !== lease || !binding.positions.size) throw new CoreError("suppressed");
            bound = { key, binding };
            const ids = current?.map(({ id }) => id) ?? proofs?.map(({ message_mac }) => message_mac) ?? [];
            const unmatchable = new Set(unmatchableIdPositions);
            /** @type {Map<string, number | null>} */
            const positions = new Map();
            for (const [position, id] of ids.entries()) {
              if (!current && unmatchable.has(position)) continue;
              positions.set(id, positions.has(id) ? null : position);
            }
            for (const { client, sessionId, messageId } of receipts.values()) {
              if (client !== source.client || sessionId !== source.sessionId) throw new CoreError("suppressed");
              // Older direct leases cannot distinguish a literal replacement character from a lossy ID.
              if (!current && !unmatchableIdPositions && messageId.includes("\uFFFD")) throw new CoreError("suppressed");
              const position = positions.get(current ? messageId : await captureProofs.sign(messageId));
              if (position == null || !binding.positions.has(position)) throw new CoreError("suppressed");
            }
          }
          /** @param {Query} query */
          async function checkReceipts(query) {
            const sessions = await conversationSessions(query, scope, source);
            for (const receipt of receipts.values()) {
              const fromLease = sessions.some(session => session.client === receipt.client && session.sessionId === receipt.sessionId);
              const evidence = { times: /** @type {(number | null)[]} */ ([]), proofs: /** @type {NonNullable<typeof proofs>} */ ([]) };
              if (fromLease && !current && proofs) {
                const mac = await captureProofs.sign(receipt.messageId);
                for (const [i, proof] of proofs.entries()) {
                  if (proof.message_mac === mac && proof.content_mac !== null && i < times.length) {
                    evidence.times.push(times[i]);
                    if (receipt.client === source.client) evidence.proofs.push(proof);
                  }
                }
              }
              await assertReceiptSource(query, scope, receipt, captureProofs, hashSessionKey,
                fromLease ? current ?? [] : [], evidence);
            }
          }
          return { scope, source, batch, lease, nowMs, current, bound, checkReceipts };
        };
      });

      function assertSelection() {
        if (bound && selections.get(tx)?.get(bound.key) !== bound.binding) throw new CoreError("suppressed");
      }
      if (bound) {
        await runOperation(tx, async query => {
          // A queued recheck gets to report its own result before finish checks receipts or writes.
          assertSelection();
          await checkReceipts(query);
        });
      }
      const { result, saved } = await finishMemories(tx, scope, source, batch, nowMs, memories, approximateNear);
      return runOperation(tx, async (query) => {
        // An assertEligible queued after the binding check replaces or clears the selection, even for the
        // same positions. Refusing here fails the transaction, so the writeback above rolls back too.
        assertSelection();
        // The hook path stamps the ledger with the revision after host effects.
        if (!hostCaptureEffects.has(tx)) result.indexRevision = await readIndexRevision(query, tx.owner);
        const { rows: [completed] } = await query(COMPLETE, [tx.owner, lease, saved, JSON.stringify(result)]);
        if (!completed) throw new CoreError("stale_admission");
        trackFinish(tx, { scope, client: completed.client, sessionId: source.sessionId,
          eventId: completed.event_id, messages: current ?? [], result, signer: captureProofs, hashSessionKey });
        return result;
      });
    },

    async prepareSourceDenials(tx, key, messages) {
      requireLiveRun(tx);
      const copy = copyKey(tx, key);
      const batch = copyMessages(messages);
      if (batch.length > 24) throw new CoreError("invalid_input");
      const token = await runOperation(tx, async query => {
        const snapshot = await captureForgetFilter(query, copy, fingerprintKeys);
        if (!snapshot) return;
        const { client, sessionId } = copy;
        return preparations.prepare(copy, batch, snapshot, ({ id: messageId, content, occurredAtMs }) =>
          snapshot.denies({ client, sessionId, messageId, content, occurredAtMs }));
      });
      if (token) byBatch.set(messages, token);
      return token;
    },

    async deniedModelPositions(tx, key, messages, preparation) {
      requireLiveRun(tx);
      const copy = copyKey(tx, key);
      const batch = copyMessages(messages);
      return runOperation(tx, async query => {
        const { scope, client, sessionId } = copy;
        const ids = batch.map(({ id }) => identifier(id));
        const blocked = await deniedAddresses(query, copy, ids);
        // A safe archive protects the address, never a conflicting copy's model input.
        const snapshot = await captureForgetFilter(query, copy, fingerprintKeys);
        const prepared = snapshot && await preparations.restore(preparation, copy, batch, snapshot);
        const veto = [];
        for (const [index, { id: messageId, content, occurredAtMs }] of batch.entries()) {
          if (blocked.has(messageId) ||
              (prepared?.has(index) ?? await snapshot?.denies({ client, sessionId, messageId, content, occurredAtMs }))) veto.push(index);
        }
        return veto;
      });
    },

    async admit(tx, key, messages, preparation) {
      return pauseLockedWrite(tx, () => {
        const copy = copyKey(tx, key);
        const batch = copyMessages(messages);
        return async (query, run) => {
          const fenced = batch.some(({ content }) => content !== "") && await hasRawFence(query, copy);
          const row = await reserveEvent(tx, run, fingerprintKeys, query, copy, fenced, batch, preparation ?? byBatch.get(messages));
          if (row === null) return { status: "duplicate" };
          if (!row) return { status: "admitted" };
          const retry = storedRetry(row, copy);
          if (retry) return retry;
          if (row.core_lease_expires_at_ms !== null && hasLiveLease(row, clockMs(now()))) {
            return { status: "processing" };
          }
          return { status: "duplicate" };
        };
      });
    },

    async load(tx, selection) {
      requireLiveRun(tx);
      const copy = readInput(() => {
        const scope = selection?.scope;
        if (scope?.owner !== tx.owner) throw new CoreError("internal_error");
        return readSelection(tx, selection);
      });
      return runOperation(tx, (query) => loadAdmission(query, copy, copy.scope.namespace));
    },

    async status(tx, scope, eventId, client) {
      requireLiveRun(tx);
      const [owner, event, namespace, selectedClient] = readInput(() => {
        const { owner, namespace } = copyScope(tx, scope);
        return [owner, identifier(eventId), namespace, client === undefined ? null : identifier(client)];
      });
      return runOperation(tx, async (query) => {
        const { rows: [row] } = await query(STATUS, [owner, event, namespace, selectedClient]);
        if (!row) return { status: "unknown" };
        if (row.status_rank === 2) return { status: "done" };
        if (row.core_failure_code !== null) {
          if (!isErrorCode(row.core_failure_code)) throw new CoreError("internal_error");
          return { status: "failed", code: row.core_failure_code };
        }
        return { status: row.status_rank === 1 ? "failed" : "pending" };
      });
    },

    async eligible(tx, key, messages) {
      requireLiveRun(tx);
      const [copy, batch] = readInput(() => /** @type {const} */ ([copyKey(tx, key), copyMessages(messages)]));
      return runOperation(tx, async (query) => filterSources(query, copy, batch.map(({ occurredAtMs }) => occurredAtMs),
        await captureProofs(copy, batch), "read", captureProofs, hashSessionKey, false, batch));
    },

    async assertEligible(tx, key, positions) {
      requireLiveRun(tx, true);
      const copy = readInput(() => copyKey(tx, key));
      const bindingKey = selectionIdentity(copy);
      let selected;
      try {
        selected = readInput(() => copyPositions(positions));
      } catch (error) {
        // Keep validation non-poisoning and invalidate in the same order as queued assertions.
        await runOperation(tx, async () => { selections.get(tx)?.delete(bindingKey); });
        throw error;
      }
      return runOperation(tx, async (query) => {
        selections.get(tx)?.delete(bindingKey);
        /** @type {{rows: (Pick<CaptureRow, "session_id" | "core_namespace" | "core_payload_digest" | "core_admitted" |
         *   "core_lease_expires_at_ms" | "core_lease_sources"> & {core_lease_token: string,
         *   raw_request: unknown, core_outbox_metadata: unknown})[]}} */
        const { rows: [row] } = await query(LOCK_LEASE_SOURCE, identity(copy));
        if (!row || row.core_namespace !== copy.scope.namespace || row.core_payload_digest === null) {
          throw new CoreError("stale_admission");
        }
        assertSameEvent(row, copy);
        if (!row.core_lease_sources || !hasLiveLease(row, clockMs(now()))) throw new CoreError("stale_admission");
        const { times, proofs } = row.core_lease_sources;
        const selectedTimes = selected.map((position) => {
          if (position >= times.length) throw new CoreError("invalid_input");
          return times[position];
        });
        const current = row.core_admitted ? decodeOutboxMessages(row.raw_request, row.core_outbox_metadata) : null;
        // An admitted outbox can finish without sources once every message has been withdrawn.
        const allowExactFence = selected.length === 0 && isBlankOutbox(current);
        await filterSources(query, copy, selectedTimes, proofs, "assert", captureProofs, hashSessionKey,
          allowExactFence, current ?? undefined);
        if (current && selected.length) {
          const currentSources = selected.map((position) => current[position]);
          if (currentSources.some((message) => !message?.content)) throw new CoreError("suppressed");
          const currentProofs = await captureProofs(copy, currentSources);
          if (!currentProofs || selected.some((position, index) =>
            currentProofs[index].content_mac !== proofs?.[position]?.content_mac)) throw new CoreError("suppressed");
        }
        if (allowExactFence) return;
        let byClaim = selections.get(tx);
        if (!byClaim) selections.set(tx, byClaim = new Map());
        byClaim.set(bindingKey, { lease: row.core_lease_token, positions: new Set(selected) });
      });
    },
  };
}

/** @param {CaptureMessage[] | null | undefined} messages */
function isBlankOutbox(messages) {
  return !!messages?.length && messages.every(({ content }) => content === "");
}

/** @param {string} value */
function requestIdentifier(value) {
  // Avoid cutting a surrogate pair at the stored-request length limit.
  return value.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, "");
}

/** @param {CaptureKey} key @param {CaptureMessage[]} batch */
function encodeRequest(key, batch) {
  /** @type {Record<number, {id?: string, occurredAtMs?: number}>} */
  const metadata = {};
  const ids = new Set(batch.map(({ id }) => id));
  const messages = batch.map(({ id, role, content, occurredAtMs }, index) => {
    let storedId = id;
    if (id.length === 0 || id.length > 200) {
      storedId = `message-${index}`;
      while (ids.has(storedId)) storedId += "-";
      ids.add(storedId);
      metadata[index] = { id };
    }
    const occurredAt = occurredAtMs === null ? null : hostedTime(occurredAtMs);
    if (occurredAt === null && occurredAtMs !== null) {
      metadata[index] = { ...metadata[index], occurredAtMs };
    }
    return { id: storedId, role, content, ...(occurredAt === null ? {} : { occurred_at: occurredAt }) };
  });
  const request = {
    client: requestIdentifier(key.client), event_id: requestIdentifier(key.eventId).padEnd(8, "-"),
    session_id: requestIdentifier(key.sessionId), messages,
    ...(messages.length ? {} : { boundary: "SessionEnd" }),
  };
  return {
    raw: jsonbSource(request),
    metadata: Object.keys(metadata).length ? jsonbSource(metadata) : null,
  };
}

/** @param {Query} query @param {Omit<CaptureKey, "payloadDigest">} selection @param {string | null} namespace */
async function loadAdmission(query, selection, namespace) {
  const { rows: [row] } = await query(LOAD, [...identity(selection), selection.sessionId, namespace]);
  if (!row) return null;
  const { raw_request: raw, core_payload_digest: payloadDigest, core_outbox_metadata: extra } = row;
  return { key: { ...selection, scope: { owner: selection.scope.owner, namespace }, payloadDigest },
    messages: decodeOutboxMessages(raw, extra),
    ...(row.core_failure_code === "capture_explicit_only" && { terminalCode: row.core_failure_code }) };
}
