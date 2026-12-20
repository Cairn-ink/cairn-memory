import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { scopeKey, sha256 } from "./storage-values.mjs";
import { forgottenReceiptAddressDenial, forgottenSharerReceiptDenial, receiptAddressDenial } from "./receipt-identity.mjs";

/** @import { Scope } from "@cairn-ink/core/ports" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @typedef {{client:string, sessionId:string, messageId?:string}} Target */
/** @typedef {Target & {messageId:string}} Address */
const kind = "alias-removal-v1:";
const resolved = "alias-resolved-v1:";
const fence = "alias-fence-v1:";
const exact = "alias-exact-v1:";
/** @param {string} id */
export const replacementPrefix = id => "alias-replaced-v1:" + sha256(id) + ":";
const forget = /^(?:forgotten-memory:|forget-)read-receipt-address-v1:/u;

/** @param {Target} target */
function key({client, sessionId, messageId}) {
  const requester = client === "mcp" ? "mcp:" : "other:";
  return kind + requester + (messageId === undefined ? "session:" + sha256(JSON.stringify(sessionId))
    : "message:" + sha256(JSON.stringify([sessionId, messageId])));
}

/** @param {Connection} db @param {Scope} scope @param {string[]} keys */
function persist(db, scope, keys) {
  if (!keys.length) return;
  const insert = db.prepare("INSERT OR IGNORE INTO cairn_legacy_denials VALUES (?, ?, ?)");
  for (const fingerprint of keys) insert.run(...scopeKey(scope), fingerprint);
}

/** Mark new exact forget hashes even outside reserved sessions. Otherwise a new
 * ordinary removal would look like an undecodable old digest at next open.
 * @param {Connection} db @param {Scope} scope @param {Target} target @param {string} [digest] */
export function recordRemoval(db, scope, target, digest) {
  const keys = digest ? [resolved + digest] : [];
  if (explicitSaveAlias(target)) keys.push(key(target));
  persist(db, scope, keys);
}

/** Keep only blind keys until erase. Replacing a citation is not a removal.
 * @param {Connection} db @param {Scope} scope @param {string} id @param {Address[]} receipts */
export function replacementKeys(db, scope, id, receipts) {
  const prefix = replacementPrefix(id);
  persist(db, scope, receipts.flatMap(r => explicitSaveAlias(r)
    ? [prefix + key(r), prefix + exact + receiptAddressDenial(r)] : []));
}

/** @param {Address} receipt */
export function erasedKeys(receipt) {
  const digest = forgottenSharerReceiptDenial(receipt);
  return [digest, resolved + digest, ...(explicitSaveAlias(receipt) ? [key(receipt)] : [])];
}

/** One snapshot for the entire scope, shared with receipt policy. No card
 * lookup, client enumeration or recursive expansion on the read path.
 * @param {Scope} scope @param {ReadonlySet<string>} keys @param {SessionHasher} hash */
export function aliasPolicy(scope, keys, hash) {
  const unresolved = [...keys].some(k => forget.test(k) && !keys.has(resolved + k));
  const hasFences = [...keys].some(k => k.startsWith(fence));
  const hasReplacements = [...keys].some(k => k.startsWith(exact));
  /** @param {Address} address */
  function removed(address) {
    if (!keys.size || !explicitSaveAlias(address)) return false;
    const {client, sessionId, messageId} = address;
    if (unresolved && client === "mcp") return true;
    if (hasReplacements && keys.has(exact + receiptAddressDenial(address))) return true;
    const mcp = {client: "mcp", sessionId, messageId};
    if (keys.has(key(mcp)) || keys.has(key({client: "mcp", sessionId}))) return true;
    if (client === "mcp" && (keys.has(key({...mcp, client: "other"})) ||
        keys.has(key({client: "other", sessionId})))) return true;
    return (hasFences && keys.has(fence + hash(scope, "mcp", sessionId))) ||
      keys.has(receiptAddressDenial(mcp)) || keys.has(forgottenSharerReceiptDenial(mcp)) ||
      keys.has(forgottenReceiptAddressDenial(mcp));
  }
  return removed;
}

/** Resolve old markers only under the writer lock. A stored witness survives
 * loss of both the clue and the source. Never join addresses across scopes.
 * @param {Connection} db @param {SessionHasher} hash
 * @param {(db:Connection,owner:string)=>string[]} clients */
export function recoverAliases(db, hash, clients) {
  const scopes = db.prepare(`SELECT owner_id, namespace_key FROM cairn_legacy_denials d
    WHERE (fingerprint GLOB 'forgotten-memory:read-receipt-address-v1:*'
      OR fingerprint GLOB 'forget-read-receipt-address-v1:*' OR fingerprint GLOB 'read-receipt-address-v1:*')
    AND NOT EXISTS (SELECT 1 FROM cairn_legacy_denials r WHERE r.owner_id=d.owner_id
      AND r.namespace_key=d.namespace_key AND r.fingerprint=? || d.fingerprint)
    UNION SELECT owner_id, namespace_key FROM cairn_raw_fences`).all(resolved);
  for (const {owner_id, namespace_key} of scopes) {
    const scope = {owner: String(owner_id), namespace: JSON.parse(String(namespace_key))};
    const args = scopeKey(scope);
    const digests = new Set(db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id=? AND namespace_key=?")
      .all(...args).map(row => String(row.fingerprint)));
    const fences = new Set(db.prepare("SELECT session_hash FROM cairn_raw_fences WHERE owner_id=? AND namespace_key=?")
      .all(...args).map(row => String(row.session_hash)));
    const names = ["mcp", ...clients(db, scope.owner)];
    const rows = db.prepare(`SELECT session_key, message_key FROM cairn_raw_messages WHERE owner_id=? AND namespace_key=?
      UNION SELECT session_key, message_key FROM cairn_document_card_sources WHERE owner_id=? AND namespace_key=?
      UNION SELECT session_key, message_key FROM cairn_document_card_amendments WHERE owner_id=? AND namespace_key=?
      UNION SELECT source_key -> 1, source_key -> 2 FROM cairn_receipts WHERE owner_id=? AND namespace_key=?`)
      .all(...args, ...args, ...args, ...args);
    for (const {session_key, message_key} of rows) {
      const sessionId = JSON.parse(String(session_key)), messageId = JSON.parse(String(message_key));
      for (const client of names) {
        const address = {client, sessionId, messageId};
        if (fences.size && fences.has(hash(scope, client, sessionId))) recordRemoval(db, scope, {client, sessionId});
        for (const digest of [forgottenSharerReceiptDenial(address), forgottenReceiptAddressDenial(address), receiptAddressDenial(address)]) {
          if (!digests.has(digest) || digests.has(resolved + digest)) continue;
          recordRemoval(db, scope, address, digest);
          digests.add(resolved + digest);
        }
      }
    }
  }
  return scopes.length > 0;
}
