import { allDigests, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";

/** @import { TextDigest } from "../../core/src/index.mjs" */

const { core, v1 } = PRIVACY_REDACTION_VERSIONS;
async function computeUnicodeIdentity() {
  const assigned = [];
  for (let cp = 0; cp <= 0x3ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const char = String.fromCodePoint(cp);
    if (/\P{Cn}/u.test(char)) assigned.push(char);
  }
  if (!assigned.length) return;
  const text = assigned.join("");
  const bytes = new TextEncoder().encode(text.normalize("NFKC") + "\u0000" + text.toLowerCase());
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hash, 0, 8), byte => byte.toString(16).padStart(2, "0")).join("");
  return `cp:${assigned.length}:${hex}`;
}

let compute = computeUnicodeIdentity;
/** @type {Promise<string | undefined> | undefined} */
let identity;
/** @type {string | undefined} */
let unicode;

export function unicodeIdentity() {
  // Cache failure too. Every caller must fall back if this isolate cannot identify its Unicode tables.
  return identity ??= Promise.resolve().then(compute).catch(() => undefined).then(value => unicode = value);
}

/** @param {typeof computeUnicodeIdentity} [override] */
export function setUnicodeIdentityForTest(override = computeUnicodeIdentity) {
  compute = override;
  identity = undefined;
  unicode = undefined;
}

const pipelines = ["core", "hosted-v1", "engine-legacy"];

// Keep candidate evidence private even when visibility.check spreads an entry into its result.
/** @typedef {{ id: string, revision: number, text: string | undefined }} MarkCandidate */
/** @type {WeakMap<object, MarkCandidate & { marks: unknown }>} */
const candidateMarks = new WeakMap();

/** @param {MarkCandidate} memory @param {unknown} marks */
export function attachTextMarks(memory, marks) {
  if (marks == null) return;
  const { id, revision, text } = memory;
  candidateMarks.set(memory, { id, revision, text, marks });
}

/** @param {MarkCandidate} memory */
export function projectedTextMarks(memory) {
  // Recent and export callers can mutate or reuse the returned object.
  const saved = candidateMarks.get(memory);
  if (saved && saved.id === memory.id && saved.revision === memory.revision && saved.text === memory.text) {
    return saved.marks;
  }
}

/** @param {string} text @param {number} revision @param {TextDigest[]} [unkeyed] */
export async function encodeTextMarks(text, revision, unkeyed) {
  const unicode = await unicodeIdentity();
  if (!unicode) return null;
  const sha = (unkeyed ?? await allDigests(text)).map(({ pipeline, value }) => ({ pipeline, value }));
  return JSON.stringify({ v: 1, revision, versions: { core, v1, unicode }, sha });
}

/** @param {unknown} value @param {string[]} keys @returns {value is Record<string, unknown>} */
function shape(value, keys) {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** @param {unknown} marks @param {number} revision @returns {TextDigest[] | undefined} */
export function decodeTextMarks(marks, revision) {
  if (!shape(marks, ["v", "revision", "versions", "sha"]) || marks.v !== 1 ||
      !Number.isInteger(marks.revision) || marks.revision !== revision ||
      !shape(marks.versions, ["core", "v1", "unicode"]) || marks.versions.core !== core || marks.versions.v1 !== v1 ||
      !unicode || marks.versions.unicode !== unicode ||
      !Array.isArray(marks.sha) || !marks.sha.length || marks.sha.length > pipelines.length) return;

  // allDigests keeps the first pipeline for each distinct value, always starting with core.
  /** @type {TextDigest[]} */
  const digests = [];
  let previous = -1;
  for (const entry of marks.sha) {
    if (!shape(entry, ["pipeline", "value"])) return;
    const { pipeline, value } = entry;
    if (pipeline !== "core" && pipeline !== "hosted-v1" && pipeline !== "engine-legacy") return;
    const index = pipelines.indexOf(pipeline);
    if (index <= previous || (previous === -1 && index !== 0) ||
        typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value) || digests.some(d => d.value === value)) return;
    previous = index;
    digests.push({ alg: "sha256", pipeline, value, redactionVersion: pipeline === "core" ? core : v1, keyId: null });
  }
  return digests;
}
