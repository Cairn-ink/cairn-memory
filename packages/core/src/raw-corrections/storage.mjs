import { CoreError } from "../errors.mjs";
import { sha256Hex } from "../privacy/fingerprint.mjs";
import { compareUtf8 } from "../utf8.mjs";
import { applyCorrectionStep, rebuildAppliedText } from "./applied.mjs";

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

/** No comparison failure may expose provider diagnostics, content or a member index.
 * @returns {never} */
export function correctionUnavailable() {
  throw new CoreError("ineligible");
}

/** @param {readonly import("../suppression-fact.mjs").StoredFact[]} facts
 * @param {readonly import("../privacy/fingerprint.mjs").FingerprintKey[]} keys
 * @param {string | null} [current] */
export function requireCorrectionKeys(facts, keys, current = null) {
  const ids = new Set(keys.filter(key => key?.signingKey).map(key => key.id));
  if (current !== null && !ids.has(current)) correctionUnavailable();
  for (const { fact } of facts) {
    if (fact.kind !== "text") continue;
    if (fact.text.digests.some(d => d.keyId !== null && !ids.has(d.keyId)) ||
        (fact.mode === "full" && fact.text.shingles?.length && !ids.has(fact.text.keyId ?? ""))) {
      correctionUnavailable();
    }
  }
}

/** @typedef {Awaited<ReturnType<typeof planCorrection>>} CorrectionPlan */
/** @typedef {{original: string, occurredAtMs: number | null, history: VersionedRawCorrectionStep[],
 * projection: {text: string, hash: string, version: number} | null}} CorrectionBase */
/**
 * Both stores supply version-ordered rows. Mirror appliedTextAtVersion's chain
 * checks while retaining the active replacements between successive prefixes.
 * @param {string} original @param {readonly VersionedRawCorrectionStep[]} steps @param {number} first
 */
function* replayCorrections(original, steps, first) {
  /** @type {Map<string, VersionedRawCorrectionStep>} */
  const active = new Map();
  let version = 0;
  for (const step of steps) {
    if (step.version !== ++version) correctionUnavailable();
    const { amends, state } = step;
    if (state === "withdrawn" && (amends === null || step.after !== original.slice(step.start, step.end))) {
      correctionUnavailable();
    }
    if (amends !== null && !active.delete(amends)) correctionUnavailable();
    if (state !== "withdrawn") active.set(step.correctionId, step);
    if (version >= first) yield { version, text: rebuildAppliedText(original, [...active.values()]) };
  }
}

/**
 * The stored projection is a consistency check, never a substitute for replay.
 * Compare every prefix, even after a hit, before publishing any member of the group.
 * @param {readonly CorrectionPlan[]} plans
 * @param {readonly CorrectionBase[]} bases
 * @param {(row: RawCorrectionAddress & {content: string, occurredAtMs: number | null}) =>
 *   Promise<"visible" | "withheld" | "unavailable">} [verdict]
 */
export async function correctionDenials(plans, bases, verdict) {
  const denied = [];
  for (const [index, { address, step, applied }] of plans.entries()) {
    const { original, occurredAtMs, history, projection } = bases[index];
    if (!!projection !== history.some(s => s.state === "active") ||
        (projection && (projection.version !== history.length || projection.hash !== await sha256Hex(projection.text)))) {
      correctionUnavailable();
    }
    const steps = [...history, step];
    let hit = false;
    const check = async (/** @type {string} */ content) => {
      const result = await verdict?.({ ...address, occurredAtMs, content });
      if (result === "unavailable") correctionUnavailable();
      if (result === "withheld") hit = true;
    };
    if (verdict) await check(applied?.text ?? original);
    const first = verdict ? 1 : Math.max(1, history.length);
    for (const { version, text } of replayCorrections(original, steps, first)) {
      const expected = version === steps.length ? applied : projection;
      if (version >= history.length && text !== (expected?.text ?? original)) correctionUnavailable();
      if (verdict) await check(text);
    }
    if (hit) denied.push(address);
  }
  return denied;
}
