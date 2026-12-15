import { explicitSaveAlias } from "../../core/src/routing/index.mjs";
import { sha256 } from "./storage-values.mjs";

/** @import { Receipt } from "@cairn-ink/core/ports" */
/** @typedef {Receipt & { receiptKey?: string, legacyRawAncestryEmpty?: boolean,
 * legacy?: { id: string, excerpt: string, createdAt: string, root?: "legacy-attested",
 * spans?: Array<{sessionId: string, start: number, end: number}> } }} StoredReceipt */

/** @param {Pick<Receipt, "client" | "sessionId" | "messageId" | "role" | "excerpt">} receipt */
export function receiptIdentityKey({ client, sessionId, messageId, role, excerpt }) {
  // Match legacy core/content-safety.mjs:80–81, including property order.
  return sha256(JSON.stringify({ client, sessionId, eventId: messageId, role, excerpt }));
}

/** @param {Pick<Receipt, "client" | "sessionId" | "messageId">} source */
export function receiptAddressDenial({ client, sessionId, messageId }) {
  return "read-receipt-address-v1:" + sha256(JSON.stringify([client, sessionId, messageId]));
}

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
export function forgottenSharerReceiptDenial(source) {
  return "forgotten-memory:" + receiptAddressDenial(source);
}

/** @param {Pick<Receipt, "client" | "sessionId" | "messageId" | "role">} source */
export function legacyReceiptAddressDenial({ client, sessionId, messageId, role }) {
  return "rs1:a:" + sha256(JSON.stringify(["receipt-source-address-v1", client, sessionId, messageId, role]));
}

export const FORGOTTEN_RECEIPT_PREFIX = "forget-";

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
export function forgottenReceiptAddressDenial(source) {
  return FORGOTTEN_RECEIPT_PREFIX + receiptAddressDenial(source);
}

/** @param {Pick<Receipt, "sessionId" | "messageId">} source */
export function forgottenLogicalAddressDenial({ sessionId, messageId }) {
  return FORGOTTEN_RECEIPT_PREFIX + "logical-address-v1:" + sha256(JSON.stringify([sessionId, messageId]));
}

/** @param {{client: string, sessionId: string}} source */
export function isExplicitSave(source) {
  return explicitSaveAlias(source) !== undefined;
}

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
export function forgottenMemoryAliasDenial(source) {
  const alias = explicitSaveAlias(source);
  if (!alias) return undefined;
  return alias === "mcp"
    ? forgottenSharerReceiptDenial({ ...source, client: alias })
    : forgottenMemoryLogicalDenial(source);
}

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
function forgottenMemoryLogicalDenial(source) {
  return "forgotten-memory:" + forgottenLogicalAddressDenial(source);
}

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
export function forgottenMemoryMarker(source) {
  // Keep a one-way lookup for MCP after the original receipt and Raw are gone.
  return explicitSaveAlias(source) === "mcp" ? forgottenMemoryLogicalDenial(source) : undefined;
}

/** @param {Parameters<typeof receiptAddressDenial>[0]} source */
export function forgottenSourceAliasDenial(source) {
  const alias = explicitSaveAlias(source);
  if (!alias) return undefined;
  return alias === "non-mcp"
    ? forgottenLogicalAddressDenial(source)
    : forgottenReceiptAddressDenial({ ...source, client: "mcp" });
}

/** @param {string} key */
export function receiptIdentityDenial(key) {
  return "read-receipt-identity-v1:" + key;
}

/** @param {string} excerpt */
export function receiptExcerptDenial(excerpt) {
  return "read-receipt-prefix-v1:" + sha256(excerpt);
}
