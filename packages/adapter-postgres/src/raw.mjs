import { CoreError, validateSuppressionFact } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import {
  blankMessage, copyArray, copyKey, copyMessages, copyScope, decodeOutboxMessages, hostedTime, identifier, readInput,
} from "./capture-input.mjs";
import { refreshFinishRevisions } from "./capture-finish.mjs";
import { checkSourceLineage, createCaptureProofs, filterSources } from "./capture-source.mjs";
import { pauseLockedWrite } from "./capture-lock.mjs";
import { deleteRawCorrections } from "./raw-corrections.mjs";
import { blankForgottenMessages, preparedArchive, terminateDirectClaims } from "./capture.mjs";
import { toPostgresError } from "./errors.mjs";
import { buildFactStorage } from "./facts.mjs";
import { namespaceKey } from "./memory-input.mjs";
import { advanceIndex } from "./memory-rows.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";
import { forgottenElsewhere, markForgottenMessages } from "./message-copies.mjs";
import { archiveCandidates, rawMessageStorable } from "./raw-archive.mjs";
import { createImportTextFilter, copyWithheldPositions, rawSpanFilter } from "./raw-import.mjs";
import { LATE_PROVEN_CLOSURE, MAX_LINEAGE_SESSIONS, MAX_LINEAGE_VERTICES, PROVEN_CLOSURE } from "./raw-lineage-query.mjs";
import {
  archiveDenialKeys, denyForgottenSources, dropSourceQuantities, readArchivedSources, forgottenSourceFilter, forgottenText, purgeRawText,
  RAW_SOURCE_COLUMNS, refusedImportSourceFilter, scrubLedger,
} from "./raw-purge.mjs";
import { conversationSessions, rawSession } from "./raw-session.mjs";
import { storeFact } from "./suppression-store.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { CaptureMessage, RawCapture } from "../../core/src/ports/capture.d.ts" */
/** @import { RawSourceTuple, RawStore, SessionLineageStore, ProvenClosure } from "../../core/src/ports/privacy.d.ts" */
/** @import { IdentityFact, StoredFact, TextFact } from "../../core/src/suppression-fact.mjs" */
/** @import { Tx } from "../../core/src/ports/unit-of-work.d.ts" */
/** @import { Run } from "./uow.mjs" */
/** @import { Connection } from "./driver.mjs" */
/** @import { RawOptions } from "./raw-options.d.mts" */
/** @import { ForgottenText, ReadKeys } from "./raw-purge.mjs" */
/** @typedef {{client: string, sessionId: string}} Session */
/** @typedef {{message_mac: string, content_mac: string | null}} Proof */
/** @typedef {Connection["query"]} Query */
/** @typedef {Omit<RawCapture, "archive"> & Required<Pick<RawCapture, "importArchive" | "recordForgottenImportSources">> & RawStore & {
 *   archive: (...args: Parameters<RawCapture["archive"]>) => Promise<{ archived: number, withheld?: number }>,
 * }} PostgresRaw */

/** @param {boolean} written */
const archiveStatement = written => `INSERT INTO raw_messages
    (id, user_id, client, session_id, message_id, occurred_at, role, content${written ? ", written" : ""})
  SELECT id, $1, $2, $3, message_id, occurred_at, role, content${written ? ", written" : ""}
  FROM jsonb_to_recordset($4::jsonb) AS batch(
    id text, message_id text, occurred_at timestamptz, role text, content text${written ? ", written text" : ""})
  ON CONFLICT (user_id, client, session_id, message_id) DO NOTHING RETURNING id`;

const RECORD = `INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
  SELECT DISTINCT $1, $2, $3, message_mac, content_mac
  FROM jsonb_to_recordset($4::jsonb) AS proof(message_mac text, content_mac text)
  ON CONFLICT (user_id, client, session_id, message_mac, content_mac) DO NOTHING`;

const FENCE = `INSERT INTO capture_raw_fences (user_id, client, session_id)
  SELECT DISTINCT $1, client, session_id
  FROM jsonb_to_recordset($2::jsonb) AS target(client text, session_id text)
  ON CONFLICT (user_id, client, session_id) DO NOTHING RETURNING 1`;

// The mark says that one memory of the conversation was forgotten. See rawOnlySession in memory-visibility.mjs.
const MARKED = `(s.origin IS NOT DISTINCT FROM 'forget' AND to_jsonb(s) ->> 'subject_kind' IS NOT DISTINCT FROM 'memory')`;

const CAN_MARK = `SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = to_regclass('suppressions') AND attname = 'subject_kind' AND NOT attisdropped
  ) AND NOT EXISTS (
    SELECT 1 FROM suppressions s
    JOIN jsonb_to_recordset($2::jsonb) AS target(client text, session_id text)
      ON (s.client, s.session_id) = (target.client, target.session_id)
    WHERE s.user_id = $1 AND s.kind = 'session' AND NOT ${MARKED}
  ) AS markable`;

/** A row for the whole conversation is still written beside a marked one. @param {boolean} marked */
const suppress = marked => `INSERT INTO suppressions (id, user_id, kind, client, session_id, origin${marked ? ", subject_kind" : ""})
  SELECT target.id, $1, 'session', target.client, target.session_id, 'forget'${marked ? ", 'memory'" : ""}
  FROM jsonb_to_recordset($2::jsonb) AS target(id text, client text, session_id text)
  WHERE NOT EXISTS (
    SELECT 1 FROM suppressions s
    WHERE s.user_id = $1 AND s.client = target.client AND s.session_id = target.session_id
      AND s.kind = 'session' AND s.origin = 'forget'${marked ? "" : ` AND NOT ${MARKED}`}
  ) RETURNING client, session_id`;
const SUPPRESS = suppress(false);
const MARK = suppress(true);

// The memories that a row for the whole conversation hides, except the forgotten one.
const CONVERSATION_MEMORIES = `WITH target AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS t(client text, session_id text)
  )
  SELECT m.id, m.text FROM memories m
  WHERE m.user_id = $1 AND m.core_namespace IS NULL AND m.id IS DISTINCT FROM $3::text AND (
    EXISTS (SELECT 1 FROM core_memory_receipts r JOIN target ON (r.client, r.session_id) = (target.client, target.session_id)
      WHERE r.user_id = $1 AND r.memory_id = m.id AND r.forgotten_at IS NULL)
    OR (EXISTS (SELECT 1 FROM target WHERE (m.source_client, m.source_session_id) = (target.client, target.session_id))
      AND NOT EXISTS (SELECT 1 FROM core_memory_receipts r
        WHERE r.user_id = $1 AND r.memory_id = m.id AND r.forgotten_at IS NULL))
  )`;

// What was made of saved documents. Its document no longer hides it. What somebody asked for in other words stays too.
const DOCUMENT_MEMORIES = `SELECT m.id, m.text FROM memories m
  WHERE m.user_id = $1 AND m.core_namespace IS NULL AND m.id IS DISTINCT FROM $2::text AND m.source_kind NOT IN ('mcp', 'web')
    AND (starts_with(m.source_session_id, 'mcp-save:') OR m.id IN (SELECT r.memory_id FROM core_memory_receipts r
      WHERE r.user_id = $1 AND starts_with(r.session_id, 'mcp-save:')))`;

const DELETE = `DELETE FROM raw_messages r
  USING jsonb_to_recordset($2::jsonb) AS target(client text, session_id text)
  WHERE r.user_id = $1
    AND (r.client, r.session_id) = (target.client, target.session_id)`;

/** @param {Session} session */
function copySession(session) {
  return { client: identifier(session?.client), sessionId: identifier(session?.sessionId) };
}

/** @param {Query} query @param {Scope} scope @param {readonly Session[]} sessions @param {string} statement
 * @param {RawSourceTuple[]} [deletedSources] */
async function changeSessions(query, scope, sessions, statement, deletedSources) {
  if (!sessions.length) return 0;
  const target = sessions.map(({ client, sessionId }) => ({ client, session_id: sessionId }));
  const { rows } = await query(statement === DELETE ? `${DELETE} RETURNING r.id${deletedSources ? ", " + RAW_SOURCE_COLUMNS : ""}` : statement,
    [scope.owner, JSON.stringify(target)]);
  if (statement === DELETE) await deleteRawCorrections(query, scope.owner, rows.map(row => row.id));
  if (deletedSources) for (const { id, ...source } of rows) deletedSources.push(source);
  return rows.length;
}

/** Withhold conversations after a forget. With the forgotten text, their other memories stay unless one says it
 * too. Without it, nothing can tell them apart, so the rows cover them all.
 * @param {Query} query @param {Run} run @param {Scope} scope @param {readonly Session[]} sessions
 * @param {ForgottenText} [forgotten] @param {boolean} [late] Compare only the conversations that get a row now. */
async function suppressSessions(query, run, { owner }, sessions, forgotten, late) {
  if (!sessions.length) return 0;
  const target = JSON.stringify(sessions.map(({ client, sessionId }) => ({ id: crypto.randomUUID(), client, session_id: sessionId })));
  const marked = !!forgotten && (await query(CAN_MARK, [owner, target])).rows[0].markable;
  const { rows } = await query(marked ? MARK : SUPPRESS, [owner, target]);
  if (!marked) return rows.length;
  await suppressMemories(query, run, owner, forgotten, CONVERSATION_MEMORIES, late ? JSON.stringify(rows) : target);
  return rows.length;
}

/** Hide the other memories that say the forgotten text too. Their conversation or document does not hide them.
 * @param {Query} query @param {Run} run @param {string} owner @param {ForgottenText} forgotten @param {string} statement @param {string[]} sessions */
async function suppressMemories(query, run, owner, forgotten, statement, ...sessions) {
  const { rows: memories } = await query(statement, [owner, ...sessions, forgotten.memoryId ?? null]);
  for (const { id: memoryId, text } of memories) {
    if (!await forgotten.says(text)) continue;
    /** @type {IdentityFact} */
    const fact = { kind: "identity", owner, namespace: null, origin: "forget", actionId: "", memoryId };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    fact.actionId = `forget:${incarnation}`;
    await storeFact(query, run, await buildFactStorage(fact), incarnation);
  }
}

/** @param {Query} query @param {Run} run @param {Scope} scope @param {readonly Session[]} sessions
 * @param {{includeDeletedSources?: boolean, forgotten?: ForgottenText, late?: boolean} & Pick<RawOptions, "purgeCards">} options */
async function erase(query, run, scope, sessions, { includeDeletedSources, forgotten, late, purgeCards }) {
  const fenced = await changeSessions(query, scope, sessions, FENCE);
  const suppressed = await suppressSessions(query, run, scope, sessions, forgotten, late);
  /** @type {RawSourceTuple[] | undefined} */
  const deletedSources = includeDeletedSources ? [] : undefined;
  const rawDeleted = await changeSessions(query, scope, sessions, DELETE, deletedSources);
  const quantitiesDeleted = await dropSourceQuantities(query, scope, sessions);
  const { ledgerBlanked, ledgerChanged } = sessions.length ? await scrubLedger(query, scope, sessions) :
    { ledgerBlanked: 0, ledgerChanged: false };
  if (purgeCards) await purgeCards(query, run, scope, sessions);
  if (fenced || suppressed || rawDeleted || quantitiesDeleted || ledgerChanged) await advanceIndex(query, scope.owner, run);
  return { rawDeleted, ledgerBlanked, ...(deletedSources && { deletedSources }) };
}

/** @param {Query} query @param {Run} run @param {Scope} scope @param {Session} session @param {readonly Proof[]} proofs
 * @param {Pick<RawOptions, "purgeCards"> & Pick<ReadKeys, "fingerprintKeys">} options */
async function record(query, run, scope, { client, sessionId }, proofs, { purgeCards, fingerprintKeys }) {
  if (!proofs.length) return;
  await query(RECORD, [scope.owner, client, sessionId, JSON.stringify(proofs)]);
  if (!proofs.some(({ content_mac }) => content_mac !== null)) return;
  // A bare Raw fence can hide a fork, but only a session suppression propagates erasure.
  const { rows: [closure] } = await query(LATE_PROVEN_CLOSURE, [scope.owner, client, [sessionId]]);
  if (closure.exceeded) throw new CoreError("lineage_closure_limit");
  if (closure.session_ids) {
    // Any forgotten memory of the earlier conversations can repeat in this one, so compare with all of them.
    const facts = await readVisibilityFacts(query, scope.owner, { textOnly: true });
    await erase(query, run, scope, closure.session_ids.map((/** @type {string} */ id) => ({ client, sessionId: id })),
      { forgotten: forgottenText(facts, forgottenSourceFilter(scope, facts, { fingerprintKeys })), late: true, purgeCards });
  }
}

/** @param {Scope} scope */
function rawScope(scope) {
  namespaceKey(scope.namespace, false);
  return scope;
}

/** @param {readonly CaptureMessage[]} messages @param {boolean} [originalText] */
function copyArchiveMessages(messages, originalText) {
  const batch = copyMessages(messages, originalText);
  if (!batch.every(rawMessageStorable)) throw new CoreError("invalid_input");
  return batch;
}

/** @param {CaptureMessage} message @param {string | null} occurred_at */
function archiveRecord({ id, role, content, original }, occurred_at) {
  return { id: crypto.randomUUID(), message_id: id, role, content, occurred_at, ...(original !== undefined && { written: original }) };
}

/** @param {Tx} tx @param {Query} query @param {Run} run
 * @param {{scope: Scope} & Session} source @param {ReturnType<typeof archiveRecord>[]} records
 * @param {ReturnType<typeof forgottenSourceFilter>} [denies]
 * @param {Parameters<typeof denyForgottenSources>[2][number][]} [deniedSources] */
async function archiveRecords(tx, query, run, { scope, client, sessionId }, records, denies, deniedSources = []) {
  if (!records.length && !deniedSources.length) return 0;
  const { rows } = records.length ? await query(archiveStatement(records.some(({ written }) => written !== undefined)),
    [scope.owner, client, sessionId, JSON.stringify(records)]) : { rows: [] };
  if (rows.length && denies) {
    // A conflicting copy belongs to the archived row. Only classify turns this write inserted.
    const inserted = new Set(rows.map(({ id }) => id));
    for (const { id, message_id: messageId, content, occurred_at } of records) {
      if (!inserted.has(id)) continue;
      const address = { client, sessionId, messageId };
      if (await denies({ ...address, content, occurredAtMs: occurred_at === null ? null : Date.parse(occurred_at) })) {
        deniedSources.push(address);
      }
    }
  }
  const denied = await denyForgottenSources(query, scope, deniedSources);
  if (rows.length || denied) {
    await advanceIndex(query, scope.owner, run);
    await refreshFinishRevisions(tx, query);
  }
  return rows.length;
}

/** @param {readonly CaptureMessage[]} batch @param {Set<number>} forgotten
 * @param {ReturnType<typeof forgottenSourceFilter>} denies */
function importDenialCandidates(batch, forgotten, denies) {
  /** @type {Map<string, number[]>} */
  const candidates = new Map();
  for (const [position, message] of batch.entries()) {
    if (!denies && !forgotten.has(position)) continue;
    const copies = candidates.get(message.id);
    if (copies) copies.push(position);
    else candidates.set(message.id, [position]);
  }
  return candidates;
}

/** @param {Session} source @param {readonly CaptureMessage[]} batch
 * @param {Set<number>} forgotten @param {ReturnType<typeof forgottenSourceFilter>} denies
 * @param {Map<string, number[]>} candidates @param {Awaited<ReturnType<typeof readArchivedSources>>} storedById
 * @param {readonly string[]} [originals]
 * @param {ReturnType<typeof refusedImportSourceFilter>} [recovery] */
async function findImportDenials({ client, sessionId }, batch, forgotten, denies, candidates, storedById, originals, recovery) {
  const deniedSources = [];
  for (const [messageId, copies] of candidates) {
    const address = { client, sessionId, messageId };
    const row = storedById.get(messageId);
    // An archived row decides the address. Otherwise every submitted copy can supply evidence.
    if (row) {
      const { content, occurredAtMs } = row;
      if (await denies?.({ ...address, content, occurredAtMs })) deniedSources.push(address);
      continue;
    }
    for (const position of copies) {
      const { content, occurredAtMs } = batch[position];
      const original = originals?.[position];
      let hidden = forgotten.has(position);
      try {
        hidden ||= await denies?.({ ...address, content, occurredAtMs }) === true;
      } catch (error) {
        if (!recovery) throw error;
        // The failed write would discard every verdict collected so far.
        const definite = await recoverImportDenials({ client, sessionId }, batch, candidates, storedById, originals, recovery);
        if (!definite.length) throw error;
        return definite;
      }
      if (hidden ||
          (original !== undefined && original !== content &&
            await denies?.({ ...address, content: original, occurredAtMs }, true))) {
        deniedSources.push(address);
        break;
      }
    }
  }
  return deniedSources;
}

/** @param {Session} session @param {readonly CaptureMessage[]} batch @param {Map<string, number[]>} candidates
 * @param {Awaited<ReturnType<typeof readArchivedSources>>} storedById @param {readonly string[] | undefined} originals
 * @param {NonNullable<ReturnType<typeof refusedImportSourceFilter>>} recovery */
async function recoverImportDenials(session, batch, candidates, storedById, originals, recovery) {
  const deniedSources = [];
  for (const [messageId, copies] of candidates) {
    if (storedById.has(messageId)) continue;
    const address = { ...session, messageId };
    for (const position of copies) {
      const { content, occurredAtMs } = batch[position];
      const original = originals?.[position];
      // The purge matcher can recognize evidence the prepared matcher cannot, even for equal text.
      if (await recovery.matchesPrepared({ ...address, content, occurredAtMs }) ||
          (original !== undefined && await recovery.matchesOriginal(original))) {
        deniedSources.push(address);
        break;
      }
    }
  }
  return deniedSources;
}

/** @param {RawOptions} options @returns {{ raw: PostgresRaw, sessionLineage: SessionLineageStore }} */
export function createPostgresRawPorts(options) {
  const { lineageSecret, hashSessionKey, fingerprintKeys, purgeCards, keepSiblingMemories, originalText,
    wholeDocuments, forgottenDocuments, onDocuments } = options ?? {};
  const denialKeys = archiveDenialKeys(fingerprintKeys, wholeDocuments);
  const recordOptions = { purgeCards, fingerprintKeys: denialKeys.fingerprintKeys };
  const captureProofs = createCaptureProofs(lineageSecret);
  /** @type {WeakMap<ProvenClosure, {tx: Tx, sessions: readonly Session[]}>} */
  const proven = new WeakMap();
  /** @type {WeakMap<Tx, Map<string, Session>>} */
  const resolvedSessions = new WeakMap();

  /** @type {PostgresRaw} */
  const raw = {
    recordLineage(tx, key, messages) {
      return pauseLockedWrite(tx, () => {
        const capture = copyKey(tx, key);
        rawScope(capture.scope);
        const sent = copyMessages(messages);
        return async (query, run) => {
          if (!sent.length) return;
          const batch = sent.map(message => ({ ...message }));
          const { scope, client, sessionId, eventId, payloadDigest } = capture;
          const params = [scope.owner, client, sessionId, eventId, payloadDigest];
          const identity = `user_id = $1 AND client = $2 AND session_id = $3 AND event_id = $4
            AND core_namespace IS NULL AND core_payload_digest = $5`;
          const { rows: [outbox] } = await query(`SELECT raw_request, core_outbox_metadata, raw_lineage_key_id
            FROM capture_events WHERE ${identity} FOR UPDATE`, params);
          const stored = outbox && decodeOutboxMessages(outbox.raw_request, outbox.core_outbox_metadata);
          // Admission or forget can clear content while keeping the position and message ID.
          const matches = stored && stored.length === batch.length && batch.every(({ id, content }, index) =>
            stored[index].id === id && (stored[index].content === "" || stored[index].content === content));
          if (!matches) {
            if (stored) {
              /** @type {Set<string>} */
              const blankIds = new Set();
              /** @type {Set<string>} */
              const nonEmptyPairs = new Set();
              for (const { id, content } of stored) {
                if (content === "") blankIds.add(id);
                else nonEmptyPairs.add(JSON.stringify([id, content]));
              }
              for (const message of batch) {
                const { id, content } = message;
                if (blankIds.has(id) && !nonEmptyPairs.has(JSON.stringify([id, content]))) blankMessage(message);
              }
            }
            await blankForgottenMessages(query, run, capture, batch, captureProofs);
          }
          /** @type {CaptureMessage[]} */
          const kept = matches ? stored : batch;
          const proofs = await captureProofs(capture, kept);
          if (proofs === null) throw new CoreError("fingerprint_unavailable");
          const stamp = "content:" + await captureProofs.keyId();
          if (!matches || outbox.raw_lineage_key_id !== stamp) {
            // The original has this proof too. It shows what this conversation is a branch of.
            const cleared = sent.filter(({ content }, at) => content !== "" && kept[at].content === "");
            const copies = await forgottenElsewhere(query, capture, cleared, captureProofs);
            kept.forEach(({ id }, at) => { proofs[at] = copies.get(id) ?? proofs[at]; });
          }
          if (matches && outbox.raw_lineage_key_id !== stamp) {
            await query(`UPDATE capture_events SET raw_lineage_key_id = $6 WHERE ${identity}`, [...params, stamp]);
          }
          await record(query, run, scope, capture, proofs, recordOptions);
        };
      });
    },

    async archiveAllowed(tx, key) {
      requireLiveRun(tx);
      const capture = readInput(() => {
        const copy = copyKey(tx, key);
        rawScope(copy.scope);
        return copy;
      });
      return runOperation(tx, async (query) =>
        await checkSourceLineage(query, capture, captureProofs, hashSessionKey) === "allowed");
    },

    archive(tx, key, messages, preparation) {
      return pauseLockedWrite(tx, () => {
        const capture = copyKey(tx, key);
        rawScope(capture.scope);
        const batch = copyArchiveMessages(messages, originalText);
        return async (query, run) => {
          if (!batch.length) return { archived: 0 };
          const { candidates, withheld, facts } = await archiveCandidates(query, capture, batch, captureProofs, hashSessionKey);
          const records = candidates.map(({ message, occurredAt }) => archiveRecord(message, occurredAt));
          let denies = forgottenSourceFilter(capture.scope, facts, denialKeys);
          if (preparation && denies && new Set(batch.map(m => m.id)).size === batch.length &&
              batch.every(m => m.content && m.content.length <= 20_000)) {
            const texts = facts.flatMap(({ fact }) => fact.kind === "text" && fact.origin === "forget" &&
              (fact.namespace ?? null) === capture.scope.namespace ? [fact] : []);
            const keys = await denialKeys.fingerprintKeys?.(capture.scope.owner) ?? [];
            const prepared = await preparedArchive(preparation, capture, batch, { facts: texts, keys });
            if (prepared) {
              const denied = new Set(Array.from(prepared, i => batch[i].id));
              denies = async source => denied.has(source.messageId);
            }
          }
          return { archived: await archiveRecords(tx, query, run, capture, records, denies), ...(withheld > 0 && { withheld }) };
        };
      });
    },

    importArchive(tx, scope, session, messages, options) {
      return pauseLockedWrite(tx, () => {
        const source = { scope: rawScope(copyScope(tx, scope)), ...copySession(session) };
        const batch = copyArchiveMessages(messages, originalText);
        const withheld = copyWithheldPositions(options, batch.length);
        const { forgotten } = withheld;
        return async (query, run) => {
          const counts = { archived: 0, existing: 0, withheld: batch.length };
          if (!batch.length) return counts;
          const times = batch.map(({ occurredAtMs }) => occurredAtMs);
          const proofs = await captureProofs(source, batch);
          const positions = new Set(proofs === null ? [] :
            await filterSources(query, source, times, proofs, "import", captureProofs, hashSessionKey, false, batch));

          const { forgotten: tombstoned, copies } = await markForgottenMessages(query, source,
            batch.filter((_, position) => positions.has(position)), captureProofs);
          if (copies.size) await advanceIndex(query, source.scope.owner, run);
          const facts = await readVisibilityFacts(query, source.scope.owner, { rawSpans: true });
          const spanBlocked = rawSpanFilter(facts, source, hashSessionKey);
          const denies = forgottenSourceFilter(source.scope, facts, denialKeys);
          const textBlocked = createImportTextFilter(facts, source.scope, fingerprintKeys, denies !== undefined);
          const candidates = importDenialCandidates(batch, forgotten, denies);
          const eligible = [];
          for (const [position, message] of batch.entries()) {
            if (!proofs || !positions.has(position) || withheld.has(position) || tombstoned.has(message.id)) continue;
            const { content, occurredAtMs } = message;
            const occurredAt = occurredAtMs === null ? null : hostedTime(occurredAtMs);
            if ((occurredAtMs !== null && occurredAt === null) || spanBlocked(message)) continue;
            if (await textBlocked(content)) continue;
            eligible.push({ row: archiveRecord(message, occurredAt), proof: proofs[position] });
          }
          const archived = await archiveRecords(tx, query, run, source, eligible.map(({ row }) => row));
          if (!eligible.length && !candidates.size && !copies.size) return counts;
          const storedById = await readArchivedSources(query, source, denies ? [...candidates.keys()] :
            [...candidates.keys(), ...eligible.map(({ row }) => row.message_id)]);
          if (candidates.size) {
            const sources = await findImportDenials(source, batch, forgotten, denies, candidates, storedById);
            const denied = await denyForgottenSources(query, source.scope, sources);
            if (denied && !archived) {
              await advanceIndex(query, source.scope.owner, run);
              await refreshFinishRevisions(tx, query);
            }
          }
          await record(query, run, source.scope, source, [
            ...eligible.flatMap(({ row, proof }) => storedById.get(row.message_id)?.content === row.content ? [proof] : []),
            ...batch.flatMap(({ id }, position) => proofs && copies.has(id) ? [proofs[position]] : []),
          ], recordOptions);
          return { archived, existing: eligible.length - archived, withheld: batch.length - eligible.length };
        };
      });
    },

    async recordForgottenImportSources(tx, scope, session, messages, options) {
      const result = await pauseLockedWrite(tx, () => {
        const source = { scope: copyScope(tx, scope), ...copySession(session) };
        const batch = copyArchiveMessages(messages);
        const { forgotten, originals } = copyWithheldPositions(options, batch.length, true);
        return async (query, run) => {
          if (!batch.length || run.importDenialIneligibleNamespaces?.has(source.scope.namespace)) return { denied: 0 };
          const facts = await readVisibilityFacts(query, source.scope.owner, { textOnly: true });
          const recovery = refusedImportSourceFilter(source.scope, facts, fingerprintKeys, wholeDocuments);
          const denies = recovery?.denies;
          const candidates = importDenialCandidates(batch, forgotten, denies);
          if (!candidates.size) return { denied: 0 };
          const storedById = await readArchivedSources(query, source, [...candidates.keys()]);
          let sources;
          try {
            sources = await findImportDenials(source, batch, forgotten, denies, candidates, storedById, originals, recovery);
          } catch {
            // The key failure precedes all writes. Let core roll back with its earlier refusal.
            return { error: new CoreError("fingerprint_unavailable") };
          }
          const denied = await denyForgottenSources(query, source.scope, sources);
          try {
            for (let i = 0; i < denied; i++) await advanceIndex(query, source.scope.owner, run, { perCall: true });
          } catch (error) {
            // Only an error after a successful denial insert can override the SQL failure.
            const failure = toPostgresError(error);
            if (!run.failure || run.failure === failure) run.refusedImportDenialFailure = run.failure ??= failure;
            throw error;
          }
          return { denied };
        };
      });
      if (result.error) throw result.error;
      return { denied: result.denied };
    },

    fenceSession(tx, scope, session) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        const ref = copySession(session);
        return async (query, run) => {
          const physical = resolvedSessions.get(tx)?.get(JSON.stringify([ref.client, ref.sessionId])) ??
            await rawSession(query, target, ref);
          if (await changeSessions(query, target, [physical], FENCE)) await advanceIndex(query, target.owner, run);
        };
      });
    },

    eraseSessions(tx, scope, closure, { includeDeletedSources } = {}) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        const proof = proven.get(closure);
        if (proof?.tx !== tx) throw new CoreError("raw_lineage_unavailable");
        return (query, run) => {
          const forgotten = run.forgottenText;
          run.forgottenText = undefined;
          return erase(query, run, target, proof.sessions, { includeDeletedSources, forgotten, purgeCards });
        };
      });
    },

    acceptsForgetTexts: true,

    purgeWithheld(tx, scope, facts, { includeDeletedSources, forgetTexts } = {}) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        const selected = copyArray(facts).flatMap((stored) => {
          const fact = stored.fact;
          if (fact.kind !== "text" || fact.owner !== target.owner || (fact.namespace ?? null) !== target.namespace) return [];
          const snap = validateSuppressionFact(JSON.parse(JSON.stringify(fact)));
          return snap.kind === "text" && snap.owner === target.owner && (snap.namespace ?? null) === target.namespace
            ? [/** @type {StoredFact<TextFact>} */ ({ fact: snap, ...(forgetTexts && { factId: stored.factId }) })] : [];
        });
        return async (query, run) => {
          const scanFingerprints = run.forgetFingerprints;
          const { scannedMessages } = run;
          run.forgetFingerprints = run.scannedMessages = undefined;
          /** @type {RawSourceTuple[] | undefined} */
          const deletedSources = includeDeletedSources || purgeCards ? [] : undefined;
          /** @type {import("./raw-purge.mjs").MessageAddress[] | undefined} */
          const ledgerSources = purgeCards ? [] : undefined;
          const { rawDeleted, ledgerBlanked, ledgerChanged, denied, forgotten, repeats, documents } = await purgeRawText(query, target, selected,
            { fingerprintKeys, forgetTexts, scanFingerprints, scannedMessages, keepSiblingMemories, signer: captureProofs, wholeDocuments, forgottenDocuments },
            deletedSources, ledgerSources);
          run.forgottenText = forgotten;
          if (wholeDocuments) onDocuments?.(documents);
          if (wholeDocuments && forgotten) {
            await suppressMemories(query, run, target.owner, { ...forgotten, says: repeats }, DOCUMENT_MEMORIES);
          }
          if (purgeCards && deletedSources && ledgerSources) {
            await purgeCards(query, run, target, [...deletedSources, ...ledgerSources]);
          }
          if (rawDeleted || ledgerChanged || denied) await advanceIndex(query, target.owner, run);
          return { rawDeleted, ledgerBlanked, ...(includeDeletedSources && { deletedSources }) };
        };
      });
    },

    deleteConversation(tx, scope, session) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        const ref = copySession(session);
        return async (query, run) => {
          const sessions = await conversationSessions(query, target, ref);
          const fenced = await changeSessions(query, target, sessions, FENCE);
          let claimsTerminated = false;
          for (const session of sessions) {
            if (await terminateDirectClaims(query, target.owner, session)) claimsTerminated = true;
          }
          const rawDeleted = await changeSessions(query, target, sessions, DELETE);
          const quantitiesDeleted = await dropSourceQuantities(query, target, sessions);
          const { ledgerChanged } = await scrubLedger(query, target, sessions);
          if (purgeCards) await purgeCards(query, run, target, sessions);
          if (fenced || claimsTerminated || rawDeleted || quantitiesDeleted || ledgerChanged) {
            await advanceIndex(query, target.owner, run);
          }
          return { rawDeleted };
        };
      });
    },
  };

  /** @type {SessionLineageStore} */
  const sessionLineage = {
    recordAnchors(tx, scope, session, anchors) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        const ref = copySession(session);
        const mac = /^[0-9a-f]{64}$/u;
        const proofs = copyArray(anchors).map(({ messageMac, contentMac }) => {
          if (typeof messageMac !== "string" || !mac.test(messageMac) ||
              (contentMac !== null && (typeof contentMac !== "string" || !mac.test(contentMac)))) {
            throw new CoreError("invalid_input");
          }
          return { message_mac: messageMac, content_mac: contentMac };
        });
        return (query, run) => record(query, run, target, ref, proofs, recordOptions);
      });
    },

    provenClosure(tx, scope, roots) {
      return pauseLockedWrite(tx, () => {
        const target = rawScope(copyScope(tx, scope));
        /** @type {Map<string, Set<string>>} */
        const byClient = new Map();
        for (const { client, sessionId } of copyArray(roots).map(copySession)) {
          const sessions = byClient.get(client) ?? new Set();
          sessions.add(sessionId);
          byClient.set(client, sessions);
        }
        return async (query) => {
          const members = [];
          /** @type {Map<string, Session>} */
          const physical = new Map();
          /** @type {Map<string, Session>} */
          const resolved = new Map(resolvedSessions.get(tx));
          let vertices = 0;
          for (const [client, sessions] of byClient) {
            /** @type {Map<string, string[]>} */
            const captureClients = new Map();
            for (const sessionId of sessions) {
              const ref = await rawSession(query, target, { client, sessionId });
              const group = captureClients.get(ref.client) ?? [];
              group.push(ref.sessionId);
              captureClients.set(ref.client, group);
            }
            for (const [captureClient, roots] of captureClients) {
              const { rows: [closure] } = await query(PROVEN_CLOSURE, [target.owner, captureClient, roots]);
              vertices += closure.vertex_count;
              if (closure.exceeded || vertices > MAX_LINEAGE_VERTICES ||
                  members.length + closure.session_ids.length > MAX_LINEAGE_SESSIONS) {
                throw new CoreError("lineage_closure_limit");
              }
              for (const sessionId of closure.session_ids) {
                // Core validates the closure against the memory's source client.
                members.push(Object.freeze({ client, sessionId }));
                const ref = { client: captureClient, sessionId };
                physical.set(JSON.stringify([captureClient, sessionId]), ref);
                const logical = JSON.stringify([client, sessionId]);
                const previous = resolved.get(logical);
                if (previous && previous.client !== captureClient) throw new CoreError("raw_lineage_unavailable");
                resolved.set(logical, ref);
              }
            }
          }
          const closure = /** @type {ProvenClosure} */ (/** @type {unknown} */ (Object.freeze(members)));
          proven.set(closure, { tx, sessions: [...physical.values()] });
          resolvedSessions.set(tx, resolved);
          return closure;
        };
      });
    },

    async isFenced(tx, scope, session) {
      requireLiveRun(tx);
      const source = readInput(() => ({ scope: rawScope(copyScope(tx, scope)), ...copySession(session) }));
      try {
        const verdict = await runOperation(tx, (query) => checkSourceLineage(query, source, captureProofs, hashSessionKey, false));
        const proof = verdict === "unknown" || verdict === "session-unknown" ? "unknown" :
          verdict === "id-only" ? verdict : "proven";
        return { fenced: verdict !== "allowed", proof };
      } catch {
        return { fenced: true, proof: "unknown" };
      }
    },
  };

  return { raw, sessionLineage };
}
