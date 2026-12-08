import { validateObject } from "../capture/validate.mjs";
import { CoreError } from "../errors.mjs";
import { correctionBatch, correctionLimit, correctionText, encodeCorrectionCursor } from "../raw-corrections/storage.mjs";
import { encodeCursor } from "../retrieval/hosted-paging.mjs";
import { documentCardVisible } from "../routing/visibility.mjs";
import { entry, scopeOf } from "./entry.mjs";
import { readCursor, readSet } from "./reads.mjs";
import { originalRaw, rawCorrectionAddress } from "./raw-correction-verdict.mjs";

/** @import { MemoryService, RawAppliedRef, RawCorrectionAddress, RawCorrectionExportView, RetrievalScope, Scope, StorageAdapter, Tx,
 * VersionedRawCorrectionStep, VisibleRawCorrection } from "../ports/index.d.ts" */

/** @param {RawCorrectionAddress} address */
const addressKey = ({ client, sessionId, messageId }) => JSON.stringify([client, sessionId, messageId]);
/** @param {Omit<RawCorrectionAddress, "messageId">} session */
const sessionKey = ({ client, sessionId }) => JSON.stringify([client, sessionId]);

/**
 * @param {Pick<StorageAdapter, "fence" | "rawCorrections">} storage @param {Tx} tx @param {RetrievalScope} selection
 * @param {readonly RawAppliedRef[]} refs
 * @returns {Promise<VisibleRawCorrection[]>}
 */
export async function readRawAppliedRows({ fence, rawCorrections }, tx, selection, refs) {
  if (refs.length === 0) return [];
  if (fence.readVisibleRawApplied) return fence.readVisibleRawApplied(tx, selection, refs, !!rawCorrections);
  if (rawCorrections || !fence.readVisibleRaw) throw new CoreError("capability_unavailable");
  const rawRefs = selection.namespaces.flatMap(namespace => refs.flatMap(ref => typeof ref === "string"
    ? [{ type: /** @type {const} */ ("raw"), id: ref, namespace }] : []));
  return (await fence.readVisibleRaw(tx, selection, rawRefs, () => true)).map(originalRaw);
}

/** @param {VersionedRawCorrectionStep} step */
function historyFields({ after, createdAtMs, state }) {
  return { after, atMs: createdAtMs, state };
}

/** @param {VisibleRawCorrection} row */
function correctionsFor({ original, steps }) {
  const history = new Map();
  const corrections = [];
  for (const step of steps) {
    const chain = step.amends === null ? [] : history.get(step.amends);
    chain.push(historyFields(step));
    history.set(step.correctionId, chain);
    if (step.state === "active") {
      corrections.push({ id: step.correctionId, start: step.start, end: step.end,
        original: original.content.slice(step.start, step.end), after: step.after, atMs: step.createdAtMs, history: chain });
    }
  }
  return corrections.sort((a, b) => a.start - b.start);
}

/**
 * @param {StorageAdapter} storage
 * @returns {Pick<MemoryService, "readRawApplied" | "countRawCorrections" | "exportRawCorrections">}
 */
export function rawCorrectionReads(storage) {
  const { uow, rawCorrections, documentCards } = storage;
  /** @param {Tx} tx @param {Scope} scope @param {readonly string[]} ids @returns {Promise<Map<string, VisibleRawCorrection>>} */
  async function readPageRows(tx, scope, ids) {
    const unique = [...new Set(ids)];
    const rows = new Map();
    for (let offset = 0; offset < unique.length; offset += 200) {
      for (const row of await readRawAppliedRows(storage, tx, readSet(scope), unique.slice(offset, offset + 200))) {
        rows.set(row.original.ref.id, row);
      }
    }
    return rows;
  }

  return {
    readRawApplied: entry(async (input, options) => {
      const scope = scopeOf(input);
      const { refs } = validateObject(options, ["refs"]);
      if (!Array.isArray(refs)) throw new CoreError("invalid_input");
      if (refs.length === 0) return [];
      const requested = correctionBatch(refs, 200, value => {
        if (typeof value === "string") return correctionText(value);
        const { client, sessionId, messageId } = validateObject(value, ["client", "sessionId", "messageId"]);
        return { client: correctionText(client), sessionId: correctionText(sessionId), messageId: correctionText(messageId) };
      });
      return uow.run(scope.owner, { readOnly: true }, async tx => {
        const rows = await readRawAppliedRows(storage, tx, readSet(scope), requested);
        const byId = new Map(rows.map(row => [row.original.ref.id, row]));
        const byAddress = new Map(rows.map(row => [addressKey(row.original), row]));
        const documents = new Set(rows.flatMap(({ original }) => original.sessionId.startsWith("mcp-save:")
          ? [addressKey(original)] : []));
        const visibleSources = new Set();
        if (storage.capabilities.rawCorrections && rawCorrections && documentCards?.visibilityInputs && documents.size) {
          const cards = (await documentCards.list(tx, scope)).filter(({ sourceMessage }) =>
            sourceMessage && documents.has(addressKey(sourceMessage)));
          const refs = cards.map(({ id }) => ({ type: /** @type {const} */ ("card"), namespace: scope.namespace, id }));
          const evidence = refs.length ? await documentCards.visibilityInputs(tx, scope, refs) : [];
          for (const input of evidence) {
            const source = input?.card.sourceMessage;
            if (input && source && (await documentCardVisible({ ...input, requestedScope: scope })).visible) {
              visibleSources.add(addressKey(source));
            }
          }
        }
        return requested.map(ref => {
          const row = typeof ref === "string" ? byId.get(ref) : byAddress.get(addressKey(ref));
          if (!row) return { status: "not_found" };
          const { original, text, steps } = row;
          const address = rawCorrectionAddress(original);
          return { status: "visible", ref: original.ref.id, ...address, role: original.role, occurredAtMs: original.occurredAtMs,
            text, correctable: address.sessionId.startsWith("mcp-save:") && visibleSources.has(addressKey(address)),
            version: steps.length, corrections: correctionsFor(row) };
        });
      });
    }),

    countRawCorrections: entry(async (input, options) => {
      const scope = scopeOf(input);
      const { sessions } = validateObject(options, ["sessions"]);
      if (!Array.isArray(sessions)) throw new CoreError("invalid_input");
      if (sessions.length === 0) return [];
      const requested = correctionBatch(sessions, 200, value => {
        const { client, sessionId } = validateObject(value, ["client", "sessionId"]);
        return { client: correctionText(client), sessionId: correctionText(sessionId) };
      });
      if (!rawCorrections) return requested.map(session => ({ ...session, corrections: 0 }));
      return uow.run(scope.owner, { readOnly: true }, async tx => {
        const totals = new Map(requested.map(session => [sessionKey(session), 0]));
        const candidates = await rawCorrections.countBySessions(tx, scope, requested);
        if (candidates.some(candidate => candidate)) {
          let cursor = null;
          const seen = new Set();
          do {
            const page = await rawCorrections.exportPage(tx, scope, cursor, 200);
            cursor = page.cursor;
            const ids = page.items.flatMap(({ rawId, state, address }) => {
              if (state !== "active" || !totals.has(sessionKey(address)) || seen.has(rawId)) return [];
              seen.add(rawId);
              return [rawId];
            });
            for (const { original, steps } of (await readPageRows(tx, scope, ids)).values()) {
              const key = sessionKey(original);
              const total = totals.get(key);
              if (total !== undefined) totals.set(key, total + steps.filter(({ state }) => state === "active").length);
            }
          } while (cursor !== null);
        }
        return requested.map(session => ({ ...session, corrections: totals.get(sessionKey(session)) ?? 0 }));
      });
    }),

    exportRawCorrections: entry(async (input, options) => {
      const scope = scopeOf(input);
      const { cursor, limit } = validateObject(options, ["cursor", "limit"]);
      if (typeof limit !== "number") throw new CoreError("invalid_input");
      const size = correctionLimit(limit, 500);
      const binding = ["raw-corrections-export", scope.owner, scope.namespace];
      const position = readCursor(cursor, binding, 1);
      const inner = position?.[0];
      if (position && typeof inner !== "string") throw new CoreError("invalid_cursor");
      if (!rawCorrections) return { items: [], nextCursor: null };
      return uow.run(scope.owner, { readOnly: true }, async tx => {
        /** @type {RawCorrectionExportView[]} */
        const items = [];
        let nextCursor = null;
        let after = typeof inner === "string" ? inner : null;
        do {
          const page = await rawCorrections.exportPage(tx, scope, after, Math.min(500, size + 1));
          const visible = await readPageRows(tx, scope, page.items.map(({ rawId }) => rawId));
          for (const { rawId, address, start, end, correctionId, version } of page.items) {
            const row = visible.get(rawId);
            if (!row || addressKey(row.original) !== addressKey(address)) continue;
            const step = row.steps[version - 1];
            if (step?.correctionId !== correctionId || step.start !== start || step.end !== end) continue;
            if (items.length === size) return { items, nextCursor };
            items.push({ raw: rawCorrectionAddress(row.original), start, end,
              original: row.original.content.slice(start, end), ...historyFields(step) });
            if (items.length === size) nextCursor = encodeCursor([...binding, encodeCorrectionCursor(step)]);
          }
          after = page.cursor;
        } while (after !== null);
        return { items, nextCursor: null };
      });
    }),
  };
}
