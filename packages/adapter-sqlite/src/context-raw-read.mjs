import { visibilityStatement } from "./port-scope.mjs";
import { collectMaskedReads, createMaskReaders, maskedOutcome, withMaskRead } from "./masked-read.mjs";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { rankScores, scoreBM25, termFrequencies, tokenizeT1 } from "@cairn-ink/core";
import { contextDeadline, contextEpochs } from "./context-read-state.mjs";
import { receiptProjector } from "./inspect.mjs";
import { decodeEntry, decodeJson, LIVE_SCOPE, MEMORY_COLUMNS } from "./memory-rows.mjs";
import { importTextBlocked, rawFactPolicy } from "./raw-facts.mjs";
import { rawFenceReader } from "./raw-lineage.mjs";
import { decodeRawRow, hasRawRows, rawRowsNewestFirst, rawSegment, rawSessionKey, readRawRow } from "./raw-rows.mjs";
import { receiptIdentityKey } from "./receipt-identity.mjs";
import { archivedReceiptExcerpt, scopeKey, sha256 } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";

/** @import { CaptureMessage, ContextEvidenceRow, ContextRawReadStore, ContextRawTurn, ContextReadSet, ContextReadStore, DocumentCardSourceMessage, FinishResult, Receipt, Scope } from "@cairn-ink/core/ports" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { RawRow } from "./raw-rows.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { StoredReceipt } from "./receipt-identity.mjs" */
/** @import { Policy } from "./receipt-read-safety.mjs" */
/** @import { SQLOutputValue } from "node:sqlite" */
/** @typedef {Extract<ContextEvidenceRow, {type: "memory"}>["receipts"][number]} EvidenceReceipt */
/** @typedef {ReturnType<typeof contextEpochs>} Epochs */
/** @typedef {ReturnType<typeof import("./receipt-read-safety.mjs").createReceiptReadSafety>} ReceiptReadSafety */
/** @typedef {ReturnType<typeof import("./raw-lineage.mjs").createRawLineage>} RawLineage */
/** @typedef {[string, string, string, string]} InventoryPosition */
/** @typedef {{ scope: Scope, row: RawRow, tokens: ReturnType<typeof termFrequencies>, ref: ReturnType<typeof rawSegment>["ref"] }} Document */
/** @typedef {Map<string, Array<{message: CaptureMessage, memories: Set<string>}>>} CaptureMessages */
/** @typedef {{ after: string, complete: boolean, byMessage: CaptureMessages }} CaptureSession */

const CHECKPOINT_ROWS = 1024;
const MAX_INVENTORY = 4096;
const MAX_TEXT_UNITS = 4 * 1024 * 1024;
const MAX_LINKS = 1024;
/** @type {InventoryPosition} */
const START_OF_INVENTORY = ["", "", "", ""];
const CHECKPOINT_PREFIX = "v1.";
const CHECKPOINT_IV_BYTES = 12;
const CHECKPOINT_TAG_BYTES = 16;

/** Tests only: the row identities a Raw reader currently keeps tokens for, never their text or tokens. The tokens
 * themselves live in each reader's closure.
 * @type {WeakMap<ContextRawReadStore, () => string[]>} */
const tokenCacheKeys = new WeakMap();
/** @param {ContextRawReadStore} raw */
export const cachedRawTokenRows = raw => tokenCacheKeys.get(raw)?.() ?? [];
/** The row's primary key. The owner and namespace are the values the scan bound, not the ones SQLite returns: Node 22
 * cuts a returned string at its first NUL, and an owner key may contain one.
 * @param {Scope} scope @param {Record<string, SQLOutputValue>} record */
const rawRowIdentity = (scope, record) => JSON.stringify([...scopeKey(scope), record.client_key, record.session_key,
  record.message_key]);

/** @param {RawRow} row */
const conversationId = ({ client, sessionId }) => JSON.stringify([client, sessionId]);
/** @param {ContextReadSet} readSet */
const inventoryKey = ({ owner, namespaces }) => sha256(JSON.stringify(["raw-inventory-v1", owner, namespaces]));
/** @param {Epochs} epochs */
const inventoryFence = ({ canonical, suppression, raw }) => sha256(JSON.stringify([canonical, suppression, raw]));

/** @param {string} storeKey @param {string} projection @param {string} fence */
function checkpointSeal(storeKey, projection, fence) {
  const key = createHmac("sha256", Buffer.from(storeKey, "hex")).update("context-raw-checkpoint-v1").digest();
  const binding = Buffer.from(JSON.stringify([projection, fence]));
  return {
    /** @param {InventoryPosition} position */
    encode(position) {
      const iv = randomBytes(CHECKPOINT_IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(binding);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(position), "utf8"), cipher.final()]);
      return CHECKPOINT_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
    },
    /** @param {unknown} stored @returns {InventoryPosition | undefined} */
    decode(stored) {
      if (typeof stored !== "string" || !stored.startsWith(CHECKPOINT_PREFIX)) return undefined;
      const encoded = stored.slice(CHECKPOINT_PREFIX.length);
      const bytes = Buffer.from(encoded, "base64url");
      const tagEnd = CHECKPOINT_IV_BYTES + CHECKPOINT_TAG_BYTES;
      if (bytes.length <= tagEnd || bytes.toString("base64url") !== encoded) return undefined;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, CHECKPOINT_IV_BYTES)).setAAD(binding);
        decipher.setAuthTag(bytes.subarray(CHECKPOINT_IV_BYTES, tagEnd));
        const position = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(tagEnd)), decipher.final()]).toString("utf8"));
        if (Array.isArray(position) && position.length === 4 && position.every(value => typeof value === "string")) {
          return /** @type {InventoryPosition} */ (position);
        }
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Checkpoint the exact canonical inventory, one bounded keyset page at a time.
 * This is separate from search, which may deliver a qualified prefix before
 * upkeep has completed. No copied Raw content is stored in the checkpoint.
 * @param {Connection} db @param {ContextReadSet} readSet @param {Epochs} epochs
 * @param {string} storeKey @param {() => boolean} stopped @param {boolean} [force]
 */
export function reconcileRawInventory(db, readSet, epochs, storeKey, stopped, force = false) {
  const key = inventoryKey(readSet), captured = inventoryFence(epochs);
  const prior = db.prepare("SELECT * FROM cairn_context_raw_checkpoints WHERE projection = ?").get(key);
  // Prioritize an authoritative Raw or denial change on demand. On a cold
  // fence without either, the host may request its ordinary upkeep pass.
  if (!force && !prior && epochs.suppression === "0" && !db.prepare(
    "SELECT 1 FROM cairn_raw_fences WHERE owner_id = ? LIMIT 1").get(readSet.owner)) return false;
  const current = prior?.fence === captured ? prior : undefined;
  const seal = checkpointSeal(storeKey, key, captured);
  const position = seal.decode(current?.last_key);
  if (position && current?.published === 1) return true;
  if (stopped()) return false;
  let after = position ?? START_OF_INVENTORY;
  let examined = position ? Number(current?.examined) : 0, scanned = 0, complete = true;
  const namespaceKeys = readSet.namespaces.map(namespace => scopeKey({ owner: readSet.owner, namespace })[1]);
  const rows = db.prepare(`SELECT namespace_key, client_key, session_key, message_key FROM cairn_raw_messages
    WHERE owner_id = ? AND namespace_key IN (SELECT value FROM json_each(?))
      AND (namespace_key, client_key, session_key, message_key) > (?, ?, ?, ?)
    ORDER BY namespace_key, client_key, session_key, message_key LIMIT ?`);
  for (const row of rows.iterate(readSet.owner, JSON.stringify(namespaceKeys), ...after, CHECKPOINT_ROWS + 1)) {
    if (scanned >= CHECKPOINT_ROWS || stopped()) {
      complete = false;
      break;
    }
    after = [String(row.namespace_key), String(row.client_key), String(row.session_key), String(row.message_key)];
    examined++;
    scanned++;
  }
  complete &&= !stopped();
  db.prepare(`INSERT INTO cairn_context_raw_checkpoints VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (projection) DO UPDATE SET fence = excluded.fence, last_key = excluded.last_key,
    examined = excluded.examined, published = excluded.published`)
    .run(key, captured, seal.encode(complete ? START_OF_INVENTORY : after), examined, Number(complete));
  return complete;
}

/** @param {Connection} db @param {ContextReadSet} readSet @param {string} fence */
function publishedInventory(db, readSet, fence) {
  return db.prepare(`SELECT examined FROM cairn_context_raw_checkpoints
    WHERE projection = ? AND fence = ? AND published = 1`).get(inventoryKey(readSet), fence)?.examined;
}

/** @param {Connection} db @param {() => boolean} stopped */
function captureTurnReader(db, stopped) {
  // Resume in source index order without keeping SQLite iterators open between lookups.
  const find = db.prepare(`SELECT c.event_key, o.messages, o.result
    FROM cairn_capture_claims c INDEXED BY cairn_capture_source
    CROSS JOIN cairn_capture_outbox o USING (owner_id, client_key, event_key)
    WHERE c.owner_id = ? AND c.namespace_key = ? AND c.client_key = ? AND c.session_key = ?
      AND c.event_key > ? AND c.status = 'done' AND o.messages IS NOT NULL AND o.result IS NOT NULL
    ORDER BY c.event_key LIMIT 1`);
  /** @type {Map<string, CaptureSession>} */
  const sessions = new Map();
  return (/** @type {Scope} */ scope, /** @type {string} */ memoryId, /** @type {Receipt} */ receipt, /** @type {RawRow} */ row) => {
    if (stopped() || row.message.role !== receipt.role || !row.message.content) return false;
    const keys = rawSessionKey(scope, receipt), sessionKey = JSON.stringify(keys);
    let session = sessions.get(sessionKey);
    if (!session) {
      session = { after: "", complete: false, byMessage: new Map() };
      sessions.set(sessionKey, session);
    }
    const { byMessage } = session;
    /** @param {{message: CaptureMessage, memories: Set<string>}} candidate */
    const matches = ({ message, memories }) =>
      memories.has(memoryId) && message.content === row.message.content && message.role === row.message.role;
    if (byMessage.get(receipt.messageId)?.some(matches)) return !stopped();

    while (!session.complete && !stopped()) {
      const capture = find.get(...keys, session.after);
      if (!capture) {
        session.complete = true;
        break;
      }
      if (stopped()) return false;
      session.after = String(capture.event_key);
      const result = /** @type {FinishResult} */ (decodeJson(capture.result));
      if (!result.memories.length) continue;
      const memories = new Set(result.memories.map(({ id }) => id));
      const seen = new Set();
      let proved = false;
      for (const message of /** @type {CaptureMessage[]} */ (decodeJson(capture.messages))) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        const candidate = { message, memories };
        const candidates = byMessage.get(message.id);
        if (candidates) candidates.push(candidate);
        else byMessage.set(message.id, [candidate]);
        if (message.id === receipt.messageId && matches(candidate)) proved = true;
      }
      if (proved) return !stopped();
    }
    return false;
  };
}

/** @param {Connection} db @param {Scope} scope @param {string} memoryId @param {Receipt} receipt @param {RawRow} row */
export function exactReceiptTurn(db, scope, memoryId, receipt, row) {
  if (row.message.role !== receipt.role || !row.message.content) return false;
  const find = visibilityStatement(db, "turns");
  for (const capture of find.iterate(...rawSessionKey(scope, receipt), MAX_LINKS)) {
    if (typeof capture.messages !== "string" || typeof capture.result !== "string") continue;
    const result = /** @type {FinishResult} */ (decodeJson(capture.result));
    if (!result.memories.some(memory => memory.id === memoryId)) continue;
    const admitted = /** @type {CaptureMessage[]} */ (decodeJson(capture.messages)).find(message => message.id === receipt.messageId);
    if (admitted?.content === row.message.content && admitted.role === row.message.role) return true;
  }
  return false;
}

/** @param {Scope} scope @param {EvidenceReceipt} receipt @param {RawRow} archived @returns {EvidenceReceipt} */
export function withRawEvidence(scope, receipt, { client, sessionId, message }) {
  return { ...receipt, rawTurns: [{ scope, conversationId: JSON.stringify([client, sessionId]), messageId: message.id }],
    ...(message.occurredAtMs !== null && { sourceTimesMs: [message.occurredAtMs] }) };
}

/** @param {Connection} db @param {Scope} scope @param {string} memoryId @param {Policy} policy
 * @param {ReceiptReadSafety} receiptReadSafety @param {Record<string, SQLOutputValue>} row
 * @param {ReturnType<typeof captureTurnReader>} [exactTurn]
 * @param {RawRow} [searched]
 * @template {import("./receipt-read-safety.mjs").ReceiptMaskRead | undefined} [M=undefined] @param {M} maskedRead
 */
export function addressReceipt(db, scope, memoryId, policy, receiptReadSafety, row, exactTurn, searched,
  maskedRead = /** @type {M} */ (undefined)) {
  return withMaskRead(maskedRead, mode => projectAddressReceipt(db, scope, memoryId, policy, receiptReadSafety,
    row, mode, exactTurn, searched), undefined);
}

/** @param {Connection} db @param {Scope} scope @param {string} memoryId @param {Policy} policy
 * @param {ReceiptReadSafety} receiptReadSafety @param {Record<string, SQLOutputValue>} row
 * @param {import("./receipt-read-safety.mjs").ReceiptMaskRead} maskedRead
 * @param {ReturnType<typeof captureTurnReader>} [exactTurn] @param {RawRow} [searched]
 */
function projectAddressReceipt(db, scope, memoryId, policy, receiptReadSafety, { body, legacy_receipt_key, id, time }, maskedRead,
  exactTurn = (scope, id, receipt, row) => exactReceiptTurn(db, scope, id, receipt, row), searched) {
  if (typeof id !== "string" || !id) return;
  const stored = /** @type {StoredReceipt} */ (decodeJson(body));
  if (stored.receiptKey !== undefined || stored.excerpt !== undefined) return;
  const { client, sessionId, messageId, role, occurredAtMs } = stored;
  const address = { client, sessionId, messageId, role, occurredAtMs };
  const legacyKey = typeof legacy_receipt_key === "string" ? legacy_receipt_key : undefined;
  /** @type {Parameters<import("./masked-read.mjs").MaskRead>[]} */
  const pending = [];
  /** @type {import("./receipt-read-safety.mjs").ReceiptMaskRead} */
  const collect = maskedRead ? (...args) => {
    pending.push(args);
    return false;
  } : false;
  /** @type {RawRow | undefined} */
  let archived;
  if (!receiptReadSafety(db, scope, policy, address, legacyKey, legacyKey, stored, memoryId, undefined, row => { archived = row; }, searched, collect) ||
      !archived || !exactTurn(scope, memoryId, address, archived)) return;
  const excerpt = archivedReceiptExcerpt(archived.message.content);
  if (!excerpt) return;
  const receipt = { ...address, excerpt };
  /** @type {RawRow | undefined} */
  let checkedArchive;
  if (!receiptReadSafety(db, scope, policy, receipt, receiptIdentityKey(receipt), legacyKey, stored, memoryId, undefined,
    row => { checkedArchive = row; }, searched, collect) || !checkedArchive || checkedArchive.client !== archived.client ||
    checkedArchive.sessionId !== archived.sessionId || checkedArchive.message.id !== archived.message.id) return;
  if (searched && (searched.message.role !== archived.message.role || searched.message.content !== archived.message.content) &&
      !exactTurn(scope, memoryId, receipt, searched)) return;
  if (maskedRead && pending.some(args => maskedRead(...args))) return;
  return withRawEvidence(scope, { ...receipt, id, eventId: messageId,
    createdAtMs: Number(BigInt(String(time)) / 1000n) }, archived);
}

/** @param {Port} port @param {SessionHasher} hashSession @param {string} storeKey @param {RawLineage} lineage
 * @param {ReceiptReadSafety} receiptReadSafety @param {() => number} monotonicMs
 * @param {MigratedRawPolicy} [migratedRaw]
 * @param {import("./migrate/capture-controls.mjs").MigratedCaptureControls} [controls]
 * @param {(source: DocumentCardSourceMessage) => string} [conflictKey] */
export function createContextRawRead(port, hashSession, storeKey, lineage, receiptReadSafety, monotonicMs, migratedRaw, controls, conflictKey) {
  const secret = Buffer.from(storeKey, "hex");
  // Tokenizing every Raw row again on each read is most of a search's time, so this open store keeps, in memory only,
  // the tokens of the rows the last search counted. An entry is keyed by the row's identity and is used only while its
  // text still equals the row's, since another process may delete a row and write other text under the same identity.
  // It is looked up only after the row passes the visibility checks, and kept only once the row's mask checks come
  // back clear and the row is counted. Each search starts a new map and keeps only the rows it counts, whether it
  // finishes, stops at the cap or deadline, or fails, so a row that is now forgotten, withheld, masked or deleted
  // leaves the cache on the next search. Once the store starts closing, the map is dropped and
  // no search keeps anything, including reads the close is still waiting for.
  /** @type {Map<string, { content: string, tokens: ReturnType<typeof termFrequencies> }>} */
  let tokenCache = new Map();
  let closing = false;

  /** @param {Scope} scope @param {RawRow} row @param {string} fence @returns {ContextRawTurn} */
  function witnessedTurn(scope, row, fence) {
    const { id: messageId, role, occurredAtMs, content } = row.message;
    const turn = { scope, conversationId: conversationId(row), messageId, role, occurredAtMs,
      ranges: [{ start: 0, text: content }] };
    const witness = createHmac("sha256", secret).update(JSON.stringify(["context-raw-turn-v1", fence, turn])).digest("hex");
    return { ...turn, witness };
  }

  /** @param {Connection} db @param {() => boolean} stopped @param {number} [memoryCacheLimit] @param {boolean} [amendment] */
  function visibility(db, stopped, memoryCacheLimit = MAX_INVENTORY, amendment = false) {
    /** @type {Map<Scope["namespace"], {policy: Policy, current: Map<string, boolean>}>} */
    const scopes = new Map();
    let cachedMemories = 0;
    /** @type {ReturnType<Connection["prepare"]> | undefined} */
    let citingMemories;
    // The source index avoids scanning this scope's receipt inventory for each Raw row.
    const possibleReceipts = db.prepare(`SELECT i.id, i.excerpt, i.position, CAST(i.created_at_us AS TEXT) AS time,
        r.body, r.legacy_receipt_key, r.memory_id
      FROM cairn_receipts r INDEXED BY cairn_context_receipts_by_source
      LEFT JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
      WHERE r.owner_id = ? AND r.namespace_key = ? AND r.source_key = ? LIMIT CAST(? AS INTEGER)`);
    const findMemory = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM cairn_memories WHERE ${LIVE_SCOPE} AND id = ?`);
    /** @type {Map<string, string>} */
    const sessionHashes = new Map();
    /** @type {SessionHasher} */
    const hash = (scope, client, sessionId) => {
      const key = JSON.stringify([scope.namespace, client, sessionId]);
      let value = sessionHashes.get(key);
      if (value === undefined) {
        value = hashSession(scope, client, sessionId);
        if (sessionHashes.size < MAX_INVENTORY) sessionHashes.set(key, value);
      }
      return value;
    };
    const maskReaders = createMaskReaders();
    const fenced = rawFenceReader(db), rootsVisible = lineage.receiptRootReader(db, hash), exactTurn = captureTurnReader(db, stopped);

    /** @param {Scope} scope */
    function forScope(scope) {
      let scoped = scopes.get(scope.namespace);
      if (!scoped) {
        const policy = scopedSuppression(db, scope, hash);
        scoped = { policy, current: new Map() };
        scopes.set(scope.namespace, scoped);
      }
      return scoped;
    }

    /** @param {Scope} scope @param {string} id */
    function memoryVisible(scope, id) {
      const { policy, current } = forScope(scope);
      let visible = current.get(id);
      if (visible === undefined) {
        const entry = findMemory.get(...scopeKey(scope), id);
        visible = !!entry && entry.historical !== 1 && !policy.hides(decodeEntry(scope, entry));
        if (cachedMemories < memoryCacheLimit) {
          current.set(id, visible);
          cachedMemories++;
        }
      }
      return visible;
    }

    /** @param {Scope} scope @param {RawRow} row @param {import("./masked-read.mjs").MaskRead} maskedRead */
    function directlyVisible(scope, row, maskedRead) {
      const { message } = row, { policy } = forScope(scope);
      const address = { client: row.client, sessionId: row.sessionId, messageId: message.id };
      const rawPolicy = rawFactPolicy(scope, row, policy.facts, hash);
      return !stopped() && (!controls || controls.rawReadable(scope)) && Boolean(message.content) &&
        !fenced(scope, rawPolicy.sessionKeyHash) &&
        ((!policy.facts.length && !policy.legacy.size) ||
          (!policy.withholdsForgottenSource(address) &&
            !policy.withholdsReceipt({ ...address, role: message.role, occurredAtMs: message.occurredAtMs }))) &&
        !rawPolicy.hides(message) && !importTextBlocked([], message.content, policy.legacy) &&
        !migratedRaw?.blocks(db, scope, row, [message]) && (!amendment || !sourceDenied(scope, address)) &&
        !maskedRead(scope, policy.facts, message.content);
    }

    /** @param {Scope} scope @param {DocumentCardSourceMessage} source */
    function sourceDenied(scope, source) {
      return (conflictKey && forScope(scope).policy.legacy.has(conflictKey(source))) ||
        migratedRaw?.blocksSpan(db, scope, source, source.messageId) ||
        migratedRaw?.reservesMessage(db, scope, source, source.messageId);
    }

    /** @param {Scope} scope @param {RawRow} row @param {import("./masked-read.mjs").MaskRead} maskedRead */
    const cheap = (scope, row, maskedRead) => directlyVisible(scope, row, maskedRead) &&
      rootsVisible(scope, row, (target, root) => directlyVisible(target, root, maskedRead));

    /** @param {Scope} scope @param {RawRow} row */
    function citingMemoriesVisible(scope, row) {
      citingMemories ??= db.prepare(`SELECT memory_id FROM cairn_receipts INDEXED BY cairn_context_receipts_by_source
        WHERE owner_id = ? AND namespace_key = ? AND source_key = ?`);
      const sourceKey = JSON.stringify([row.client, row.sessionId, row.message.id]);
      for (const { memory_id } of citingMemories.iterate(...scopeKey(scope), sourceKey)) {
        if (stopped() || !memoryVisible(scope, String(memory_id))) return false;
      }
      return true;
    }

    /** @param {Scope} scope @param {RawRow} row @param {import("./masked-read.mjs").MaskRead} maskedRead
     * @param {DocumentCardSourceMessage} [source] */
    function prove(scope, row, maskedRead, source = { ...row, messageId: row.message.id }) {
      const { policy } = forScope(scope);
      const project = receiptProjector(db, scope, policy, receiptReadSafety, maskedRead);
      const sourceKey = JSON.stringify([source.client, source.sessionId, source.messageId]);
      let linkCount = 0;
      for (const record of possibleReceipts.iterate(...scopeKey(scope), sourceKey, MAX_LINKS + 1)) {
        if (++linkCount > MAX_LINKS || stopped()) return false;
        const id = String(record.memory_id);
        if (!memoryVisible(scope, id)) return false;
        if (amendment) {
          /** @type {Receipt | undefined} */
          let receipt = project(record)?.receipt;
          if (record.excerpt == null) {
            // A capture may retain only the address. Prove it against the finished capture below.
            const stored = /** @type {StoredReceipt} */ (decodeJson(record.body));
            const legacy = typeof record.legacy_receipt_key === "string" ? record.legacy_receipt_key : undefined;
            if (!receiptReadSafety(db, scope, policy, stored, stored.receiptKey ?? legacy, legacy, stored, id, undefined, undefined, undefined, maskedRead)) return false;
            receipt = stored;
          }
          if (!receipt || receipt.client !== source.client || receipt.sessionId !== source.sessionId ||
              receipt.messageId !== source.messageId || !exactReceiptTurn(db, scope, id, receipt, row)) return false;
        } else if (record.excerpt === null) {
          if (!addressReceipt(db, scope, id, policy, receiptReadSafety, record, exactTurn, row, maskedRead)) return false;
        } else {
          const receipt = project(record)?.receipt;
          if (!receipt || !exactTurn(scope, id, receipt, row)) return false;
        }
      }
      return true;
    }
    return { cheap, citingMemoriesVisible, prove, forScope, sourceDenied, maskReaders };
  }

  /** @type {ContextRawReadStore} */
  const raw = {
    hasMessages: (tx, readSet) => port(tx, readSet.owner, {}, db =>
      hasRawRows(db, readSet.namespaces.map(namespace => ({ owner: readSet.owner, namespace })))),
    // Two kinds of marks say something else: a message came again with other words, or a conversation was deleted.
    nothingForgotten: (tx, owner) => port(tx, owner, {}, db => db.prepare(`SELECT 1 FROM cairn_suppression_facts WHERE owner_id = ?
      UNION ALL SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? AND fingerprint NOT LIKE 'card-conflict:%'
        AND fingerprint NOT LIKE 'read-receipt-address-v1:%' LIMIT 1`).get(owner, owner) === undefined),
    async search(tx, readSet, query, { limit, ...options }) {
      // However this search ends, only the rows it counts carry over to the next one.
      const previous = tokenCache;
      tokenCache = new Map();
      const counted = closing ? new Map() : tokenCache;
      const stopped = contextDeadline(options, monotonicMs);
      const { fence, published } = await port(tx, readSet.owner, {}, db => {
        const fence = inventoryFence(contextEpochs(db, readSet));
        return { fence, published: publishedInventory(db, readSet, fence) };
      });
      const terms = [...new Set(tokenizeT1(query))];
      /** @type {Map<string, number>} */
      const df = new Map();
      const stats = { N: 0, totalLength: 0, df };
      /** @type {Document[]} */
      const documents = [];
      let textUnits = 0, examined = 0, namespaceIndex = 0, complete = true;
      /** @type {import("./raw-rows.mjs").RawPosition | undefined} */
      let after;
      // Each SQL scope closes before masking. The next batch seeks in the same transaction.
      inventory: while (namespaceIndex < readSet.namespaces.length && stats.N < MAX_INVENTORY && textUnits < MAX_TEXT_UNITS) {
        const candidates = await port(tx, readSet.owner, {}, db => {
          const { cheap, citingMemoriesVisible, prove, maskReaders } = visibility(db, stopped, Infinity);
          /** @type {Array<{scope: Scope, row: RawRow, matched: string[], tokens: Document["tokens"],
           * checks: import("./masked-read.mjs").MaskCheck[], key: string,
           * cached: { content: string, tokens: ReturnType<typeof termFrequencies> } | undefined}>} */
          const candidates = [];
          let pendingUnits = textUnits;
          for (; namespaceIndex < readSet.namespaces.length; namespaceIndex++, after = undefined) {
            const scope = { owner: readSet.owner, namespace: readSet.namespaces[namespaceIndex] };
            for (const record of rawRowsNewestFirst(db, scope, after)) {
              if (stopped()) return null;
              examined++;
              const row = decodeRawRow(record);
              after = [row.message.occurredAtMs, String(record.client_key), String(record.session_key), String(record.message_key)];
              /** @type {import("./masked-read.mjs").MaskCheck[]} */
              const checks = [];
              const maskedRead = collectMaskedReads(checks, maskReaders);
              if (!cheap(scope, row, maskedRead) || !citingMemoriesVisible(scope, row)) continue;
              const key = rawRowIdentity(scope, record), cached = previous.get(key), { content } = row.message;
              const tokens = cached?.content === content ? cached.tokens : termFrequencies(content);
              const matched = terms.filter(term => tokens.frequencies.has(term));
              if (matched.length && !prove(scope, row, maskedRead)) continue;
              candidates.push({ scope, row, matched, tokens, checks, key, cached });
              pendingUnits += content.length;
              if (stats.N + candidates.length === MAX_INVENTORY || pendingUnits >= MAX_TEXT_UNITS) return candidates;
            }
          }
          return candidates;
        });
        if (!candidates) return { turns: [], coverage: "partial" };
        for (const { scope, row, tokens, matched, checks, key, cached } of candidates) {
          if (stopped()) return { turns: [], coverage: "partial" };
          if (checks.length && await maskedOutcome(checks) !== "clear") continue;
          const size = row.message.content.length;
          if (textUnits + size > MAX_TEXT_UNITS) {
            complete = false;
            break inventory;
          }
          stats.N++;
          stats.totalLength += tokens.length;
          textUnits += size;
          counted.set(key, cached?.tokens === tokens ? cached : { content: row.message.content, tokens });
          if (matched.length) {
            for (const term of matched) df.set(term, (df.get(term) ?? 0) + 1);
            documents.push({ ref: rawSegment(scope, row, 0).ref, tokens, scope, row });
          }
        }
      }
      const ranked = [];
      for (const document of documents) {
        if (stopped()) return { turns: [], coverage: "partial" };
        ranked.push({ ...document, score: /** @type {number} */ (scoreBM25(terms, document.tokens, stats)) });
      }
      rankScores(ranked);
      if (stopped()) return { turns: [], coverage: "partial" };
      const rows = ranked.slice(0, limit);
      return { turns: rows.map(({ scope, row }) => witnessedTurn(scope, row, fence)),
        coverage: complete && examined === published && rows.length === ranked.length ? "included" : "partial" };
    },
    async revalidate(tx, readSet, turns) {
      const checks = await port(tx, readSet.owner, {}, db => {
        const fence = inventoryFence(contextEpochs(db, readSet));
        const { cheap, prove, maskReaders } = visibility(db, () => false);
        /** @type {import("./masked-read.mjs").MaskCheck[]} */
        const checks = [];
        const maskedRead = collectMaskedReads(checks, maskReaders);
        for (const turn of turns) {
          const { scope } = turn;
          if (scope.owner !== readSet.owner || !readSet.namespaces.includes(scope.namespace)) return null;
          let session;
          try {
            session = JSON.parse(turn.conversationId);
          } catch {
            return null;
          }
          if (!Array.isArray(session) || session.length !== 2 || !session.every(value => typeof value === "string" && value)) return null;
          const [client, sessionId] = session;
          const row = readRawRow(db, scope, { client, sessionId }, turn.messageId);
          if (!row || !cheap(scope, row, maskedRead) || !prove(scope, row, maskedRead) ||
              JSON.stringify(witnessedTurn(scope, row, fence)) !== JSON.stringify(turn)) return null;
        }
        return checks;
      });
      return checks !== null && await maskedOutcome(checks) === "clear";
    },
  };

  /** @type {NonNullable<ContextReadStore["documentCardAmendmentSource"]>} */
  async function documentCardAmendmentSource(tx, readSet, scope, { sourceMessage, quote }) {
    if (scope.owner !== readSet.owner || !readSet.namespaces.includes(scope.namespace) ||
        typeof quote !== "string" || !quote) return null;
    const candidate = await port(tx, readSet.owner, {}, db => {
      const session = migratedRaw?.storageSession(db, scope, sourceMessage) ?? sourceMessage;
      const row = readRawRow(db, scope, session, sourceMessage.messageId);
      if (row?.message.role !== "user" || !row.message.content.includes(quote)) return null;
      const { cheap, prove, forScope, sourceDenied, maskReaders } = visibility(db, () => false, MAX_INVENTORY, true);
      /** @type {import("./masked-read.mjs").MaskCheck[]} */
      const checks = [];
      const maskedRead = collectMaskedReads(checks, maskReaders);
      if (!cheap(scope, row, maskedRead) || !prove(scope, row, maskedRead)) return null;
      const { policy } = forScope(scope);
      if (session !== sourceMessage && (policy.withholdsForgottenSource(sourceMessage) || sourceDenied(scope, sourceMessage) ||
          !receiptReadSafety(db, scope, policy, { ...sourceMessage, role: row.message.role,
            occurredAtMs: row.message.occurredAtMs }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, maskedRead) ||
          !prove(scope, row, maskedRead, sourceMessage))) return null;
      const rawPolicy = rawFactPolicy(scope, row, policy.facts, hashSession);
      const { sessionKeyHash } = rawPolicy;
      return {
        checks, sourceIdentity: { sessionKeyHash, messageKey: sourceMessage.messageId },
        source: { rawRows: [rawPolicy.evidence(row.message)], sourceLengthUtf16: row.message.content.length,
          facts: policy.facts, sourceExcluded: false, policy: { rowShingles: false } },
      };
    });
    if (!candidate) return null;
    const { checks, ...evidence } = candidate;
    return await maskedOutcome(checks) === "clear" ? evidence : null;
  }

  tokenCacheKeys.set(raw, () => [...tokenCache.keys()]);
  return { raw, documentCardAmendmentSource, closeRawTokens() { closing = true; tokenCache = new Map(); } };
}
