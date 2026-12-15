import { CoreError } from "../errors.mjs";
import { signedReadToken } from "./signed-read-token.mjs";

export { isReadMac } from "./signed-read-token.mjs";

/** @import { ContextReadSet, ReadTokenIdentity } from "../ports/host.d.ts" */
/** @typedef {"cursor" | "snapshot" | "card-ref" | "card-page"} TokenKind */

export const CONTEXT_VERSION = "context-read-v1";
const TOKEN_LIMITS = { cursor: 8192, snapshot: 16384, "card-ref": 1024, "card-page": 128 };
export const CARD_REF_LIFETIME_MS = 30 * 60 * 1000;
export const newRankingId = () => globalThis.crypto.randomUUID();

/** @param {ContextReadSet} readSet @param {number} slot @param {boolean} [sessionPicked] */
export function cardRefBinding(readSet, slot, sessionPicked) {
  return [readSet.owner, readSet.namespaces[slot], readSet.accessGenerations[slot], "current", "card",
    ...(sessionPicked ? ["session"] : [])];
}

/** @param {ReadTokenIdentity} identity */
export function readTokenSigner({ storeId, cursorKey }) {
  const signer = signedReadToken(cursorKey);
  const input = (/** @type {string} */ purpose, /** @type {unknown} */ value) =>
    JSON.stringify([CONTEXT_VERSION, purpose, storeId, value]);

  /** @param {TokenKind} kind @param {unknown} binding */
  const tokenInput = (kind, binding) => (/** @type {string} */ body) =>
    kind === "card-ref" || kind === "card-page"
      ? JSON.stringify([CONTEXT_VERSION, kind, storeId, binding, body])
      : input(kind, body);

  return {
    async bind(/** @type {string} */ purpose, /** @type {unknown} */ value) {
      return signer.mac(input(purpose, value));
    },
    async receipt(/** @type {unknown} */ value) {
      return signer.mac(JSON.stringify(["retained-receipt-content-v1", [storeId, value]]));
    },
    async encode(/** @type {TokenKind} */ kind, /** @type {unknown} */ payload, /** @type {unknown} */ binding = undefined) {
      const token = await signer.encode(payload, tokenInput(kind, binding));
      if (token.length > TOKEN_LIMITS[kind]) throw new CoreError("context_item_too_large");
      return token;
    },
    async decode(/** @type {TokenKind} */ kind, /** @type {string} */ token, /** @type {unknown} */ binding = undefined) {
      const code = kind === "cursor" ? "invalid_cursor" : kind === "snapshot" ? "snapshot_stale" : "evidence_unavailable";
      if (token.length > TOKEN_LIMITS[kind]) throw new CoreError(code);

      const payload = await signer.decode(token, tokenInput(kind, binding));
      if (payload === undefined) throw new CoreError(code);
      return payload;
    },
  };
}
