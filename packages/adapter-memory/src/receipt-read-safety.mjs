// @ts-ignore Node supplies this module at runtime.
import { createHash } from "node:crypto";
import { allDigests, coreDigest } from "@cairn-ink/core";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";

/** @import { InspectReceipt, Receipt, Scope } from "@cairn-ink/core/ports" */
/** @import { State } from "./unit-of-work.mjs" */
/** @typedef {Receipt & { createdAtMs?: number, captureEventId?: string, includeUnknownTime?: true }} StoredReceipt */
/** @import { RawReadOptions } from "./raw.mjs" */
/** @typedef {ReturnType<ReturnType<typeof import("./fact-match.mjs").createFactMatcher>>} Policy */

/** @param {Pick<Receipt, "client" | "sessionId" | "messageId" | "role" | "excerpt">} receipt */
export function receiptIdentityKey({ client, sessionId, messageId, role, excerpt }) {
  // The legacy hash serializes the message ID under the eventId property.
  return sha256Hex(JSON.stringify({ client, sessionId, eventId: messageId, role, excerpt }));
}

/** @param {Scope["namespace"]} namespace @param {Pick<Receipt, "client" | "sessionId" | "messageId">} receipt */
export function receiptAddressKey(namespace, { client, sessionId, messageId }) {
  return createHash("sha256").update(JSON.stringify(["receipt-source-address-v1", namespace, client, sessionId, messageId])).digest("hex");
}

/** @param {Scope["namespace"]} namespace @param {Pick<Receipt, "sessionId" | "messageId">} source */
function forgottenLogicalAddressKey(namespace, { sessionId, messageId }) {
  return createHash("sha256").update(JSON.stringify(["forgotten-logical-address-v1", namespace, sessionId, messageId])).digest("hex");
}

/** @param {ReadonlySet<string>} denials @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} source */
export function hasForgottenSource(denials, namespace, source) {
  if (!denials.size) return false;
  if (denials.has(receiptAddressKey(namespace, source))) return true;
  if (!source.sessionId.startsWith("mcp-save:")) return false;
  return denials.has(source.client === "mcp" ? forgottenLogicalAddressKey(namespace, source) :
    receiptAddressKey(namespace, { ...source, client: "mcp" }));
}

/** @param {Scope["namespace"]} namespace @param {Parameters<typeof receiptAddressKey>[1]} receipt */
export function withdrawnReceiptAddressKey(namespace, receipt) {
  return "forgotten-memory:" + receiptAddressKey(namespace, receipt);
}

/** @param {State} state @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} receipt */
export function receiptAddressWithdrawn(state, namespace, receipt) {
  return state.receiptDenials.size > 0 && state.receiptDenials.has(withdrawnReceiptAddressKey(namespace, receipt));
}

/** @param {State} state @param {Scope["namespace"]} namespace
 * @param {Pick<Receipt, "client" | "sessionId" | "messageId">} source */
export function denyForgottenSource(state, namespace, source) {
  const key = receiptAddressKey(namespace, source);
  if (state.forgottenSources.has(key)) return false;
  state.forgottenSources.add(key);
  if (source.client !== "mcp" && source.sessionId.startsWith("mcp-save:")) {
    state.forgottenSources.add(forgottenLogicalAddressKey(namespace, source));
  }
  state.contextEpochs.set(namespace, (state.contextEpochs.get(namespace) ?? 1) + 1);
  return true;
}

/** @param {Scope["namespace"]} namespace @param {string} excerpt */
export function receiptExcerptDenial(namespace, excerpt) {
  return sha256Hex(JSON.stringify(["receipt-source-prefix-v1", namespace, excerpt]));
}

/** @param {import("./privacy.mjs").RingKeys} ringKeys
 * @param {ReturnType<typeof import("./raw.mjs").createRawPorts>["receiptSourcesVisible"]} [rawSourcesVisible]
 */
export function createReceiptReadSafety(ringKeys, rawSourcesVisible) {
  /** @param {State} state @param {Scope} scope @param {StoredReceipt} receipt
   * @param {Policy} policy @param {string} [key] @param {string} [admittedContent] @param {RawReadOptions} [options]
   */
  async function receiptWithheld(state, scope, receipt, policy, key, admittedContent,
    { maskedRead = true, queueMaskCheck, request } = {}) {
    const { excerpt } = receipt;
    if (state.receiptDenials.size) {
      const { namespace } = scope;
      if (state.receiptDenials.has(JSON.stringify([namespace, key ?? await receiptIdentityKey(receipt)])) ||
          state.receiptDenials.has(await receiptAddressKey(namespace, receipt)) ||
          (excerpt !== undefined && excerpt.length >= 799 &&
            state.receiptDenials.has(await receiptExcerptDenial(namespace, excerpt)))) return true;
    }

    const digests = [];
    if (excerpt !== undefined && policy.textFacts.length) {
      digests.push(...await allDigests(excerpt));
      for (const fingerprintKey of await ringKeys(scope.owner)) digests.push(await coreDigest(excerpt, fingerprintKey));
    }
    return policy.withholdsRaw(receipt, digests) ||
      (rawSourcesVisible ? !await rawSourcesVisible(state, scope, receipt, admittedContent, { maskedRead, queueMaskCheck, request }) : false);
  }

  /** @param {State} state @param {Scope} scope @param {StoredReceipt} receipt
   * @param {string | undefined} key @param {Policy} policy @param {RawReadOptions} [options] @returns {Promise<InspectReceipt | null>}
   */
  async function receiptReadSafety(state, scope, receipt, key, policy, options) {
    const { client, sessionId, messageId, role, occurredAtMs, id, excerpt, createdAtMs } = receipt;
    if (!client || !sessionId || !messageId || (role !== "user" && role !== "assistant") ||
        !id || !excerpt || createdAtMs === undefined || !key || key !== await receiptIdentityKey(receipt) ||
        await receiptWithheld(state, scope, { ...receipt, excerpt }, policy, key, undefined, options)) return null;
    return { client, sessionId, messageId, eventId: messageId, role, occurredAtMs, id, excerpt, createdAtMs };
  }

  return { receiptReadSafety, receiptWithheld };
}
