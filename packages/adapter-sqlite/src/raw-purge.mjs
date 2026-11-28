import { decodeJson, scrubAttestedReceipts } from "./memory-rows.mjs";
import { rawFactPolicy } from "./raw-facts.mjs";
import { decodeRawRow, rawSessionKey, rawSessionWhere } from "./raw-rows.mjs";
import { forgottenReceiptAddressDenial, receiptAddressDenial } from "./receipt-identity.mjs";
import { scopeKey } from "./storage-values.mjs";

/** @import { StoredFact } from "@cairn-ink/core" */
/** @import { CaptureMessage, DocumentCardSourceMessage, Scope } from "@cairn-ink/core/ports" */
/** @import { Session } from "./raw-rows.mjs" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */

/** @param {Connection} db @param {Scope} scope @param {(session: Session, message: CaptureMessage) => boolean} matches
 * @param {Session} [onlySession] @param {(source: DocumentCardSourceMessage) => void} [onBlank]
 */
function scrubOutbox(db, scope, matches, onlySession, onBlank) {
  const rows = db.prepare(`SELECT client_key, session_key, event_key, messages
    FROM cairn_capture_claims JOIN cairn_capture_outbox USING (owner_id, client_key, event_key)
    WHERE owner_id = ? AND namespace_key = ? AND messages IS NOT NULL
      ${onlySession ? "AND client_key = ? AND session_key = ?" : ""}`)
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

/** @param {Connection} db @param {Scope} scope @param {readonly Session[]} sessions */
export function eraseRawSessions(db, scope, sessions) {
  const list = db.prepare(`SELECT message_key FROM cairn_raw_messages WHERE ${rawSessionWhere}`);
  const remove = db.prepare(`DELETE FROM cairn_raw_messages WHERE ${rawSessionWhere}`);
  const suppress = receiptSourceDenier(db, scope);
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
 * @param {(source: DocumentCardSourceMessage) => void} [onDelete]
 * @param {(source: DocumentCardSourceMessage) => void} [onBlank]
 */
export function purgeRawMessages(db, scope, facts, hashSession, onDelete, onBlank) {
  if (!facts.length) return { rawDeleted: 0, ledgerBlanked: 0, denied: false };
  const rows = db.prepare(`SELECT * FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key = ?`)
    .all(...scopeKey(scope));
  const remove = db.prepare(`DELETE FROM cairn_raw_messages WHERE ${rawSessionWhere} AND message_key = ?`);
  const suppress = receiptSourceDenier(db, scope);
  const forget = facts.filter(({ fact }) => fact.origin === "forget");
  const denyForgotten = receiptSourceDenier(db, scope, true);
  const matches = (/** @type {Session} */ session, /** @type {CaptureMessage} */ message) =>
    rawFactPolicy(scope, session, facts, hashSession).purges(message);
  let rawDeleted = 0;
  let denied = false;
  for (const row of rows) {
    const decoded = decodeRawRow(row);
    if (forget.length && rawFactPolicy(scope, decoded, forget, hashSession).hides(decoded.message)) {
      denied = denyForgotten(decoded, decoded.message.id) || denied;
    }
    if (matches(decoded, decoded.message)) {
      suppress(decoded, decoded.message.id);
      scrubAttestedReceipts(db, scope, decoded, decoded.message.id);
      scrubAttestedReceipts(db, scope, {
        client: decoded.client, sessionId: "legacy-raw:" + hashSession(scope, decoded.client, decoded.sessionId),
      }, decoded.message.id);
      rawDeleted += Number(remove.run(...rawSessionKey(scope, decoded), row.message_key).changes);
      onDelete?.({ client: decoded.client, sessionId: decoded.sessionId, messageId: decoded.message.id });
    }
  }
  const ledgerBlanked = scrubOutbox(db, scope, (session, message) => {
    if (forget.length && rawFactPolicy(scope, session, forget, hashSession).purges(message)) {
      denied = denyForgotten(session, message.id) || denied;
    }
    return matches(session, message);
  }, undefined, onBlank);
  return { rawDeleted, ledgerBlanked, denied };
}

/** @param {Connection} db @param {Scope} scope @param {StoredFact} stored @param {SessionHasher} hashSession */
export function denyWithheldRaw(db, scope, stored, hashSession) {
  if (stored.fact.origin !== "forget" || stored.fact.kind === "identity") return;
  const rows = db.prepare("SELECT * FROM cairn_raw_messages WHERE owner_id = ? AND namespace_key = ?");
  const deny = receiptSourceDenier(db, scope, true);
  for (const row of rows.iterate(...scopeKey(scope))) {
    const source = decodeRawRow(row);
    if (rawFactPolicy(scope, source, [stored], hashSession).hides(source.message)) deny(source, source.message.id);
  }
}

/** @param {Connection} db @param {Scope} scope @param {boolean} [forget] */
function receiptSourceDenier(db, scope, forget = false) {
  const insert = db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const keys = scopeKey(scope);
  return (/** @type {Session} */ session, /** @type {string} */ messageId) => {
    const source = { ...session, messageId };
    const fingerprint = forget ? forgottenReceiptAddressDenial(source) : receiptAddressDenial(source);
    return Number(insert.run(...keys, fingerprint).changes) > 0;
  };
}
