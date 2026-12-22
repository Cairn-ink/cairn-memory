import { hash as digestHex } from "node:crypto";
import { explicitSaveAlias } from "../../core/src/routing/index.mjs";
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
const scanned = "alias-scanned-v2:";
const settled = "alias-settled-v2:";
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

// A claim owns its session before the first Raw insert. A direct lease
// without an outbox stores positions on the claim.
const claims = "SELECT owner_id, namespace_key, session_key FROM cairn_capture_claims";
const addresses = [...locations,
  `SELECT owner_id, namespace_key, session_key, position.value -> 'id' AS message_key
   FROM cairn_capture_claims LEFT JOIN cairn_capture_outbox USING (owner_id,client_key,event_key),
     json_each(coalesce(messages,source_positions)) position`,
];

export const mixedProjection = [...locations, claims].map(sql => `EXISTS(SELECT 1 FROM (${sql}) t
    WHERE t.owner_id=s.owner_id AND t.namespace_key=s.namespace_key AND cairn_reserved(session_key))`).join(" OR ");
// Bind checkpoints to the exact inputs, including additions by old writers.
// A checkpoint or a recovered proof is never itself an input.
const stamp = `cairn_alias_stamp(
  (SELECT json_group_array(session_hash ORDER BY session_hash) FROM cairn_raw_fences f
    WHERE f.owner_id=s.owner_id AND f.namespace_key=s.namespace_key),
  (SELECT json_group_array(fingerprint ORDER BY fingerprint) FROM cairn_legacy_denials d
    WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key AND
      (fingerprint GLOB 'forgotten-memory:read-receipt-address-v1:*' OR
       fingerprint GLOB 'forget-read-receipt-address-v1:*' OR fingerprint GLOB 'read-receipt-address-v1:*')))`;
export const recoveryProjection = `, (WITH candidates AS (${pending}),
    stamps AS MATERIALIZED (SELECT owner_id, namespace_key, CASE WHEN EXISTS (
      SELECT 1 FROM cairn_legacy_denials d WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key
        AND (d.fingerprint GLOB '${scanned}*' OR d.fingerprint GLOB '${settled}*'))
      THEN ${stamp} END AS tag FROM candidates s)
    SELECT json_group_array(
    json_array(owner_id,namespace_key,CASE
      WHEN EXISTS(SELECT 1 FROM cairn_legacy_denials d WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key
        AND d.fingerprint='${settled}' || s.tag) THEN 'settled'
      WHEN EXISTS(SELECT 1 FROM cairn_legacy_denials d WHERE d.owner_id=s.owner_id AND d.namespace_key=s.namespace_key
        AND d.fingerprint='${scanned}' || s.tag) THEN 'pending'
      WHEN ${mixedProjection} THEN 'scan'
      ELSE 'ordinary' END)) FROM stamps s) AS alias_scopes`;

/** `unwalked` holds pending scopes taken from a checkpoint at the last open or
 * refresh. An older engine or plain SQL may have added client names or
 * reserved sessions since that scan, so none of the loaded names count as
 * walked for them until one full walk.
 * @typedef {{pending: Set<string>, mixed: Set<string>, names: Set<string>, unwalked: Set<string>}} OwnerState */
/** @typedef {Map<string, OwnerState>} RecoveryState */
/** @typedef {{state:RecoveryState, owner:string, version?:number, sessions:Set<string>, addresses:Map<string,Set<string>>, clients:Set<string>}} Changes */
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

/** The writer's facts query can sample the foreign commit counter without
 * adding a separate statement to ordinary archive and replacement.
 * @param {Connection} db @param {unknown} version */
export function observeVersion(db, version) {
  const changes = active.get(db);
  if (changes && typeof version === "number") changes.version = version;
}

/** @param {Connection} db @param {Scope} scope */
export function mixed(db, scope) {
  const changes = active.get(db);
  const ns = JSON.stringify(scope.namespace);
  return changes?.sessions.has(ns) || changes?.state.get(scope.owner)?.mixed.has(ns);
}

/** Collect only insertions with a potential preimage, never unrelated writes.
 * @param {Connection} db @param {Scope} scope
 * @param {{client?:string|null,sessionId?:string|null,messageId?:string}} source
 * @param {string} [messageId] */
export function aliasClue(db, scope, source, messageId = source.messageId) {
  const changes = active.get(db);
  if (!changes || !source.client) return;
  changes.clients.add(source.client);
  if (!source.sessionId) return;
  const ns = JSON.stringify(scope.namespace);
  if (explicitSaveAlias({client:source.client, sessionId:source.sessionId})) changes.sessions.add(ns);
  else if (!changes.state.get(scope.owner)?.pending.has(ns)) return;
  let rows = changes.addresses.get(ns);
  if (!rows) changes.addresses.set(ns, rows = new Set());
  rows.add(JSON.stringify([source.sessionId, messageId]));
}

/** @returns {OwnerState} */
function emptyOwner() {
  return {pending: new Set(), mixed: new Set(), names: new Set(), unwalked: new Set()};
}

/** @param {RecoveryState} state @param {string} encoded
 * @param {(owner:string,ns:string)=>boolean} visit */
export function loadAliasScopes(state, encoded, visit) {
  for (const [owner, ns, mode] of JSON.parse(encoded)) {
    const entry = state.get(owner) ?? emptyOwner();
    state.set(owner, entry);
    if (mode !== "ordinary") entry.mixed.add(ns);
    if (mode !== "settled" && (mode !== "scan" || visit(owner, ns))) entry.pending.add(ns);
    // A checkpoint only skips the walk at open. It never proves which client
    // names or reserved sessions that walk saw.
    if (mode === "pending") entry.unwalked.add(ns);
  }
}

/** @param {Changes} changes @param {(owner:string,ns:string,rows?:Set<string>)=>boolean} visit */
export function resolveClues({state, owner, sessions, addresses, clients}, visit) {
  if (!clients.size) return;
  const entry = state.get(owner) ?? emptyOwner();
  if (!sessions.size && !entry.pending.size) return;
  const newClient = [...clients].some(name => !entry.names.has(name));
  /** @type {string[]} */
  const complete = [], walked = /** @type {string[]} */ ([]);
  for (const ns of entry.pending) {
    const wasMixed = entry.mixed.has(ns);
    if (!wasMixed && !sessions.has(ns)) continue;
    const full = newClient || entry.unwalked.has(ns);
    if (!wasMixed || full || addresses.has(ns)) {
      // A new client, or a scope not walked since open or refresh, can
      // resolve any prior address. Otherwise a known client only needs this
      // transaction's session/message pairs tested.
      if (!visit(owner, ns, wasMixed && !full ? addresses.get(ns) : undefined)) complete.push(ns);
      if (!wasMixed || full) walked.push(ns);
    }
  }
  // Publish only after COMMIT. A failed transaction must not consume a clue.
  return () => {
    state.set(owner, entry);
    for (const ns of walked) entry.unwalked.delete(ns);
    for (const ns of complete) entry.pending.delete(ns);
    for (const ns of sessions) entry.mixed.add(ns);
    if (entry.names.size) for (const client of clients) entry.names.add(client);
  };
}

/** Resolve only under the writer lock. An ordinary address can still satisfy
 * an unresolved exact digest. Only the fence-only walk may skip it.
 * @param {Connection} db @param {Scope} scope @param {SessionHasher} hash
 * @param {(db:Connection,owner:string)=>string[]} clients
 * @param {Set<string>} [added] */
export function recoverAliases(db, scope, hash, clients, added) {
  const args = scopeKey(scope);
  const digests = new Set(db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id=? AND namespace_key=?")
    .all(...args).map(row => String(row.fingerprint)));
  const fences = new Set(db.prepare("SELECT session_hash FROM cairn_raw_fences WHERE owner_id=? AND namespace_key=?")
    .all(...args).map(row => String(row.session_hash)));
  const wanted = new Set([...digests].filter(marker =>
    (forget.test(marker) || marker.startsWith("read-receipt-address-v1:")) && !digests.has(resolved + marker)));
  if (!wanted.size && !fences.size) return false;
  const sources = wanted.size ? addresses : [...locations, claims];
  const columns = wanted.size ? "session_key, message_key" : "session_key";
  const rows = added ? Array.from(added, pair => {
    const [session, message] = JSON.parse(pair);
    return {session_key: JSON.stringify(session), message_key: JSON.stringify(message)};
  }) : db.prepare(sources.map(sql => `SELECT ${columns} FROM (${sql}) WHERE owner_id=? AND namespace_key=?`)
    .join(" UNION ")).all(...sources.flatMap(() => args));
  const walked = new Set();
  const suffixes = new Set([...wanted].map(marker => marker.slice(-64)));
  // Factor the canonical JSON tuple at the comma. Reuse the encoded client
  // across addresses and the encoded pair across clients during upgrade.
  const names = ["mcp", ...clients(db, scope.owner)].map(client => ({client, prefix:"[" + JSON.stringify(client) + ","}));
  for (const {session_key, message_key} of rows) {
    const sessionId = JSON.parse(String(session_key));
    const visit = fences.size && !walked.has(sessionId) && explicitSaveAlias({client:"mcp", sessionId});
    if (!wanted.size && !visit) continue;
    if (visit) walked.add(sessionId);
    const messageId = wanted.size && message_key != null ? JSON.parse(String(message_key)) : null;
    const pair = messageId === null ? null : JSON.stringify([sessionId, messageId]).slice(1);
    for (const {client, prefix} of names) {
      if (visit && fences.delete(hash(scope, client, sessionId))) recordRemoval(db, scope, {client, sessionId});
      if (!wanted.size || pair === null || !suffixes.has(digestHex("sha256", prefix + pair))) continue;
      // Confirm matches with the same identity function used for writes.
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
  db.prepare(`WITH s(owner_id,namespace_key) AS (VALUES (?,?))
    INSERT OR IGNORE INTO cairn_legacy_denials SELECT owner_id,namespace_key,? || ${stamp} FROM s`)
    .run(...scopeKey(scope), unresolved ? scanned : settled);
}
