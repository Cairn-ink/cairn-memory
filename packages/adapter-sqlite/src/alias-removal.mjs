import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { scopeKey, sha256 } from "./storage-values.mjs";
import { forgottenSharerReceiptDenial, receiptAddressDenial } from "./receipt-identity.mjs";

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

/** Preserve proof for mixed scopes. Ordinary-only stores keep their single
 * denial row. A later upgrade without proof must remain conservative.
 * @param {Connection} db @param {Scope} scope @param {Target} target @param {string} [digest] */
export function removalKeys(db, scope, target, digest) {
  const keys = digest && (explicitSaveAlias(target) || mixed(db, scope)) ? [resolved + digest] : [];
  if (explicitSaveAlias(target)) keys.push(key(target));
  return keys;
}

/** @param {Connection} db @param {Scope} scope @param {Target} target @param {string} [digest] */
export function recordRemoval(db, scope, target, digest) {
  persist(db, scope, removalKeys(db, scope, target, digest));
}

/** Keep only blind keys until erase. Replacing a citation is not a removal.
 * @param {Connection} db @param {Scope} scope @param {string} id @param {Address[]} receipts */
export function replacementKeys(db, scope, id, receipts) {
  const prefix = replacementPrefix(id);
  persist(db, scope, receipts.flatMap(r => explicitSaveAlias(r)
    ? [prefix + key(r), prefix + exact + receiptAddressDenial(r)] : []));
}

/** @param {Address} receipt @param {boolean} reserved */
export function erasedKeys(receipt, reserved) {
  const digest = forgottenSharerReceiptDenial(receipt);
  return explicitSaveAlias(receipt) ? [digest, resolved + digest, key(receipt)] : reserved ? [digest, resolved + digest] : [digest];
}

/** One snapshot for the entire scope, shared with receipt policy. No card
 * lookup, client enumeration or recursive expansion on the read path.
 * @param {Scope} scope @param {ReadonlySet<string>} keys @param {SessionHasher} hash */
export function aliasPolicy(scope, keys, hash) {
  const entries = [...keys];
  const unresolved = entries.some(k => forget.test(k) && !keys.has(resolved + k));
  const hasFences = entries.some(k => k.startsWith(fence));
  const hasReplacements = entries.some(k => k.startsWith(exact));
  const hasAddresses = entries.some(k => forget.test(k) || k.startsWith("read-receipt-address-v1:"));
  const hasMessages = entries.some(k => k.startsWith(kind + "mcp:message:") || k.startsWith(kind + "other:message:"));
  // The cache belongs to this immutable policy, never to the connection.
  // Repeated proofs for one card and its receipt share the same hashes.
  /** @type {Map<string,boolean>} */
  const messages = new Map();
  /** @type {Map<string,boolean>} */
  const sessions = new Map();
  /** @param {Address} address */
  function removed(address) {
    if (!keys.size || !explicitSaveAlias(address)) return false;
    const {client, sessionId, messageId} = address;
    if (unresolved && client === "mcp") return true;
    if (hasReplacements && keys.has(exact + receiptAddressDenial(address))) return true;
    const requester = client === "mcp" ? "both:" : "mcp:";
    const session = requester + sessionId;
    let blocked = sessions.get(session);
    if (blocked === undefined) {
      blocked = keys.has(key({client: "mcp", sessionId})) ||
        (client === "mcp" && keys.has(key({client: "other", sessionId}))) ||
        (hasFences && keys.has(fence + hash(scope, "mcp", sessionId)));
      sessions.set(session, blocked);
    }
    if (blocked || (!hasMessages && !hasAddresses)) return blocked;
    const message = requester + JSON.stringify([sessionId, messageId]);
    const known = messages.get(message);
    if (known !== undefined) return known;
    const mcp = {client: "mcp", sessionId, messageId};
    const digest = hasAddresses ? receiptAddressDenial(mcp) : undefined;
    const denied = (hasMessages && (keys.has(key(mcp)) ||
      (client === "mcp" && keys.has(key({...mcp, client: "other"}))))) ||
      (digest !== undefined && (keys.has(digest) || keys.has("forgotten-memory:" + digest) || keys.has("forget-" + digest)));
    messages.set(message, denied);
    return denied;
  }
  return removed;
}

// The identity read also selects the scopes worth watching. An old fence is
// opaque, so a later session or client name can supply its missing preimage.
// A checkpoint suppresses repeat scans, never the read-side denial itself.
const scanned = "alias-scanned-v1";
const settled = "alias-settled-v1";
// Seek directly past each scope's range of fence hashes. The outer recursion
// sees one pair of keys per scope, even for thousands of fenced sessions.
const fenceScopes = `WITH RECURSIVE scopes(pair) AS (
    SELECT (SELECT json_array(owner_id,namespace_key) FROM cairn_raw_fences
      ORDER BY owner_id, namespace_key LIMIT 1)
    UNION ALL
    SELECT (SELECT json_array(owner_id,namespace_key) FROM cairn_raw_fences
      WHERE (owner_id,namespace_key) > (pair ->> 0, pair ->> 1)
      ORDER BY owner_id, namespace_key LIMIT 1)
    FROM scopes WHERE pair IS NOT NULL)
    SELECT pair ->> 0 AS owner_id, pair ->> 1 AS namespace_key FROM scopes WHERE pair IS NOT NULL`;
const pending = `SELECT DISTINCT owner_id, namespace_key FROM cairn_legacy_denials d
    WHERE (fingerprint GLOB 'forgotten-memory:read-receipt-address-v1:*'
      OR fingerprint GLOB 'forget-read-receipt-address-v1:*' OR fingerprint GLOB 'read-receipt-address-v1:*')
    AND NOT EXISTS (SELECT 1 FROM cairn_legacy_denials r WHERE r.owner_id=d.owner_id
      AND r.namespace_key=d.namespace_key AND r.fingerprint='alias-resolved-v1:' || d.fingerprint)
    UNION SELECT * FROM (${fenceScopes})`;
const locations = [
  "SELECT owner_id, namespace_key, session_key, message_key FROM cairn_raw_messages",
  "SELECT owner_id, namespace_key, session_key, message_key FROM cairn_document_card_sources",
  "SELECT owner_id, namespace_key, session_key, message_key FROM cairn_document_card_amendments",
  "SELECT owner_id, namespace_key, source_key -> 1 AS session_key, source_key -> 2 AS message_key FROM cairn_receipts",
];
/** @param {unknown} value */
export function reservedSessionKey(value) {
  return Number(typeof value === "string" && !!explicitSaveAlias({ client: "mcp", sessionId: JSON.parse(value) }));
}

export const mixedProjection = locations.map(sql => `EXISTS(SELECT 1 FROM (${sql}) t
    WHERE t.owner_id=s.owner_id AND t.namespace_key=s.namespace_key AND cairn_reserved(session_key))`).join(" OR ");
export const recoveryProjection = `, (WITH candidates AS (${pending}) SELECT json_group_array(
    json_array(owner_id,namespace_key,CASE
      WHEN EXISTS(SELECT 1 FROM cairn_legacy_denials d WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key
        AND d.fingerprint='${settled}') THEN 'settled'
      WHEN EXISTS(SELECT 1 FROM cairn_legacy_denials d WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key
        AND d.fingerprint='${scanned}') THEN 'pending'
      WHEN ${mixedProjection} THEN 'scan'
      ELSE 'ordinary' END)) FROM candidates s) AS alias_scopes`;

/** @typedef {{pending: Set<string>, mixed: Set<string>, names: Set<string>}} OwnerState */
/** @typedef {Map<string, OwnerState>} RecoveryState */
/** @typedef {{state:RecoveryState, owner:string, sessions:Set<string>, addresses:Set<string>, clients:Set<string>}} Changes */
/** @type {WeakMap<Connection, Changes>} */
const active = new WeakMap();

/** @param {Connection} db @param {Changes} changes */
export function observeAliases(db, changes) {
  active.set(db, changes);
}

/** @param {Connection} db */
export function isServingWriter(db) {
  return active.has(db);
}

/** @param {Connection} db @param {Scope} scope */
export function mixed(db, scope) {
  const changes = active.get(db);
  const ns = JSON.stringify(scope.namespace);
  return changes?.sessions.has(ns) || changes?.state.get(scope.owner)?.mixed.has(ns);
}

/** Collect only insertions with a potential preimage, never unrelated writes.
 * @param {Connection} db @param {Scope} scope @param {{client?:string|null,sessionId?:string|null}} source */
export function aliasClue(db, scope, source) {
  const changes = active.get(db);
  if (!changes || !source.client) return;
  changes.clients.add(source.client);
  if (source.sessionId) changes.addresses.add(JSON.stringify(scope.namespace));
  if (source.sessionId && explicitSaveAlias({client:source.client, sessionId:source.sessionId})) {
    changes.sessions.add(JSON.stringify(scope.namespace));
  }
}

/** @returns {OwnerState} */
function emptyOwner() {
  return {pending: new Set(), mixed: new Set(), names: new Set()};
}

/** @param {RecoveryState} state @param {string} encoded
 * @param {(owner:string,ns:string)=>boolean} visit */
export function loadAliasScopes(state, encoded, visit) {
  for (const [owner, ns, mode] of JSON.parse(encoded)) {
    const entry = state.get(owner) ?? emptyOwner();
    state.set(owner, entry);
    if (mode !== "ordinary") entry.mixed.add(ns);
    if (mode !== "settled" && (mode !== "scan" || visit(owner, ns))) entry.pending.add(ns);
  }
}

/** @param {Changes} changes @param {(owner:string,ns:string)=>boolean} visit */
export function resolveClues({state, owner, sessions, addresses, clients}, visit) {
  if (!clients.size) return;
  const entry = state.get(owner) ?? emptyOwner();
  if (!sessions.size && !entry.pending.size) return;
  const newClient = [...clients].some(name => !entry.names.has(name));
  /** @type {string[]} */
  const complete = [];
  for (const ns of entry.pending) {
    if (sessions.has(ns) || (entry.mixed.has(ns) && (newClient || addresses.has(ns)))) {
      if (!visit(owner, ns)) complete.push(ns);
    }
  }
  // Publish only after COMMIT. A failed transaction must not consume a clue.
  return () => {
    state.set(owner, entry);
    for (const ns of complete) entry.pending.delete(ns);
    for (const ns of sessions) entry.mixed.add(ns);
    // A previously observed client may have disappeared before a new
    // address arrived. Its return is a fresh clue for that address.
    if ([...addresses].some(ns => entry.pending.has(ns))) entry.names.clear();
    if (entry.pending.size) for (const client of clients) entry.names.add(client);
  };
}

/** Resolve only under the writer lock. An ordinary address can still satisfy
 * an unresolved exact digest. Only the fence-only walk may skip it.
 * @param {Connection} db @param {Scope} scope @param {SessionHasher} hash
 * @param {(db:Connection,owner:string)=>string[]} clients */
export function recoverAliases(db, scope, hash, clients) {
  const args = scopeKey(scope);
  const digests = new Set(db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id=? AND namespace_key=?")
    .all(...args).map(row => String(row.fingerprint)));
  const fences = new Set(db.prepare("SELECT session_hash FROM cairn_raw_fences WHERE owner_id=? AND namespace_key=?")
    .all(...args).map(row => String(row.session_hash)));
  const wanted = new Set([...digests].filter(marker =>
    (forget.test(marker) || marker.startsWith("read-receipt-address-v1:")) && !digests.has(resolved + marker)));
  if (!wanted.size && !fences.size) return false;
  const columns = wanted.size ? "session_key, message_key" : "session_key";
  const rows = db.prepare(locations.map(sql => `SELECT ${columns} FROM (${sql}) WHERE owner_id=? AND namespace_key=?`)
    .join(" UNION ")).all(...args, ...args, ...args, ...args);
  const walked = new Set();
  let names;
  for (const {session_key, message_key} of rows) {
    const sessionId = JSON.parse(String(session_key));
    const visit = fences.size && !walked.has(sessionId) && explicitSaveAlias({client:"mcp", sessionId});
    if (!wanted.size && !visit) continue;
    if (visit) walked.add(sessionId);
    names ??= ["mcp", ...clients(db, scope.owner)];
    const messageId = wanted.size ? JSON.parse(String(message_key)) : undefined;
    for (const client of names) {
      if (visit && fences.delete(hash(scope, client, sessionId))) recordRemoval(db, scope, {client, sessionId});
      if (!wanted.size) continue;
      const address = {client, sessionId, messageId};
      const token = receiptAddressDenial(address);
      for (const digest of ["forgotten-memory:" + token, "forget-" + token, token]) {
        if (!wanted.delete(digest)) continue;
        const keys = [resolved + digest];
        if (explicitSaveAlias(address)) keys.push(key(address));
        persist(db, scope, keys);
      }
    }
    if (!fences.size && !wanted.size) break;
  }
  return !!(wanted.size || fences.size);
}

/** @param {Connection} db @param {Scope} scope @param {boolean} unresolved */
export function checkpointAliases(db, scope, unresolved) {
  persist(db, scope, [unresolved ? scanned : settled]);
}
