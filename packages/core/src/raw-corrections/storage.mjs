import { CoreError } from "../errors.mjs";
import { sha256Hex } from "../privacy/fingerprint.mjs";
import { compareUtf8 } from "../utf8.mjs";
import { applyCorrectionStep } from "./applied.mjs";

/** @import { RawCorrectionAddress, RawCorrectionWriteMember, VersionedRawCorrectionStep } from "../ports/raw-corrections.d.ts" */

const encoder = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {unknown} value */
export function correctionUuid(value) {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new CoreError("invalid_input");
  return value.toLowerCase();
}

/** @param {unknown} value */
export function correctionText(value) {
  if (typeof value !== "string" || value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)) {
    throw new CoreError("invalid_input");
  }
  return value;
}

/** @param {number} value @param {number} max */
export function correctionLimit(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new CoreError("invalid_input");
  return value;
}

/** @template T, U @param {readonly T[]} input @param {number} max @param {(value: T) => U} copy */
export function correctionBatch(input, max, copy) {
  if (!Array.isArray(input)) throw new CoreError("invalid_input");
  const size = correctionLimit(input.length, max);
  return Array.from({ length: size }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(input, index);
    if (!item || !Object.hasOwn(item, "value")) throw new CoreError("invalid_input");
    return copy(item.value);
  });
}

/** @param {Pick<RawCorrectionAddress, "client" | "sessionId">} input */
export function correctionSession(input) {
  return { client: correctionText(input?.client), sessionId: correctionText(input?.sessionId) };
}

/** @param {RawCorrectionAddress} input */
export function correctionAddress(input) {
  return { ...correctionSession(input), messageId: correctionText(input?.messageId) };
}

/** @param {readonly RawCorrectionWriteMember[]} members */
export function copyCorrectionMembers(members) {
  return correctionBatch(members, Number.MAX_SAFE_INTEGER, (member) => ({
    address: correctionAddress(member?.address),
    rawId: correctionText(member?.rawId),
    rawDigest: member.rawDigest,
    messageMac: member.messageMac,
    contentMac: member.contentMac,
    expectedVersion: member.expectedVersion,
    step: { ...member.step },
  }));
}

/** @param {RawCorrectionWriteMember} member @param {string} original @param {readonly VersionedRawCorrectionStep[]} current */
export async function planCorrection(member, original, current) {
  const { messageMac, contentMac } = member;
  if ((messageMac === null) !== (contentMac === null)) throw new CoreError("invalid_input");
  if (messageMac !== null) correctionText(messageMac);
  if (contentMac !== null) correctionText(contentMac);
  const { start, end, after, createdAtMs, state, amends, correctionId } = member.step;
  if (!Number.isSafeInteger(createdAtMs)) throw new CoreError("invalid_input");
  const version = current.length + 1;
  /** @type {VersionedRawCorrectionStep} */
  const step = {
    correctionId: correctionUuid(correctionId), start, end, after: correctionText(after), createdAtMs,
    state, amends: amends === null ? null : correctionUuid(amends), version,
  };
  const text = applyCorrectionStep(original, current, step);
  return { ...member, step, version,
    applied: text === null ? null : { text, hash: await sha256Hex(text) } };
}

/** @typedef {Pick<VersionedRawCorrectionStep, "version" | "correctionId">} ExportKey */
/** @param {ExportKey} a @param {ExportKey} b */
export function compareCorrectionExportKeys(a, b) {
  return a.version - b.version || compareUtf8(a.correctionId, b.correctionId);
}

/** @param {unknown} receipt */
export function serializeCorrectionReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new CoreError("invalid_input");
  try {
    const json = JSON.stringify(receipt, (key, value) => {
      correctionText(key);
      return typeof value === "string" ? correctionText(value) : value;
    });
    if (!json?.startsWith("{") || encoder.encode(json).length > 64 * 1024) throw new CoreError("invalid_input");
    return json;
  } catch {
    throw new CoreError("invalid_input");
  }
}

/** @param {ExportKey} item */
export function encodeCorrectionCursor({ version, correctionId }) {
  return btoa(JSON.stringify(["version", version, correctionId]));
}

/** @param {string | null} cursor */
export function decodeCorrectionCursor(cursor) {
  if (cursor === null) return null;
  try {
    if (typeof cursor !== "string" || cursor.length > 96) throw new CoreError("invalid_cursor");
    const [, version, id] = JSON.parse(atob(cursor));
    const correctionId = correctionUuid(id);
    if (!Number.isSafeInteger(version) || version < 1 || encodeCorrectionCursor({ version, correctionId }) !== cursor) {
      throw new CoreError("invalid_cursor");
    }
    return { version: /** @type {number} */ (version), correctionId };
  } catch {
    throw new CoreError("invalid_cursor");
  }
}
