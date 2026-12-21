import { isServingWriter, mixedProjection, removalKeys } from "./alias-removal.mjs";
import { decodeJson, scrubAttestedReceipts } from "./memory-rows.mjs";
import { forgetTextFacts, rawFactPolicy } from "./raw-facts.mjs";
import { decodeRawRow, rawRows, rawSessionKey, rawSessionWhere } from "./raw-rows.mjs";
import { forgottenLogicalAddressDenial, forgottenReceiptAddressDenial, receiptAddressDenial } from "./receipt-identity.mjs";
import { scopeKey } from "./storage-values.mjs";

/** @import { StoredFact } from "@cairn-ink/core" */
/** @import { CaptureMessage, DocumentCardSourceMessage, Scope } from "@cairn-ink/core/ports" */
/** @import { Session } from "./raw-rows.mjs" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */

/** @param {Connection} db @param {boolean} [onlySession] */
function outboxQuery(db, onlySession) {
  return db.prepare(`SELECT client_key, session_key, event_key, messages
    FROM cairn_capture_claims JOIN cairn_capture_outbox USING (owner_id, client_key, event_key)
    WHERE owner_id = ? AND namespace_key = ? AND messages IS NOT NULL
      ${onlySession ? "AND client_key = ? AND session_key = ?" : ""}`);
}

/** @param {Connection} db @param {Scope} scope @param {SessionHasher} [legacyHashSession]
 * @param {Set<string>} [deleted]
 */
function archivedSourceLookup(db, scope, legacyHashSession, deleted) {
  const lookup = db.prepare(`SELECT 1 FROM cairn_raw_messages WHERE ${rawSessionWhere} AND message_key = ?`);
  const has = (/** @type {Session} */ session, /** @type {string} */ messageId) =>
    !!lookup.get(...rawSessionKey(scope, session), JSON.stringify(messageId)) ||
    deleted?.has(receiptAddressDenial({ ...session, messageId }));
  return (/** @type {Session} */ session, /** @type {string} */ messageId) => {
    if (has(session, messageId)) return true;
    if (!legacyHashSession) return false;
    const { client, sessionId } = session;
    const opaque = "legacy-raw:" + legacyHashSession(scope, client, sessionId);
    return opaque !== sessionId && has({ client, sessionId: opaque }, messageId);
  };
}

/** @param {Connection} db @param {Scope} scope @param {StoredFact[]} facts @param {SessionHasher} hashSession
 * @param {boolean} [legacyRawHashing]
 */
export function denyForgottenTextSources(db, scope, facts, hashSession, legacyRawHashing) {
  if (!facts.length) return;
  const deny = receiptSourceDenier(db, scope, true);
  const keys = scopeKey(scope);
  const denied = db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?");
  const hasArchive = archivedSourceLookup(db, scope, legacyRawHashing ? hashSession : undefined);
  /** @param {Session} session @param {string} messageId */
  const alreadyDenied = (session, messageId) =>
    !!denied.get(...keys, forgottenReceiptAddressDenial({ ...session, messageId }));
  /** @type {Session | undefined} */
  let session;
  /** @type {ReturnType<typeof rawFactPolicy> | undefined} */
  let policy;
  for (const row of rawRows(db, scope)) {
    const archived = decodeRawRow(row);
    const { message } = archived;
    if (alreadyDenied(archived, message.id)) continue;
    if (!policy || session?.client !== archived.client || session.sessionId !== archived.sessionId) {
      session = archived;
      policy = rawFactPolicy(scope, session, facts, hashSession);
    }
    if (policy.hides(message)) deny(archived, message.id);
  }
  for (const row of outboxQuery(db).iterate(...scopeKey(scope))) {
    const session = { client: decodeJson(row.client_key), sessionId: decodeJson(row.session_key) };
    const policy = rawFactPolicy(scope, session, facts, hashSession);
    for (const message of /** @type {CaptureMessage[]} */ (decodeJson(row.messages))) {
      if (message.content !== "" && !hasArchive(session, message.id) &&
          !alreadyDenied(session, message.id) && policy.hides(message)) deny(session, message.id);
    }
  }
}

/** @param {Connection} db @param {Scope} scope @param {(session: Session, message: CaptureMessage) => boolean} matches
 * @param {Session} [onlySession] @param {(source: DocumentCardSourceMessage) => void} [onBlank]
 */
function scrubOutbox(db, scope, matches, onlySession, onBlank) {
  const rows = outboxQuery(db, !!onlySession)
    .all(...(onlySession ? rawSessionKey(scope, onlySession) : scopeKey(scope)));
  const update = db.prepare(`UPDATE cairn_capture_outbox SET messages = ?
    WHERE owner_id = ? AND client_key = ? AND event_key = ?`);
  let ledgerBlanked = 0;
  for (const row of rows) {
    const session = { client: decodeJson(row.client_key), sessionId: decodeJson(row.session_key) };
    /** @type {CaptureMessage[]} */
    const messages = decodeJson(row.messages);
    const before = ledgerBlanked;
    for (const message of messages) {
      if (message.content !== "" && matches(session, message)) {
        // Retain the position and provenance for a retry and for ID-only proof.
        message.content = "";
        ledgerBlanked++;
        onBlank?.({ ...session, messageId: message.id });
      }
    }
    if (ledgerBlanked !== before) update.run(JSON.stringify(messages), scope.owner, row.client_key, row.event_key);
  }
  return ledgerBlanked;
}

/** @param {Connection} db @param {Scope} scope @param {readonly Session[]} sessions
 * @param {{sessionFenced?: boolean}} [options] */
export function eraseRawSessions(db, scope, sessions, { sessionFenced = false } = {}) {
  const list = db.prepare(`SELECT message_key FROM cairn_raw_messages WHERE ${rawSessionWhere}`);
  const remove = db.prepare(`DELETE FROM cairn_raw_messages WHERE ${rawSessionWhere}`);
  // deleteConversation already persisted a requester proof covering every
  // message, including late arrivals. Keep the physical denials exactly as
  // before. A standalone erase still needs individual alias proofs.
  const suppress = receiptSourceDenier(db, scope, false, sessionFenced);
  let rawDeleted = 0;
  let ledgerBlanked = 0;
  for (const session of sessions) {
    scrubAttestedReceipts(db, scope, session);
    for (const { message_key } of list.iterate(...rawSessionKey(scope, session))) {
      suppress(session, decodeJson(message_key));
    }
    rawDeleted += Number(remove.run(...rawSessionKey(scope, session)).changes);
    ledgerBlanked += scrubOutbox(db, scope, () => true, session);
  }
  return { rawDeleted, ledgerBlanked };
}

/** @param {Connection} db @param {Scope} scope @param {StoredFact[]} facts @param {SessionHasher} hashSession
 * @param {{legacyRawHashing?: boolean, onDelete?: (source: DocumentCardSourceMessage) => void,
 *   onBlank?: (source: DocumentCardSourceMessage) => void}} [options]
 */
export function purgeRawMessages(db, scope, facts, hashSession, { legacyRawHashing, onDelete, onBlank } = {}) {
  if (!facts.length) return { rawDeleted: 0, ledgerBlanked: 0, denied: false };
  const rows = db.prepare(`SELECT * FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key = ?`)
    .all(...scopeKey(scope));
  const remove = db.prepare(`DELETE FROM cairn_raw_messages WHERE ${rawSessionWhere} AND message_key = ?`);
  const suppress = receiptSourceDenier(db, scope);
  const forget = forgetTextFacts(facts);
  const denyForgotten = receiptSourceDenier(db, scope, true);
  // Deleting an archive in this pass does not let its outbox copies set the verdict.
  const deleted = new Set();
  const hasArchive = archivedSourceLookup(db, scope, legacyRawHashing ? hashSession : undefined, deleted);
  let rawDeleted = 0;
  let denied = false;
  /** @param {Session} session @param {CaptureMessage} message @param {boolean} canDeny */
  function matches(session, message, canDeny) {
    if (canDeny && forget.length && rawFactPolicy(scope, session, forget, hashSession).purges(message)) {
      denied = denyForgotten(session, message.id) || denied;
    }
    return rawFactPolicy(scope, session, facts, hashSession).purges(message);
  }
  for (const row of rows) {
    const decoded = decodeRawRow(row);
    if (matches(decoded, decoded.message, true)) {
      if (forget.length) deleted.add(receiptAddressDenial({ ...decoded, messageId: decoded.message.id }));
      suppress(decoded, decoded.message.id);
      scrubAttestedReceipts(db, scope, decoded, decoded.message.id);
      scrubAttestedReceipts(db, scope, {
        client: decoded.client, sessionId: "legacy-raw:" + hashSession(scope, decoded.client, decoded.sessionId),
      }, decoded.message.id);
      rawDeleted += Number(remove.run(...rawSessionKey(scope, decoded), row.message_key).changes);
      onDelete?.({ client: decoded.client, sessionId: decoded.sessionId, messageId: decoded.message.id });
    }
  }
  const ledgerBlanked = scrubOutbox(db, scope, (session, message) =>
    matches(session, message, forget.length > 0 && !hasArchive(session, message.id)), undefined, onBlank);
  return { rawDeleted, ledgerBlanked, denied };
}

/** @param {Connection} db @param {Scope} scope @param {boolean} [forget] @param {boolean} [sessionFenced] */
export function receiptSourceDenier(db, scope, forget = false, sessionFenced = false) {
  const insert = db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const keys = scopeKey(scope);
  return (/** @type {Session} */ session, /** @type {string} */ messageId) => {
    const source = { ...session, messageId };
    if (sessionFenced) return Number(insert.run(...keys, receiptAddressDenial(source)).changes) > 0;
    const fingerprint = forget ? forgottenReceiptAddressDenial(source) : receiptAddressDenial(source);
    // Keep the exact denial and any proof in one statement. A reopened
    // scope may have reserved rows but no pending upgrade work.
    const extra = removalKeys(db, scope, source, fingerprint);
    const result = extra.length
      ? db.prepare("INSERT OR IGNORE INTO cairn_legacy_denials SELECT ?, ?, value FROM json_each(?)")
        .run(...keys, JSON.stringify([fingerprint, ...extra]))
      // An ordinary physical delete cannot match a reserved address. Only
      // unresolved forget digests participate in the scope-wide veto.
      : forget && isServingWriter(db)
        ? db.prepare(`WITH s(owner_id, namespace_key, fingerprint) AS (VALUES (?, ?, ?))
            INSERT OR IGNORE INTO cairn_legacy_denials SELECT * FROM s
            UNION ALL SELECT owner_id, namespace_key, 'alias-resolved-v1:' || fingerprint FROM s
            WHERE ${mixedProjection}`).run(...keys, fingerprint)
        : insert.run(...keys, fingerprint);
    const inserted = Number(result.changes) > 0;
    if (forget && source.client !== "mcp" && source.sessionId.startsWith("mcp-save:")) {
      // Only physical Raw can use this digest to match an arbitrary logical client.
      return Number(insert.run(...keys, forgottenLogicalAddressDenial(source)).changes) > 0 || inserted;
    }
    return inserted;
  };
}
