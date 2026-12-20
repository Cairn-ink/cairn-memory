import { explicitSaveAlias, hasMaskEvidence } from "../../core/src/routing/index.mjs";
import { receiptExcerpt } from "../../core/src/index.mjs";
import { memoRead } from "./read-memo.mjs";
import { withMaskRead } from "./masked-read.mjs";
import { decodeJson, readEntry } from "./memory-rows.mjs";
import { importTextBlocked, rawFactPolicy } from "./raw-facts.mjs";
import { hasRawFence } from "./raw-lineage.mjs";
import { decodeRawRow, readRawRow } from "./raw-rows.mjs";
import { receiptExcerptDenial, receiptIdentityKey } from "./receipt-identity.mjs";
import { scopeKey, sha256 } from "./storage-values.mjs";
import { readFacts, scopedSuppression } from "./suppressions.mjs";

/** @import { DocumentCardSourceMessage, Receipt, Scope } from "@cairn-ink/core/ports" */
/** @import { StoredFact } from "@cairn-ink/core" */
/** @import { RawRow } from "./raw-rows.mjs" */
/** @import { Connection } from "./storage-values.mjs" */
/** @import { StoredReceipt } from "./receipt-identity.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { MaskRead, RegroupReceiptTextChecks } from "./masked-read.mjs" */
/** @typedef {MaskRead | false} ReceiptMaskRead */
/** @typedef {ReturnType<typeof scopedSuppression>} Policy */
/** @typedef {(scope: Scope, policy: Policy, address: DocumentCardSourceMessage, row: RawRow) => boolean} CardRootWithhold */
/** @typedef {Pick<StoredReceipt, "legacy" | "legacyRawAncestryEmpty">} LegacyAttestation */
/** @template {ReceiptMaskRead | undefined} M
 * @typedef {[Connection, Scope, Policy, Receipt, string | undefined, string | undefined,
 * LegacyAttestation?, string?, ReadonlySet<StoredFact>?, ((row: RawRow) => void)?, RawRow?, M?, RegroupReceiptTextChecks?]} ReceiptCheck */

/** Evaluate a retained receipt or bare address inside the caller's transaction.
 * @param {SessionHasher} hashSession
 * @param {ReturnType<typeof import("./raw-lineage.mjs").createRawLineage>} lineage
 * @param {MigratedRawPolicy} [migratedRaw]
 */
export function createReceiptReadSafety(hashSession, lineage, migratedRaw) {
  // Keep database handles and verdicts local to the synchronous projection.
  // Only materialized evidence can survive replay in a read-only transaction.
  /** @type {WeakMap<Policy, ReturnType<typeof sourceIndex>>} */
  const indexes = new WeakMap();

  function evidenceIndex() {
    /** @type {Map<string, RawRow[]>} */
    const turns = new Map();
    /** @type {Map<string, string[]>} */
    const aliases = new Map();
    /** @type {Map<string, {namespace: Scope["namespace"], hash: string, proof: string}[]>} */
    const roots = new Map();
    /** @type {Map<string, DocumentCardSourceMessage[]>} */
    const receipts = new Map();
    /** @type {Map<string, string>} */
    const messageTags = new Map();
    return { turns, aliases, roots, receipts, messageTags, incomplete: false };
  }
  /** @type {WeakMap<object, ReturnType<typeof evidenceIndex>>} */
  const snapshots = new WeakMap();

  /** @param {Connection} db @param {Scope} scope @param {Policy} policy */
  function sourceIndex(db, scope, policy) {
    const { owner } = scope;
    // This adapter has no signing provider. Decide once per scoped fact
    // set, before preparing spellings for any of its cited turns.
    const unavailable = new WeakSet();
    /** @param {readonly StoredFact[]} facts */
    const masks = facts => {
      const marked = facts.filter(({ fact }) =>
        fact.kind === "text" && fact.origin === "forget" && hasMaskEvidence(fact));
      if (marked.some(({ fact }) => fact.kind === "text" &&
          (fact.text.keyId || fact.text.digests.some(d => d.keyId)))) unavailable.add(marked);
      return marked;
    };
    const keys = scopeKey(scope);
    const facts = masks(policy.facts);
    const page = 128;
    // Writers have no read memo, so each projection gets a fresh token.
    const token = memoRead(db, sourceIndex, keys, () => ({}));
    const data = snapshots.get(token) ?? evidenceIndex();
    snapshots.set(token, data);
    const { turns, aliases, roots, receipts, messageTags } = data;
    /** @type {Map<Scope["namespace"], StoredFact[]>} */
    const scopedFacts = new Map([[scope.namespace, facts]]);
    /** @param {DocumentCardSourceMessage} address */
    const keyOf = ({ client, sessionId, messageId }) => JSON.stringify([client, sessionId, messageId]);
    // An archive proves an address, but the retained admissions at that
    // address may contain different text. Keep each lookup scoped to its batch.
    /** @param {Scope} target @param {string} batch @param {Map<string, RawRow[]>} byAddress */
    function appendAdmissions(target, batch, byAddress) {
      for (const record of db.prepare(`WITH sessions AS (
          SELECT DISTINCT value ->> 0 AS c, value ->> 1 AS s FROM json_each(?))
        SELECT client_key, session_key, messages FROM sessions CROSS JOIN cairn_capture_claims
        JOIN cairn_capture_outbox USING (owner_id, client_key, event_key)
        WHERE owner_id = ? AND namespace_key = ? AND client_key = c AND session_key = s
          AND messages IS NOT NULL`).iterate(batch, ...scopeKey(target))) {
        const client = decodeJson(record.client_key), sessionId = decodeJson(record.session_key);
        for (const message of decodeJson(record.messages)) {
          const key = keyOf({ client, sessionId, messageId: message.id });
          const copies = byAddress.get(key);
          if (!copies?.some(row => row.message.content === message.content && row.message.role === message.role)) {
            copies?.push({ client, sessionId, message });
          }
        }
      }
    }

    /** @param {Scope} target @param {DocumentCardSourceMessage} address */
    function sourceClients(target, address) {
      const { client, sessionId, messageId } = address;
      const alias = explicitSaveAlias(address);
      const keys = scopeKey(target);
      const clients = alias === "non-mcp" ? db.prepare(`SELECT client_key FROM cairn_raw_messages
        WHERE owner_id = ? AND namespace_key = ? AND session_key = ? AND message_key = ?
        UNION SELECT client_key FROM cairn_capture_claims
        WHERE owner_id = ? AND namespace_key = ? AND session_key = ?`)
        .all(...keys, JSON.stringify(sessionId), JSON.stringify(messageId), ...keys, JSON.stringify(sessionId))
        .map(row => String(row.client_key)) : alias ? [JSON.stringify(alias)] : [];
      return new Set([JSON.stringify(client), ...clients]);
    }

    /** @param {DocumentCardSourceMessage[]} addresses */
    function load(addresses) {
      const wanted = new Map();
      for (const address of addresses) {
        const original = keyOf(address);
        if (aliases.has(original)) continue;
        const { sessionId, messageId } = address;
        const copies = [];
        for (const encoded of sourceClients(scope, address)) {
          const key = keyOf({ client: decodeJson(encoded), sessionId, messageId });
          copies.push(key);
          if (!turns.has(key)) wanted.set(key, [encoded, JSON.stringify(sessionId), JSON.stringify(messageId)]);
        }
        aliases.set(original, copies);
      }
      if (!wanted.size) return;
      const batch = JSON.stringify([...wanted.values()]);
      /** @type {Map<string, RawRow[]>} */
      const loaded = new Map();
      for (const key of wanted.keys()) loaded.set(key, []);
      for (const record of db.prepare(`SELECT r.* FROM json_each(?) q CROSS JOIN cairn_raw_messages r
        WHERE r.owner_id = ? AND r.namespace_key = ? AND r.client_key = q.value ->> 0
          AND r.session_key = q.value ->> 1 AND r.message_key = q.value ->> 2`).iterate(batch, ...keys)) {
        const row = decodeRawRow(record);
        loaded.get(keyOf({ ...row, messageId: row.message.id }))?.push(row);
      }
      appendAdmissions(scope, batch, loaded);
      for (const [key, copies] of loaded) turns.set(key, copies);
      const tags = new Map();
      for (const [key, [client, , id]] of wanted) {
        const tag = lineage.messageTagFor(owner, decodeJson(client), decodeJson(id));
        messageTags.set(key, tag);
        if (!roots.has(tag)) tags.set(tag, [client, tag]);
      }
      for (const tag of tags.keys()) roots.set(tag, []);
      if (tags.size) for (const record of db.prepare(`SELECT message_tag, namespace_key, session_hash, proof
        FROM json_each(?) q CROSS JOIN cairn_raw_anchors
        WHERE owner_id = ? AND client_key = q.value ->> 0 AND message_tag = q.value ->> 1`)
        .iterate(JSON.stringify([...tags.values()]), owner)) {
        roots.get(String(record.message_tag))?.push({ namespace: decodeJson(record.namespace_key),
          hash: String(record.session_hash), proof: String(record.proof) });
      }
    }
    /** @param {Scope} target @param {RawRow} row @param {StoredFact[]} facts @param {MaskRead} check */
    function blocked(target, row, facts, check) {
      const { client, sessionId, message: { id, content } } = row;
      return !content || (facts.length > 0 && check(target, facts, content, false,
        ["delivery", scope.namespace, client, sessionId, id], unavailable.has(facts) || undefined));
    }

    // Each synchronous mask collector owns its queue. Replay and separate
    // linked-card collectors must enqueue their own comparisons.
    /** @type {WeakMap<MaskRead, Map<string, boolean>>} */
    const checked = new WeakMap();
    /** @param {DocumentCardSourceMessage} address @param {MaskRead} check */
    function source(address, check) {
      if (data.incomplete) return true;
      let byAddress = checked.get(check);
      if (!byAddress) checked.set(check, byAddress = new Map());
      const key = JSON.stringify([address.client, address.sessionId, address.messageId]);
      const known = byAddress.get(key);
      if (known !== undefined) return known;
      const hidden = resolve(address, check);
      byAddress.set(key, hidden);
      return hidden;
    }

    /** @param {DocumentCardSourceMessage} address @param {MaskRead} check */
    function resolve(address, check) {
      const { client, sessionId, messageId } = address;
      if (!client || !sessionId || !messageId) return true;
      const key = keyOf(address);
      if (!aliases.has(key)) {
        try { load([address]); } catch (error) {
          data.incomplete = true;
          snapshots.delete(token);
          throw error;
        }
      }
      const copies = (aliases.get(key) ?? []).flatMap(id => turns.get(id) ?? []);
      if (!copies.length) {
        const tag = lineage.messageTagFor(owner, client, messageId);
        return roots.get(tag)?.some(root => root.namespace === scope.namespace &&
          root.hash === hashSession(scope, client, sessionId)) ?? false;
      }
      for (const row of copies) {
        if (blocked(scope, row, facts, check)) return true;
        const tag = messageTags.get(keyOf({ client: row.client, sessionId: row.sessionId, messageId }));
        if (!tag || !roots.has(tag)) return true;
        if (!roots.get(tag)?.length) continue;
        const [[, proof]] = lineage.proofs(owner, row.client, [row.message]);
        for (const root of roots.get(tag) ?? []) {
          if (root.proof && root.proof !== proof) continue;
          if (root.namespace === scope.namespace && root.hash === hashSession(scope, row.client, sessionId)) continue;
          const target = { owner, namespace: root.namespace };
          let ancestor = scopedFacts.get(root.namespace);
          if (!ancestor) scopedFacts.set(root.namespace, ancestor = masks(readFacts(db, target)));
          const matches = db.prepare(`SELECT * FROM cairn_raw_messages WHERE owner_id = ?
            AND namespace_key = ? AND client_key = ? AND message_key = ?`)
            .all(...scopeKey(target), JSON.stringify(row.client), JSON.stringify(messageId))
            .map(decodeRawRow).filter(copy => hashSession(target, copy.client, copy.sessionId) === root.hash);
          // A missing or ambiguous proof is transient. Preserve that disposition
          // even for a collector with no local facts (a marked personal root).
          if (matches.length !== 1 || !root.proof || matches[0].message.content !== row.message.content) {
            return check(target, ancestor, row.message.content, false, undefined, true);
          }
          const rootTurn = matches[0];
          // Authenticate the exact archive first. Aliases contribute evidence
          // at that session, but cannot establish the root on their own.
          const rootAddress = { client: rootTurn.client, sessionId: rootTurn.sessionId, messageId };
          const batch = [];
          /** @type {Map<string, RawRow[]>} */
          const byAddress = new Map();
          for (const encoded of sourceClients(target, rootAddress)) {
            const address = { ...rootAddress, client: decodeJson(encoded) };
            const archive = address.client === rootTurn.client ? rootTurn : readRawRow(db, target, address, messageId);
            batch.push([encoded, JSON.stringify(rootTurn.sessionId)]);
            byAddress.set(keyOf(address), archive ? [archive] : []);
          }
          appendAdmissions(target, JSON.stringify(batch), byAddress);
          for (const rows of byAddress.values()) for (const copy of rows) {
            if (copy.message.role !== row.message.role || blocked(target, copy, ancestor, check)) return true;
          }
        }
      }
      return false;
    }
    const invalid = new Set();
    /** @param {string[]} ids */
    function prime(ids) {
      try {
        collect(ids);
      } catch {
        // Never use an incomplete page as negative evidence.
        data.incomplete = true;
        snapshots.delete(token);
        for (const id of ids) invalid.add(id);
      }
    }
    /** @param {string[]} ids */
    function collect(ids) {
      const needed = ids.filter(id => !receipts.has(id));
      if (!needed.length) return;
      for (const id of needed) receipts.set(id, []);
      const query = db.prepare(`SELECT memory_id, ordinal, body FROM cairn_receipts
        WHERE owner_id = ? AND namespace_key = ? AND memory_id IN (SELECT value FROM json_each(?))
        AND (memory_id, ordinal) > (?, ?) ORDER BY memory_id, ordinal LIMIT ?`);
      let after = "", ordinal = 0;
      const json = JSON.stringify(needed);
      while (true) {
        const rows = query.all(...keys, json, after, ordinal, page);
        const batch = [];
        for (const row of rows) {
          after = String(row.memory_id);
          ordinal = Number(row.ordinal);
          const receipt = /** @type {StoredReceipt} */ (decodeJson(row.body));
          const sessions = [receipt.sessionId, ...(receipt.legacy?.spans ?? []).map(span => span.sessionId)];
          if (receipt.legacy && /^s1:[0-9a-f]{64}$/u.test(receipt.sessionId)) sessions.push("legacy-raw:" + receipt.sessionId.slice(3));
          for (const sessionId of sessions) {
            const address = { client: receipt.client, sessionId, messageId: receipt.messageId };
            receipts.get(after)?.push(address);
            batch.push(address);
          }
        }
        load(batch);
        if (rows.length < page) break;
      }
    }
    /** @param {string} id @param {MaskRead} check */
    function memory(id, check) {
      if (!receipts.has(id)) prime([id]);
      return data.incomplete || invalid.has(id) || (receipts.get(id)?.some(address => source(address, check)) ?? true);
    }
    return { source, memory, prime };
  }

  /** @template T @param {Connection} db @param {Scope} scope @param {Policy} policy
   * @param {Iterable<T>} rows @param {(row:T) => string} id */
  receiptReadSafety.deliveryRows = function* (db, scope, policy, rows, id) {
    if (!policy.ownerMarked) return yield* rows;
    let index = indexes.get(policy);
    if (!index) indexes.set(policy, index = sourceIndex(db, scope, policy));
    const batch = [];
    for (const row of rows) {
      batch.push(row);
      if (batch.length < 128) continue;
      index.prime(batch.map(id));
      yield* batch;
      batch.length = 0;
    }
    index.prime(batch.map(id));
    yield* batch;
  };

  /** @param {Connection} db @param {Scope} scope @param {Policy} policy @param {Iterable<string>} ids */
  receiptReadSafety.primeDelivery = (db, scope, policy, ids) => {
    if (!policy.ownerMarked) return;
    for (const _ of receiptReadSafety.deliveryRows(db, scope, policy, ids, id => id)) {
      // Drain the candidate page while the synchronous port is open.
    }
  };

  /** @param {Connection} db @param {Scope} scope @param {Policy} policy
   * @param {string | DocumentCardSourceMessage} subject @param {ReceiptMaskRead} check */
  receiptReadSafety.deliveryHidden = (db, scope, policy, subject, check) => {
    if (!policy.ownerMarked || !check) return false;
    try {
      let index = indexes.get(policy);
      if (!index) indexes.set(policy, index = sourceIndex(db, scope, policy));
      return typeof subject === "string" ? index.memory(subject, check) : index.source(subject, check);
    } catch (error) {
      // A regroup writer must request a new snapshot on a cache miss.
      if (error && typeof error === "object" && "code" in error && error.code === "topic_index_moved") throw error;
      return true;
    }
  };

  /** @param {CardRootWithhold | undefined} cardRootWithheld
   * @param {Connection} db @param {Scope} scope @param {Policy} policy @param {Receipt} receipt
   * @param {string | undefined} key @param {string | undefined} legacyKey
   * @param {LegacyAttestation} [stored]
   * @param {string} [memoryId]
   * @param {ReadonlySet<StoredFact>} [correctionFacts]
   * @param {(row: RawRow) => void} [onVisibleArchive]
   * @param {RawRow} [visibleSource] A Raw search row that already passed the direct and lineage checks in this scope and transaction.
   * @param {ReceiptMaskRead} [maskedRead]
   * @param {RegroupReceiptTextChecks} [regroupText]
   * @returns {boolean | "masked"}
   */
  function checkReceipt(cardRootWithheld, db, scope, policy, receipt, key, legacyKey, stored, memoryId,
    correctionFacts, onVisibleArchive, visibleSource, maskedRead, regroupText) {
    const { client, sessionId, messageId, role, excerpt, occurredAtMs } = receipt;
    const textFacts = correctionFacts ? policy.facts.filter(stored => !correctionFacts.has(stored)) : policy.facts;
    if (!client || !sessionId || !messageId || (role !== "user" && role !== "assistant")) return false;
    if (excerpt !== undefined && (!key || receiptIdentityKey(receipt) !== key || receiptExcerpt(excerpt) !== excerpt)) return false;
    const attested = legacyKey !== undefined && stored?.legacy?.root === "legacy-attested" &&
      (!migratedRaw || typeof stored.legacyRawAncestryEmpty === "boolean");
    const historical = attested && memoryId && excerpt !== undefined && policy.legacy.has(sha256(excerpt.toLowerCase()))
      ? readEntry(db, scope, memoryId) : undefined;
    const retirement = historical?.row.historical && historical.row.text === excerpt &&
      historical.legacyHash === "sha256:" + historical.historyHash ? historical.historyHash : undefined;
    if (policy.withholdsReceipt(receipt, key, legacyKey) || (excerpt !== undefined &&
        ((excerpt.length >= 799 && policy.legacy.has(receiptExcerptDenial(excerpt))) ||
        blocksExcerpt(excerpt)))) return false;

    /** @param {string} content */
    function blocksExcerpt(content) {
      return regroupText ? regroupText.excerpt(textFacts, policy.legacy, content, retirement,
        () => importTextBlocked(textFacts, content, policy.legacy, retirement)) :
        importTextBlocked(textFacts, content, policy.legacy, retirement);
    }
    if (hasRawFence(db, scope, hashSession(scope, client, sessionId))) return false;
    const addressOnly = excerpt === undefined;
    const rootSessions = legacyKey && migratedRaw ? [
      ...(/^s1:[0-9a-f]{64}$/u.test(sessionId) ? ["legacy-raw:" + sessionId.slice(3)] : []),
      ...(stored?.legacy?.spans ?? []).map(root => root.sessionId),
    ] : [];
    for (const sessionId of rootSessions) {
      const root = { ...receipt, sessionId };
      if (hasRawFence(db, scope, hashSession(scope, client, sessionId)) ||
          policy.withholdsReceipt(root) || migratedRaw?.blocksSpan(db, scope, root, messageId)) return false;
    }
    const session = rootSessions.length ? { client, sessionId: rootSessions[0] }
      : addressOnly || legacyKey ? migratedRaw?.storageSession(db, scope, receipt) ?? receipt : receipt;
    const sameSource = visibleSource && visibleSource.client === session.client && visibleSource.sessionId === session.sessionId &&
      visibleSource.message.id === messageId && visibleSource.message.role === role;
    const archived = sameSource ? visibleSource
      : readRawRow(db, scope, session, messageId) ?? (session === receipt ? undefined : readRawRow(db, scope, receipt, messageId));
    if (migratedRaw) {
      if (legacyKey && ((!attested && !migratedRaw.receiptAncestryEmpty(db, stored?.legacyRawAncestryEmpty)) ||
          migratedRaw.blocksSpan(db, scope, receipt, messageId) ||
          migratedRaw.blocksEvent(db, { scope, client, eventId: messageId }))) return false;
      // The cold snapshot already proved that this retained receipt had no
      // Raw ancestry. Legacy Raw time windows never applied to that excerpt.
      const independent = attested && stored?.legacyRawAncestryEmpty === true && !archived;
      if ((legacyKey || !archived) &&
          migratedRaw.blocks(db, scope, receipt, [{ id: messageId, occurredAtMs }], !independent)) return false;
    }
    /** @type {Array<[Scope, readonly StoredFact[], RawRow]> | undefined} */
    const sources = maskedRead ? [] : undefined;

    function maskHides() {
      if (!maskedRead) return false;
      const receiptId = [scope.namespace, memoryId, client, sessionId, messageId, key, legacyKey];
      return (excerpt !== undefined && maskedRead(scope, textFacts, excerpt, true, ["excerpt", receiptId])) ||
        sources?.some(([target, facts, { client, sessionId, message }]) =>
          maskedRead(target, facts, message.content, false, ["raw", receiptId, client, sessionId, message.id]));
    }

    if (!archived) {
      if (!attested && lineage.hasPossibleReceiptSource(db, scope, receipt, addressOnly)) return false;
      return maskHides() ? "masked" : true;
    }
    if (sameSource) sources?.push([scope, textFacts, archived]);

    /** @param {Scope} target @param {RawRow} row @param {Policy} facts */
    function visible(target, row, facts) {
      const { message } = row;
      if (!message.content || message.role !== role) return false;
      const scopedFacts = facts === policy ? textFacts : facts.facts;
      const rawPolicy = rawFactPolicy(target, row, scopedFacts, hashSession);
      const address = { ...row, messageId, role, occurredAtMs: message.occurredAtMs };
      const allowed = !hasRawFence(db, target, rawPolicy.sessionKeyHash) &&
        !facts.withholdsReceipt(address) &&
        !(regroupText ? regroupText.raw(target, scopedFacts, rawPolicy.sessionKeyHash, row, () => rawPolicy.hides(message)) :
          rawPolicy.hides(message)) &&
        !importTextBlocked([], message.content, facts.legacy) &&
        !migratedRaw?.blocks(db, target, row, [message]);
      if (allowed) sources?.push([target, scopedFacts, row]);
      return allowed;
    }

    const allowed = sameSource || visible(scope, archived, policy) &&
      lineage.receiptRootsVisible(db, scope, archived, (target, row) => {
        const rootPolicy = target.namespace === scope.namespace ? policy : scopedSuppression(db, target, hashSession);
        return visible(target, row, rootPolicy) && !cardRootWithheld?.(target, rootPolicy, {
          client: row.client, sessionId: row.sessionId, messageId: row.message.id,
        }, row);
      }, policy.ownerMarked && maskedRead
        ? () => !maskedRead(scope, textFacts, archived.message.content, false, undefined, true)
        : undefined);
    if (!allowed) return false;
    if (maskHides()) return "masked";
    onVisibleArchive?.(archived);
    return true;
  }

  /** @template {ReceiptMaskRead | undefined} [M=undefined] @param {ReceiptCheck<M>} args
   * @returns {M extends undefined ? Promise<boolean> : boolean} */
  function receiptReadSafety(...args) {
    const [db, scope, policy, receipt, key, legacyKey, stored, memoryId, correctionFacts, onVisibleArchive, visibleSource,
      maskedRead = /** @type {M} */ (undefined), regroupText] = args;
    /** @type {RawRow | undefined} */
    let archive;
    const visible = withMaskRead(maskedRead, mode => checkReceipt(undefined, db, scope, policy, receipt, key, legacyKey, stored,
      memoryId, correctionFacts, row => { archive = row; }, visibleSource, mode, regroupText) === true, false);
    /** @param {boolean} allowed */
    const deliver = allowed => {
      if (allowed && archive) onVisibleArchive?.(archive);
      return allowed;
    };
    return /** @type {M extends undefined ? Promise<boolean> : boolean} */ (
      typeof visible === "boolean" ? deliver(visible) : visible.then(deliver));
  }

  /** @param {Connection} db @param {Scope} scope @param {Policy} policy
   * @param {DocumentCardSourceMessage} source @param {MaskRead} maskedRead */
  receiptReadSafety.cardEvidenceSourceVisible = (db, scope, policy, source, maskedRead) => {
    if (receiptReadSafety.deliveryHidden(db, scope, policy, source, maskedRead)) return false;
    const session = migratedRaw?.storageSession(db, scope, source) ?? source;
    if (policy.withholdsForgottenSource(source) || (session !== source &&
        policy.withholdsForgottenSource({ ...session, messageId: source.messageId }))) return false;
    const row = readRawRow(db, scope, session, source.messageId) ??
      (session === source ? undefined : readRawRow(db, scope, source, source.messageId));
    const address = { ...source, role: row?.message.role ?? /** @type {const} */ ("user"),
      occurredAtMs: row?.message.occurredAtMs ?? null };
    return receiptReadSafety(db, scope, policy, address, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, maskedRead);
  };

  /** @param {Connection} db @param {Scope} scope @param {Policy} policy @param {Receipt} address
   * @param {CardRootWithhold} rootWithheld
   * @template {ReceiptMaskRead | undefined} [M=undefined] @param {M} maskedRead @param {RegroupReceiptTextChecks} [regroupText] */
  receiptReadSafety.cardSourceVisible = (db, scope, policy, address, rootWithheld, maskedRead = /** @type {M} */ (undefined), regroupText) =>
    withMaskRead(maskedRead, mode => checkReceipt(rootWithheld, db, scope, policy, address, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, mode, regroupText) === true, false);

  /** @template {ReceiptMaskRead | undefined} [M=undefined]
   * @param {[Connection, Scope, Policy, Receipt, string | undefined, string | undefined,
   * LegacyAttestation | undefined, string | undefined, (stored: StoredFact) => boolean, M?, RegroupReceiptTextChecks?]} args */
  receiptReadSafety.withholdReason = (...args) => {
    const [db, scope, policy, receipt, key, legacyKey, stored, memoryId, isCorrection,
      maskedRead = /** @type {M} */ (undefined), regroupText] = args;
    return withMaskRead(maskedRead, mode => {
      const original = checkReceipt(undefined, db, scope, policy, receipt, key, legacyKey, stored, memoryId,
        undefined, undefined, undefined, mode, regroupText);
      if (original === true) return null;
      if (original === "masked") return "withheld";
      // If any independent check still withholds, the receipt stays ineligible.
      const corrections = new Set(policy.facts.filter(isCorrection));
      return corrections.size && checkReceipt(undefined, db, scope, policy, receipt, key, legacyKey, stored, memoryId, corrections,
        undefined, undefined, mode, regroupText) === true
        ? "correction" : "withheld";
    }, /** @type {const} */ ("withheld"));
  };
  return receiptReadSafety;
}
