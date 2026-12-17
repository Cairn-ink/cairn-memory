import { writeNamespace } from "./validation.mjs";
import { RAW_MESSAGE_MAX_UNITS } from "../../core/src/routing/card.mjs";
import { compareUtf8, CoreError } from "@cairn-ink/core";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import {
  compareCorrectionExportKeys, copyCorrectionMembers, correctionAddress, correctionDenials, correctionUnavailable, correctionBatch, correctionLimit, correctionSession,
  correctionText, correctionUuid, decodeCorrectionCursor, encodeCorrectionCursor, planCorrection, serializeCorrectionReceipt,
} from "../../core/src/raw-corrections/storage.mjs";

/** @import { RawCorrectionAddress, RawCorrectionApplied, RawCorrectionExportItem, RawCorrectionStore, Scope } from "@cairn-ink/core/ports" */
/** @import { RawEntry } from "./raw.mjs" */
/** @import { State } from "./unit-of-work.mjs" */
/** @typedef {RawCorrectionExportItem & {namespace: Scope["namespace"], saveId: string | null, receipt: string | null,
 * rawDigest: string, messageMac: string | null, contentMac: string | null}} Row */
/** @typedef {{rows: Map<string, Row>, byRaw: Map<string, Row[]>, bySave: Map<string, Row>,
 * applied: Map<string, RawCorrectionApplied & {version: number}>}} CorrectionState */

/** @param {State} state @param {Scope} scope @param {RawCorrectionAddress} address */
function findRaw({ rawRows }, { owner, namespace }, { client, sessionId, messageId }) {
  return rawRows.get(JSON.stringify([owner, namespace, client, sessionId, messageId]));
}

/** @param {RawEntry} row */
function rawAddress({ client, sessionId, messageId }) {
  return { client, sessionId, messageId };
}

/** @param {Row} row */
function stepFields({ correctionId, groupId, start, end, after, createdAtMs, amends, state, version }) {
  return { correctionId, groupId, start, end, after, createdAtMs, amends, state, version };
}

/** @param {State} state @param {Scope} scope @param {readonly RawCorrectionAddress[]} addresses */
export function readMemoryCorrectionHistory(state, scope, addresses) {
  const { byRaw, applied } = state.rawCorrections;
  return Promise.all(addresses.map(async address => {
    const raw = findRaw(state, scope, address);
    if (!raw) return null;
    const rawId = raw.ref.id;
    const rawDigest = await sha256Hex(raw.content);
    const stored = byRaw.get(rawId) ?? [];
    if (stored.some(row => row.rawDigest !== rawDigest)) return null;
    const steps = stored.map(stepFields).sort((a, b) => a.version - b.version);
    const projection = applied.get(rawId);
    if (projection && projection.version !== steps.length) return null;
    return { address, rawId, rawDigest, version: steps.length,
      applied: projection ? { text: projection.text, hash: projection.hash } : null, steps };
  }));
}

/** @param {CorrectionState} state @param {readonly string[]} ids */
export function deleteRawCorrections(state, ids) {
  const counts = { corrections: 0, applied: 0 };
  for (let offset = 0; offset < ids.length; offset += 500) {
    const removed = deleteBatch(state, ids.slice(offset, offset + 500));
    counts.corrections += removed.corrections;
    counts.applied += removed.applied;
  }
  return counts;
}

/** @param {CorrectionState} state @param {readonly string[]} ids */
function deleteBatch({ rows, byRaw, bySave, applied }, ids) {
  let corrections = 0;
  let projections = 0;
  for (const id of ids) {
    for (const row of byRaw.get(id) ?? []) {
      if (row.saveId !== null) bySave.delete(row.saveId);
      rows.delete(row.correctionId);
      corrections++;
    }
    byRaw.delete(id);
    if (applied.delete(id)) projections++;
  }
  return { corrections, applied: projections };
}

/** @param {import("./unit-of-work.mjs").Work["port"]} port
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["captureProofs"]} captureProofs
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["denyCorrectionSources"]} [denyCorrectionSources]
 * @returns {RawCorrectionStore} */
export function createMemoryRawCorrectionStore(port, captureProofs, denyCorrectionSources) {
  return {
    async component(tx, scope, input) {
      const address = correctionAddress(input);
      const target = { ...scope };
      return port.read(tx, target, async (getState) => {
        const state = getState();
        const raw = findRaw(state, target, address);
        if (!raw) return null;
        const { client, sessionId, messageId } = address;
        const proofs = await captureProofs(target, client, [{ id: messageId, content: raw.content }]);
        const proof = proofs?.[0];
        if (!proof || (raw.content !== "" && !proof.digest)) throw new CoreError("raw_lineage_unavailable");
        const rawDigest = await sha256Hex(raw.content);
        const contentMac = raw.content === "" ? null : proof.digest;
        const root = { address, rawId: raw.ref.id, rawDigest, messageMac: contentMac === null ? null : proof.id, contentMac };
        const members = [root];
        if (contentMac === null) return { root, members };
        const sessions = state.rawAnchors.get(client);
        for (const anchor of [...(sessions?.values() ?? [])].sort((a, b) => compareUtf8(a.sessionId, b.sessionId))) {
          if (anchor.namespace !== target.namespace || anchor.sessionId === sessionId ||
              !anchor.messages.get(proof.id)?.has(contentMac)) continue;
          const candidate = findRaw(state, target, { client, sessionId: anchor.sessionId, messageId });
          if (candidate && await sha256Hex(candidate.content) === rawDigest) {
            members.push({ ...root, address: rawAddress(candidate), rawId: candidate.ref.id });
          }
        }
        return { root, members };
      });
    },

    async forAddresses(tx, scope, addresses) {
      const inputs = correctionBatch(addresses, 200, correctionAddress);
      return port.read(tx, scope, getState => readMemoryCorrectionHistory(getState(), scope, inputs));
    },

    async applied(tx, scope, rawIds) {
      const ids = correctionBatch(rawIds, 200, correctionText);
      return port.read(tx, scope, (getState) => {
        const { applied } = getState().rawCorrections;
        return new Map(ids.flatMap((id) => {
          const row = applied.get(id);
          return row ? [[id, { ...row }]] : [];
        }));
      });
    },

    write(tx, scope, input) {
      return port.write(tx, scope, "conditional", () => {
        const owner = tx.owner;
        const requested = writeNamespace(scope);
        const givenGroupId = input?.groupId;
        const members = copyCorrectionMembers(input?.members);
        return async (getState, _markDirty, run) => {
          const state = getState();
          const { rows, byRaw, applied } = state.rawCorrections;
          const current = [];
          for (const [index, member] of members.entries()) {
            const raw = findRaw(state, { owner, namespace: requested }, member.address);
            const history = byRaw.get(member.rawId) ?? [];
            if (!raw || raw.ref.id !== member.rawId || history.length !== member.expectedVersion ||
                await sha256Hex(raw.content) !== member.rawDigest) return { status: "stale", index };
            const namespace = raw.ref.namespace;
            if (namespace !== requested) correctionUnavailable();
            if (history.some(row => row.rawDigest !== member.rawDigest || row.namespace !== namespace ||
                row.rawId !== member.rawId || row.address.client !== raw.client ||
                row.address.sessionId !== raw.sessionId || row.address.messageId !== raw.messageId)) correctionUnavailable();
            current.push({ member, namespace, original: raw.content, occurredAtMs: raw.occurredAtMs, history,
              projection: applied.get(member.rawId) ?? null });
          }

          // copyCorrectionMembers requires a nonempty group. All rows matched the same namespace.
          const { namespace } = current[0];
          const groupId = correctionUuid(givenGroupId);
          const plans = await Promise.all(current.map(({ member, original, history }) => planCorrection(member, original, history)));
          if (plans.some(({ applied }) => applied && applied.text.length > RAW_MESSAGE_MAX_UNITS)) {
            throw new CoreError("invalid_input");
          }
          const rawIds = new Set();
          const correctionIds = new Set();
          for (const { rawId, step } of plans) {
            if (rawIds.has(rawId) || correctionIds.has(step.correctionId) || rows.has(step.correctionId)) {
              throw new CoreError("invalid_input");
            }
            rawIds.add(rawId);
            correctionIds.add(step.correctionId);
          }
          if (denyCorrectionSources) {
            await denyCorrectionSources(tx, run, { owner, namespace }, plans, current);
          } else {
            // Standalone stores without an owner ring cannot certify a live text fact.
            for (const { fact } of state.facts.values()) {
              if (fact.kind === "text" && fact.origin === "forget" && (fact.namespace ?? null) === namespace) {
                correctionUnavailable();
              }
            }
            await correctionDenials(plans, current);
          }
          for (const plan of plans) {
            const { rawId, address, rawDigest, messageMac, contentMac, step, version, applied: projection } = plan;
            const amended = step.amends === null ? undefined : rows.get(step.amends);
            if (amended) amended.state = "amended";
            const row = { ...step, groupId, address, rawId, rawDigest, messageMac, contentMac, namespace, saveId: null, receipt: null };
            rows.set(step.correctionId, row);
            byRaw.set(rawId, [...(byRaw.get(rawId) ?? []), row]);
            if (projection) applied.set(rawId, { ...projection, version });
            else applied.delete(rawId);
          }
          run.stateWritten = true;
          return { status: "written", members: plans.map(({ rawId, version, applied }) => ({ rawId, version, applied })) };
        };
      });
    },

    recordReceipt(tx, scope, input) {
      return port.write(tx, scope, "conditional", () => {
        const correctionId = correctionUuid(input?.correctionId);
        const saveId = correctionText(input?.saveId);
        const receipt = serializeCorrectionReceipt(input?.receipt);
        return (getState, _markDirty, run) => {
          const { rows, bySave } = getState().rawCorrections;
          const row = rows.get(correctionId);
          if (!row) throw new CoreError("invalid_input");
          if (bySave.has(saveId)) throw new CoreError("revision_conflict");
          if (row.saveId !== null) throw new CoreError("invalid_input");
          row.saveId = saveId;
          row.receipt = receipt;
          bySave.set(saveId, row);
          run.stateWritten = true;
        };
      });
    },

    async bySaveId(tx, scope, input) {
      const saveId = correctionText(input);
      return port.read(tx, scope, (getState) => {
        const receipt = getState().rawCorrections.bySave.get(saveId)?.receipt;
        return receipt ? JSON.parse(receipt) : null;
      });
    },

    deleteFor(tx, scope, rawIds) {
      return port.write(tx, scope, "conditional", () => {
        const ids = correctionBatch(rawIds, 500, correctionText);
        return (getState, _markDirty, run) => {
          const counts = deleteRawCorrections(getState().rawCorrections, ids);
          if (counts.corrections || counts.applied) run.stateWritten = true;
          return counts;
        };
      });
    },

    async countBySessions(tx, scope, sessions) {
      const inputs = correctionBatch(sessions, 200, correctionSession);
      const { namespace } = scope;
      return port.read(tx, scope, (getState) => {
        const counts = new Map();
        for (const { address, state, namespace: rowNamespace } of getState().rawCorrections.rows.values()) {
          if (state !== "active" || rowNamespace !== namespace) continue;
          const key = JSON.stringify([address.client, address.sessionId]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return inputs.map(({ client, sessionId }) => counts.get(JSON.stringify([client, sessionId])) ?? 0);
      });
    },

    async exportPage(tx, scope, cursor, limit) {
      const start = decodeCorrectionCursor(cursor);
      const size = correctionLimit(limit, 500);
      const { namespace } = scope;
      return port.read(tx, scope, (getState) => {
        const page = [...getState().rawCorrections.rows.values()]
          .filter(row => row.namespace === namespace && (start === null || compareCorrectionExportKeys(row, start) > 0))
          .sort(compareCorrectionExportKeys).slice(0, size + 1);
        const items = page.slice(0, size).map(row => ({ ...stepFields(row), address: { ...row.address }, rawId: row.rawId }));
        return { items, cursor: page.length > size ? encodeCorrectionCursor(items[items.length - 1]) : null };
      });
    },
  };
}
