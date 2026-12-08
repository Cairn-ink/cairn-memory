import { randomUUID } from "node:crypto";
import { compareUtf8, CoreError, tokenizeT1 } from "@cairn-ink/core";
import { maskedTextReader, resolveMaskedRows } from "./masked-read.mjs";
import { rawFactPolicy } from "./raw-facts.mjs";
import { decodeJson } from "./memory-rows.mjs";
import { hasRawFence } from "./raw-lineage.mjs";
import { decodeRawRow, rawRows, rawSegment, readRawRow } from "./raw-rows.mjs";
import { rankLexical, readSet, validateLimit } from "./retrieval.mjs";
import { createSnapshotToken, validateSnapshotToken } from "./retrieval-snapshot.mjs";
import { invalidInput, sha256 } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";

/** @import { ItemRef, ListRawMessages, RawCandidates, RawSegment, RetrievalScope, Scope } from "@cairn-ink/core/ports" */
/** @import { RawRow } from "./raw-rows.mjs" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { MigratedCaptureControls } from "./migrate/capture-controls.mjs" */
/** @typedef {import("./masked-read.mjs").MaskCheck} MaskCheck */
/** @typedef {{ row: RawSegment, masked?: MaskCheck }} RawCandidate */
/** @typedef {Pick<RawSegment, "occurredAtMs"> & {ref: {id: string}}} PageKey */
/** @typedef {{id: string, client: string, sessionId: string, firstEventAt: string | null, lastEventAt: string | null,
 * messageCount: number, byteCount: number, fenced: boolean, hidden: boolean}} Conversation */

const decoder = new TextDecoder("utf-8", { fatal: true });
const encode = (/** @type {unknown[]} */ payload) => Buffer.from(JSON.stringify(payload)).toString("base64url");

/** @param {string} cursor */
function decode(cursor) {
  try {
    if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+$/u.test(cursor)) throw new CoreError("invalid_cursor");
    const payload = JSON.parse(decoder.decode(Buffer.from(cursor, "base64url")));
    if (!Array.isArray(payload) || payload.length !== 4 || encode(payload) !== cursor) throw new CoreError("invalid_cursor");
    const [token, binding, occurredAtMs, id] = payload;
    validateSnapshotToken(token);
    if (typeof binding !== "string" || typeof id !== "string" || !id ||
        (occurredAtMs !== null && !Number.isSafeInteger(occurredAtMs))) throw new CoreError("invalid_cursor");
    return { token, binding, occurredAtMs, ref: { id } };
  } catch {
    throw new CoreError("invalid_cursor");
  }
}

/** @param {PageKey} a @param {PageKey} b */
function pageOrder(a, b) {
  const x = a.occurredAtMs;
  const y = b.occurredAtMs;
  return (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y) || compareUtf8(a.ref.id, b.ref.id);
}

/** @param {Scope} scope @param {string} id */
function refAddress({ owner, namespace }, id) {
  try {
    const address = JSON.parse(id);
    if (!Array.isArray(address) || address.length !== 5 || JSON.stringify(address) !== id) return null;
    const [refOwner, refNamespace, client, sessionId, messageId] = address;
    if (refOwner !== owner || refNamespace !== namespace ||
        typeof client !== "string" || typeof sessionId !== "string" || typeof messageId !== "string") return null;
    return { client, sessionId, messageId };
  } catch {
    return null;
  }
}

/** A candidate carries the original comparison and any postponed comparison for
 * this exact message version. The policy has already captured the scoped facts.
 * @param {ReturnType<typeof rawFactPolicy>} policy
 * @param {RawRow["message"]} message
 * @param {ReturnType<typeof maskedTextReader>} masked
 * @returns {false | true | MaskCheck}
 */
export function rawContentCandidate(policy, message, masked) {
  if (policy.hides(message)) return false;
  return masked ? () => masked(message.content) : true;
}

/** @param {Port} port @param {SessionHasher} hashSession @param {string} storeKey
 * @param {MigratedRawPolicy} [migratedRaw] @param {MigratedCaptureControls} [controls] */
export function createRawReads(port, hashSession, storeKey, migratedRaw, controls) {
  const stateToken = createSnapshotToken(storeKey);
  const binding = randomUUID();

  /** @param {Connection} db @param {Scope} scope @param {Pick<RetrievalScope, "clients" | "window">} selection
   * @returns {(row: RawRow) => false | true | MaskCheck} */
  function visibility(db, scope, { clients, window }) {
    if (controls && !controls.rawReadable(scope)) return () => false;
    const { facts, withholdsForgottenSource } = scopedSuppression(db, scope, hashSession);
    const readMasked = maskedTextReader(scope, facts);
    /** @type {Map<string, ReturnType<typeof rawFactPolicy> | null>} */
    const sessions = new Map();
    return (/** @type {RawRow} */ row) => {
      if (clients && !clients.includes(row.client)) return false;
      const time = row.message.occurredAtMs;
      if (window && (time === null ||
          (window.sinceMs !== undefined && time < window.sinceMs) ||
          (window.untilMs !== undefined && time >= window.untilMs))) return false;
      const key = JSON.stringify([row.client, row.sessionId]);
      let policy = sessions.get(key);
      if (policy === undefined) {
        const candidate = rawFactPolicy(scope, row, facts, hashSession);
        policy = (migratedRaw
          ? migratedRaw.blocksSession(db, scope, row, [])
          : hasRawFence(db, scope, candidate.sessionKeyHash)) ? null : candidate;
        sessions.set(key, policy);
      }
      if (policy === null || withholdsForgottenSource({ ...row, messageId: row.message.id })) return false;
      const candidate = rawContentCandidate(policy, row.message, readMasked);
      return candidate && !migratedRaw?.blocksUuid(db, scope, row, row.message.id) ? candidate : false;
    };
  }

  /** @param {Connection} db @param {RetrievalScope} selection @returns {Generator<RawCandidate>} */
  function* visibleRows(db, selection) {
    for (const namespace of selection.namespaces) {
      if (namespace === "") continue;
      const scope = { owner: selection.owner, namespace };
      const visible = visibility(db, scope, selection);
      for (const record of rawRows(db, scope)) {
        const row = decodeRawRow(record);
        const candidate = visible(row);
        if (candidate) yield { row: rawSegment(scope, row, 0), masked: candidate === true ? undefined : candidate };
      }
    }
  }

  /** @type {RawCandidates & ListRawMessages & {
   * conversations(tx: import("@cairn-ink/core/ports").Tx, scope: Scope, id?: string): Promise<Conversation[]>
   * }} */
  const reads = {
    async conversations(tx, scope, id) {
      const { summaries, pending } = await port(tx, scope?.owner, {}, db => {
        const selection = { owner: tx.owner, namespace: scope.namespace };
        const visible = visibility(db, selection, {});
        /** @type {Map<string, Conversation>} */
        const conversations = new Map();
        /** @type {Map<Conversation, {checks: MaskCheck[], rows: RawRow[]}>} */
        const pending = new Map();
        const encodeText = new TextEncoder();
        /** @type {Map<unknown, Map<unknown, string>>} */
        const addresses = new Map();
        for (const record of rawRows(db, selection)) {
          let address = addresses.get(record.client_key);
          if (!address) addresses.set(record.client_key, address = new Map());
          let key = address.get(record.session_key);
          if (key === undefined) {
            key = "raw-" + hashSession(selection, decodeJson(record.client_key), decodeJson(record.session_key));
            address.set(record.session_key, key);
          }
          if (id !== undefined && key !== id) continue;
          const row = decodeRawRow(record);
          const { client, sessionId, message } = row;
          let summary = conversations.get(key);
          if (!summary) {
            const hashes = migratedRaw?.fenceHashes(selection, row) ?? [hashSession(selection, client, sessionId)];
            summary = { id: key, client, sessionId, firstEventAt: null, lastEventAt: null,
              messageCount: 0, byteCount: 0, fenced: hashes.some(hash => hasRawFence(db, selection, hash)), hidden: true };
            conversations.set(key, summary);
          }
          const time = message.occurredAtMs === null ? null : new Date(message.occurredAtMs).toISOString();
          if (time !== null) {
            if (summary.firstEventAt === null || time < summary.firstEventAt) summary.firstEventAt = time;
            if (summary.lastEventAt === null || time > summary.lastEventAt) summary.lastEventAt = time;
          }
          summary.messageCount++;
          summary.byteCount += encodeText.encode(message.content).length;
          if (!summary.hidden) continue;
          const deferred = pending.get(summary);
          // A writable transaction can change its own facts during masking.
          if (deferred && tx.readOnly) {
            deferred.rows.push(row);
            continue;
          }
          const candidate = visible(row);
          if (candidate === true) {
            summary.hidden = false;
            pending.delete(summary);
          } else if (candidate) {
            if (deferred) deferred.checks.push(candidate);
            else pending.set(summary, { checks: [candidate], rows: [] });
          }
        }
        return { summaries: [...conversations.values()], pending };
      });
      let needsFallback = false;
      for (const [summary, { checks, rows }] of pending) {
        for (const check of checks) {
          if (await check() !== "clear") continue;
          summary.hidden = false;
          break;
        }
        if (summary.hidden && rows.length) needsFallback = true;
      }
      if (needsFallback) {
        // The first eligible row usually proves visibility. Continue in the
        // same snapshot only for conversations it could not prove.
        const fallback = await port(tx, scope.owner, {}, db => {
          const visible = visibility(db, { owner: tx.owner, namespace: scope.namespace }, {});
          /** @type {Map<Conversation, MaskCheck[]>} */
          const checks = new Map();
          for (const [summary, { rows }] of pending) {
            if (!summary.hidden) continue;
            const candidates = [];
            for (const row of rows) {
              const candidate = visible(row);
              if (candidate === true) {
                summary.hidden = false;
                break;
              }
              if (candidate) candidates.push(candidate);
            }
            if (summary.hidden && candidates.length) checks.set(summary, candidates);
          }
          return checks;
        });
        for (const [summary, candidates] of fallback) {
          for (const check of candidates) {
            if (await check() !== "clear") continue;
            summary.hidden = false;
            break;
          }
        }
      }
      return summaries.sort((left, right) => compareUtf8(left.id, right.id));
    },
    async raw(tx, scope, query, intent, options) {
      const { terms, candidates, limit, offset } = await port(tx, scope?.owner, {}, db => {
        const selection = readSet(tx.owner, scope);
        if (typeof query !== "string" || (intent !== "search" && intent !== "context") ||
            !options || typeof options !== "object") invalidInput();
        const { limit, offset } = options;
        validateLimit(limit);
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) invalidInput();
        const terms = tokenizeT1(query);
        return { terms, candidates: terms.length === 0 ? [] : Array.from(visibleRows(db, selection)), limit, offset };
      });
      const documents = (await resolveMaskedRows(candidates)).map(row => ({ ...row, text: row.content }));
      const pool = rankLexical(documents, terms, offset === undefined ? limit : 100);
      const coverage = { complete: true };
      if (offset === undefined) return { segments: pool, coverage };
      const members = documents.map(({ ref }) => ref.id).sort();
      const state = sha256(JSON.stringify([members, pool]));
      return { segments: pool.slice(offset, offset + limit), coverage, page: { state, hasMore: offset + limit < pool.length } };
    },

    async listRaw(tx, scope, page) {
      const { candidates, token, limit } = await port(tx, scope?.owner, {}, db => {
        const selection = readSet(tx.owner, scope);
        if (!page || typeof page !== "object") invalidInput();
        const { limit, cursor } = page;
        validateLimit(limit);
        const after = cursor === null ? null : decode(cursor);
        const token = stateToken(db, selection);
        if (after && (after.token !== token || after.binding !== binding)) throw new CoreError("cursor_stale");
        const candidates = Array.from(visibleRows(db, selection)).filter(({ row }) => !after || pageOrder(row, after) > 0);
        return { candidates, token, limit };
      });
      candidates.sort((left, right) => pageOrder(left.row, right.row));
      const rows = await resolveMaskedRows(candidates, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const nextCursor = last && rows.length > limit ? encode([token, binding, last.occurredAtMs, last.ref.id]) : null;
      return { items, nextCursor };
    },
  };

  /** @param {Connection} db @param {RetrievalScope} selection @param {readonly ItemRef[]} refs */
  function visibleRawRows(db, selection, refs) {
    /** @type {Map<Scope["namespace"], ReturnType<typeof visibility>>} */
    const policies = new Map();
    /** @type {Map<string, RawCandidate>} */
    const found = new Map();
    for (const { type, id, namespace } of refs) {
      if (type !== "raw" || namespace === "" || !selection.namespaces.includes(namespace) || found.has(id)) continue;
      const scope = { owner: selection.owner, namespace };
      const address = refAddress(scope, id);
      if (!address) continue;
      const row = readRawRow(db, scope, address, address.messageId);
      if (!row) continue;
      let visible = policies.get(namespace);
      if (!visible) {
        visible = visibility(db, scope, selection);
        policies.set(namespace, visible);
      }
      const candidate = visible(row);
      if (candidate) found.set(id, { row: rawSegment(scope, row, 0), masked: candidate === true ? undefined : candidate });
    }
    return [...found.values()];
  }

  return { reads, visibleRawRows };
}
