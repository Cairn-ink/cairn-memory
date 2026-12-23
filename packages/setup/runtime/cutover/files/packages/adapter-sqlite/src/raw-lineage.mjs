import { createHmac } from "node:crypto";
import { visibilityStatement } from "./port-scope.mjs";
import { CoreError, factHidesRow } from "../../core/src/index.mjs";
import { decodeJson, readEntry, readReceipts } from "./memory-rows.mjs";
import { decodeRawRow, rawSessionKey, rawSessionWhere, readRawRow } from "./raw-rows.mjs";
import { memoRead, memoReadContentTag, memoReadProofTag, memoReadRows, readMemoConnection } from "./read-memo.mjs";
import { forgottenSharerReceiptDenial } from "./receipt-identity.mjs";
import { scopeKey, sha256, validateId } from "./storage-values.mjs";
import { readFacts, readLegacyDenials, scopedSuppression } from "./suppressions.mjs";

/** @import { RawSpanFact } from "@cairn-ink/core" */
/** @import { CaptureMessage, Scope, SpanLineageStore } from "@cairn-ink/core/ports" */
/** @import { RawRow, Session } from "./raw-rows.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @typedef {[messageTag: string, proof: string]} Proof */

/** @param {Connection} db @param {Scope} scope @param {string} sessionHash */
export function hasRawFence(db, scope, sessionHash) {
  const keys = [...scopeKey(scope), sessionHash];
  return memoRead(db, hasRawFence, keys, () => visibilityStatement(db, "fence").get(...keys) !== undefined);
}

/** @param {Connection} db */
export function rawFenceReader(db) {
  /** @type {ReturnType<typeof visibilityStatement> | undefined} */
  let find;
  return (/** @type {Scope} */ scope, /** @type {string} */ sessionHash) => {
    const keys = [...scopeKey(scope), sessionHash];
    return memoRead(db, hasRawFence, keys, () => (find ??= visibilityStatement(db, "fence")).get(...keys) !== undefined);
  };
}

/** @param {Connection} db @param {Scope} scope @param {string} client @param {string} sessionHash
 * @param {ReturnType<typeof readFacts>} [facts]
 */
export function allowsRawSession(db, scope, client, sessionHash, facts = readFacts(db, scope)) {
  return !hasRawFence(db, scope, sessionHash) && !blocksRawSession(scope, client, sessionHash, facts);
}

/** @param {Scope} scope @param {string} client @param {string} sessionHash @param {ReturnType<typeof readFacts>} facts */
export function blocksRawSession(scope, client, sessionHash, facts) {
  /** @type {import("@cairn-ink/core").FactMatchRow} */
  const candidate = { type: "raw", scope, source: { client, sessionKeyHash: sessionHash },
    sessionKeyHash: sessionHash, messageKey: "", startUtf16: 0, endUtf16: 0 };
  return facts.some(stored => stored.fact.kind === "session" && factHidesRow(stored, candidate) !== false);
}

/** @param {string} storeKey @param {SessionHasher} hashSession @param {MigratedRawPolicy} [migratedRaw] */
export function createRawLineage(storeKey, hashSession, migratedRaw) {
  const secret = Buffer.from(storeKey, "hex");
  /** @param {string[]} parts @param {Connection} [db] */
  function tag(parts, db) {
    const input = JSON.stringify(parts);
    const compute = () => createHmac("sha256", secret).update(input).digest("hex");
    return db ? memoReadProofTag(db, storeKey, input, compute) : compute();
  }

  /** @param {string} owner @param {string} client @param {string} id @param {Connection} [db] */
  function messageTagFor(owner, client, id, db) {
    return tag(["raw-lineage-id", owner, client, id], db);
  }

  /** @param {string} owner @param {string} client @param {readonly CaptureMessage[]} messages @param {Connection} [db] @returns {Proof[]} */
  function proofs(owner, client, messages, db) {
    return messages.map(({ id, content }) => {
      const messageTag = messageTagFor(owner, client, id, db);
      if (content === "") return [messageTag, ""];
      const compute = () => tag(["raw-lineage-content", messageTag, content]);
      return [messageTag, db ? memoReadContentTag(db, storeKey, messageTag, content, compute) : compute()];
    });
  }

  /** @param {Scope} scope @param {Session} session @param {readonly CaptureMessage[]} messages */
  function anchorRows(scope, { client, sessionId }, messages) {
    const { owner } = scope;
    const [, namespace] = scopeKey(scope);
    const sessionTag = tag(["raw-lineage-session", owner, client, sessionId]);
    const sessionHash = hashSession(scope, client, sessionId);
    return proofs(owner, client, messages).map(([messageTag, proof]) =>
      [owner, JSON.stringify(client), messageTag, namespace, sessionTag, sessionHash, proof]);
  }

  /** @param {Connection} db @param {string} owner @param {string} client
   * @param {readonly Proof[]} candidates @param {string | null} excludedSession
   */
  function* matchingAnchors(db, owner, client, candidates, excludedSession) {
    const find = db.prepare(`SELECT DISTINCT namespace_key, session_hash FROM cairn_raw_anchors
      WHERE owner_id = ? AND client_key = ? AND message_tag = ? AND (? IS NULL OR session_tag <> ?)
        AND (? = '' OR proof = '' OR proof = ?)`);
    const seen = new Set();
    for (const [messageTag, proof] of candidates) {
      for (const row of find.iterate(owner, JSON.stringify(client), messageTag, excludedSession, excludedSession, proof, proof)) {
        const key = JSON.stringify([row.namespace_key, row.session_hash]);
        if (seen.has(key)) continue;
        seen.add(key);
        yield { scope: { owner, namespace: decodeJson(row.namespace_key) }, sessionHash: String(row.session_hash) };
      }
    }
  }

  /** @param {Connection} db @param {SessionHasher} [hash] */
  function receiptRootReader(db, hash = hashSession) {
    /** @type {ReturnType<typeof visibilityStatement> | undefined} */
    let find;
    /** @type {ReturnType<typeof visibilityStatement> | undefined} */
    let rowsForMessage;
    const fenced = rawFenceReader(db);
    return (/** @type {Scope} */ scope, /** @type {RawRow} */ { client, sessionId, message },
      /** @type {(scope: Scope, row: RawRow) => boolean} */ visible,
      /** @type {(() => boolean) | undefined} */ unavailable = undefined) => {
      const [[messageTag, proof]] = proofs(scope.owner, client, [message], readMemoConnection(db));
      const direct = hash(scope, client, sessionId);
      const clientKey = JSON.stringify(client), namespace = scopeKey(scope)[1];
      const keys = [scope.owner, clientKey, messageTag, proof, proof, namespace, direct];
      const anchors = memoReadRows(db, receiptRootReader, keys, () =>
        (find ??= visibilityStatement(db, "anchors")).iterate(...keys));
      for (const anchor of anchors) {
        const target = { owner: scope.owner, namespace: decodeJson(anchor.namespace_key) };
        const sessionHash = String(anchor.session_hash);
        if (fenced(target, sessionHash)) return false;
        rowsForMessage ??= visibilityStatement(db, "roots");
        const rows = rowsForMessage.all(...scopeKey(target), clientKey, JSON.stringify(message.id))
          .map(decodeRawRow).filter(row => hash(target, client, row.sessionId) === sessionHash);
        if (rows.length !== 1 || (unavailable && rows[0].message.content !== message.content)) {
          if (!unavailable?.()) return false;
          continue;
        }
        if (rows[0].message.role !== message.role || !visible(target, rows[0])) return false;
      }
      return true;
    };
  }

  return {
    proofs, messageTagFor, anchorRows, receiptRootReader,

    /** @param {Connection} db @param {Scope} scope @param {Session} session @param {readonly CaptureMessage[]} messages
     * @returns {string[]} the IDs of the messages that got a new anchor */
    record(db, scope, session, messages) {
      const insert = db.prepare(`INSERT INTO cairn_raw_anchors
        (owner_id, client_key, message_tag, namespace_key, session_tag, session_hash, proof)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
      return anchorRows(scope, session, messages).flatMap((row, i) => insert.run(...row).changes ? [messages[i].id] : []);
    },

    /** @param {Connection} db @param {Scope} scope @param {Session} session @param {readonly Proof[]} candidates
     * @param {readonly Pick<CaptureMessage, "id">[]} messages */
    fenced(db, scope, { client, sessionId }, candidates, messages) {
      if (hasRawFence(db, scope, hashSession(scope, client, sessionId))) return true;
      const { owner } = scope;
      const sessionTag = tag(["raw-lineage-session", owner, client, sessionId], readMemoConnection(db));
      for (const root of matchingAnchors(db, owner, client, candidates, sessionTag)) {
        if (!allowsRawSession(db, root.scope, client, root.sessionHash)) return true;
      }
      return migratedRaw?.blocksLegacyFork(db, scope, client, messages) ?? false;
    },

    /** @param {Connection} db @param {Scope} scope @param {Session & {messageId: string}} receipt
     * @param {boolean} [addressOnly]
     */
    hasPossibleReceiptSource(db, scope, receipt, addressOnly = false) {
      const { client, sessionId, messageId } = receipt;
      if (db.prepare(`SELECT 1 FROM cairn_raw_messages WHERE ${rawSessionWhere} LIMIT 1`)
        .get(...rawSessionKey(scope, receipt))) return true;
      const messageTag = tag(["raw-lineage-id", scope.owner, client, messageId], readMemoConnection(db));
      const sessionTag = tag(["raw-lineage-session", scope.owner, client, sessionId], readMemoConnection(db));
      const clientKey = JSON.stringify(client);
      const [owner, namespace] = scopeKey(scope);
      // Without the full turn, even a root with a different content proof is possible.
      // A bare address needs evidence in its own scope before it implies a Raw source.
      return Boolean(db.prepare(`SELECT 1 FROM cairn_raw_anchors WHERE owner_id = ? AND client_key = ?
        AND message_tag = ? AND (namespace_key = ? OR ?)
        UNION ALL SELECT 1 FROM cairn_raw_anchors WHERE owner_id = ? AND client_key = ?
        AND namespace_key = ? AND session_tag = ? LIMIT 1`)
        .get(owner, clientKey, messageTag, namespace, addressOnly ? 0 : 1, owner, namespace, clientKey, sessionTag));
    },

    /** @param {Connection} db @param {Scope} scope @param {RawRow} row
     * @param {(scope: Scope, row: RawRow) => boolean} visible
     * @param {() => boolean} [unavailable]
     */
    receiptRootsVisible(db, scope, row, visible, unavailable) {
      return receiptRootReader(db)(scope, row, visible, unavailable);
    },
  };
}

/** @param {Port} port @param {SessionHasher} hashSession
 * @returns {SpanLineageStore & {readSpans: SpanLineageStore["resolveSpans"]}}
 */
export function createSpanLineage(port, hashSession) {
  /** @param {Connection} db @param {Scope} scope @param {string} memoryId @param {"read" | "forget"} intent */
  function resolve(db, scope, memoryId, intent) {
    validateId(memoryId);
    const entry = readEntry(db, scope, memoryId);
    if (!entry) throw new CoreError("raw_lineage_unavailable");
    const receipts = readReceipts(db, scope, memoryId);
    // Native capture has a bound session. Migrated captures may have no
    // surviving receipt after the legacy delivery projection.
    const migratedCapture = entry.legacyHash !== undefined && entry.row.source.sessionId === null;
    if (!receipts.length && entry.row.source.kind === "capture" && !migratedCapture) {
      throw new CoreError("raw_lineage_unavailable");
    }
    const policy = intent === "read" ? scopedSuppression(db, scope, hashSession) : undefined;
    const denials = policy?.legacy ?? readLegacyDenials(db, scope);

    /** @type {RawSpanFact[]} */
    const spans = [];
    /** @param {import("./memory-rows.mjs").ArchivedSpan} source */
    function addArchivedSpan({ client, sessionId, messageId, role, start, end }) {
      if (policy?.withholdsForgottenSource({ client, sessionId, messageId })) return;
      const archived = readRawRow(db, scope, { client, sessionId }, messageId);
      if (!archived) return;
      const text = archived.message.content;
      if (text === "" || archived.message.role !== role) {
        if (intent === "forget") return;
        throw new CoreError("raw_lineage_unavailable");
      }
      if (start < 0 || end > text.length || end <= start) throw new CoreError("raw_lineage_unavailable");
      spans.push({ ...scope, kind: "rawSpan", origin: "forget", actionId: memoryId,
        sessionKeyHash: hashSession(scope, client, sessionId), messageKey: messageId,
        startUtf16: start, endUtf16: end, contentDigest: sha256(text.slice(start, end)) });
    }
    if (intent === "forget") {
      for (const source of entry.withdrawnRawSpans ?? []) addArchivedSpan(source);
    }
    for (const receipt of receipts) {
      const withdrawn = policy ? policy.withholdsForgottenSource(receipt) : denials.has(forgottenSharerReceiptDenial(receipt));
      const { client, sessionId, messageId, role } = receipt;
      if (receipt.legacyReceiptKey !== undefined && receipt.legacy?.spans) {
        if (!withdrawn || intent === "forget") {
          for (const source of receipt.legacy.spans) {
            addArchivedSpan({ client, messageId, role, ...source });
          }
        }
        continue;
      }
      if (withdrawn) continue;
      const archived = readRawRow(db, scope, receipt, messageId);
      if (!archived) continue;
      const { content } = archived.message;
      if (typeof content !== "string") throw new CoreError("raw_lineage_unavailable");
      if (content === "" || archived.message.role !== role) {
        if (intent === "forget") continue;
        throw new CoreError("raw_lineage_unavailable");
      }
      spans.push({ ...scope, kind: "rawSpan", origin: "forget", actionId: memoryId,
        sessionKeyHash: hashSession(scope, client, sessionId), messageKey: messageId,
        startUtf16: 0, endUtf16: content.length, contentDigest: sha256(content) });
    }
    return spans;
  }

  /** @type {SpanLineageStore["resolveSpans"]} */
  const readSpans = (tx, input, id) => port(tx, input?.owner, {}, db =>
    resolve(db, { owner: tx.owner, namespace: input.namespace }, id, "read"));
  /** @type {SpanLineageStore["resolveSpans"]} */
  const resolveForForget = (tx, input, id) => port(tx, input?.owner, { write: true, pauseLock: true }, db =>
    resolve(db, { owner: tx.owner, namespace: input.namespace }, id, "forget"));
  return {
    readSpans,
    resolveSpans(tx, input, id) {
      // The core forget port uses the pause-locked writer. Keep the existing
      // read-only entry strict, and expose the strict read on either Tx type.
      return tx?.readOnly ? readSpans(tx, input, id) : resolveForForget(tx, input, id);
    },
  };
}
