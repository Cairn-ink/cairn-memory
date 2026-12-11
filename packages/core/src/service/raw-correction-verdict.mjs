import { appliedTextAtVersion } from "../raw-corrections/applied.mjs";
import { sha256Hex } from "../privacy/fingerprint.mjs";

/** @import { RawSegment, VisibleRawCorrection } from "../ports/retrieval.d.ts" */
/** @import { RawCorrectionAddress, RawCorrectionStore } from "../ports/raw-corrections.d.ts" */
/** @typedef {Omit<RawSegment, "score">} Raw */
/** @typedef {NonNullable<Awaited<ReturnType<RawCorrectionStore["forAddresses"]>>[number]>} History */

/** @param {RawCorrectionAddress} row */
export function rawCorrectionAddress({ client, sessionId, messageId }) {
  return { client, sessionId, messageId };
}

/** @param {Raw} original @returns {VisibleRawCorrection} */
export function originalRaw(original) {
  return { original, text: original.content, steps: [], appliedVersion: 0 };
}

/**
 * The caller has already checked the original with the adapter's Raw verdict.
 * @param {Raw} original @param {History | null | undefined} history
 * @param {(row: Raw) => Promise<boolean>} visible
 * @returns {Promise<VisibleRawCorrection | null>}
 */
export async function visibleRawCorrection(original, history, visible) {
  if (!history || history.rawId !== original.ref.id || history.version !== history.steps.length) return null;
  const { applied, steps, version } = history;
  if (version && await sha256Hex(original.content) !== history.rawDigest) return null;
  let current = original.content;
  for (let k = 1; k <= version; k++) {
    try {
      current = appliedTextAtVersion(original.content, steps, k);
    } catch {
      return null;
    }
    if (!await visible({ ...original, content: current })) return null;
  }
  if (current !== (applied?.text ?? original.content) ||
      (applied !== null) !== steps.some(step => step.state === "active")) return null;
  return { original, text: current, steps, appliedVersion: applied ? version : 0 };
}

/**
 * @param {readonly Raw[]} rows
 * @param {(addresses: RawCorrectionAddress[]) => Promise<(History | null)[]>} load
 * @param {(row: Raw) => Promise<boolean>} visible
 */
export async function visibleRawCorrectionBatch(rows, load, visible) {
  /** @type {VisibleRawCorrection[]} */
  const result = [];
  for (let start = 0; start < rows.length; start += 200) {
    const batch = rows.slice(start, start + 200);
    const histories = await load(batch.map(rawCorrectionAddress));
    for (const [i, row] of batch.entries()) {
      const checked = await visibleRawCorrection(row, histories[i], visible);
      if (checked) result.push(checked);
    }
  }
  return result;
}
