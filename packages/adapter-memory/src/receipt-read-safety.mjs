// @ts-ignore Node supplies this module at runtime.
import { createHash } from "node:crypto";
import { allDigests, coreDigest } from "@cairn-ink/core";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { hasMaskEvidence } from "../../core/src/privacy/mask-evidence.mjs";
import { prepareMaskedTextRead } from "../../core/src/privacy/withholds.mjs";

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
  return hasExplicitSaveAlias(denials, namespace, source);
}

/** @param {ReadonlySet<string>} denials @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} source @param {string} [prefix] */
function hasExplicitSaveAlias(denials, namespace, source, prefix = "") {
  if (!source.sessionId.startsWith("mcp-save:")) return false;
  const alias = source.client === "mcp" ? forgottenLogicalAddressKey(namespace, source) :
    receiptAddressKey(namespace, { ...source, client: "mcp" });
  return denials.has(prefix + alias);
}

const WITHDRAWN = "forgotten-memory:";

/** @param {State} state @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} receipt */
export function withdrawReceiptAddress(state, namespace, receipt) {
  const key = receiptAddressKey(namespace, receipt);
  state.receiptDenials.add(key);
  state.receiptDenials.add(WITHDRAWN + key);
  if (receipt.client !== "mcp" && receipt.sessionId.startsWith("mcp-save:")) {
    state.receiptDenials.add(WITHDRAWN + forgottenLogicalAddressKey(namespace, receipt));
  }
}

/** @param {ReadonlySet<string>} denials @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} source */
export function hasRawReceiptDenial(denials, namespace, source) {
  return denials.size > 0 && (denials.has(receiptAddressKey(namespace, source)) ||
    hasExplicitSaveAlias(denials, namespace, source, WITHDRAWN));
}

/** @param {Scope["namespace"]} namespace @param {Parameters<typeof receiptAddressKey>[1]} receipt */
export function withdrawnReceiptAddressKey(namespace, receipt) {
  return WITHDRAWN + receiptAddressKey(namespace, receipt);
}

/** @param {State} state @param {Scope["namespace"]} namespace
 * @param {Parameters<typeof receiptAddressKey>[1]} receipt */
export function receiptAddressWithdrawn(state, namespace, receipt) {
  return state.receiptDenials.size > 0 && (state.receiptDenials.has(withdrawnReceiptAddressKey(namespace, receipt)) ||
    hasExplicitSaveAlias(state.receiptDenials, namespace, receipt, WITHDRAWN));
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
 * @param {ReturnType<typeof import("./privacy.mjs").createFingerprintProvider>["retainedDigestersForFacts"]} [retainedDigestersForFacts]
 */
export function createReceiptReadSafety(ringKeys, rawSourcesVisible, retainedDigestersForFacts) {
  /** @param {State} state @param {Scope} scope @param {StoredReceipt} receipt
   * @param {Policy} policy @param {string} [key] @param {string} [admittedContent] @param {RawReadOptions} [options]
   */
  async function receiptWithheld(state, scope, receipt, policy, key, admittedContent,
    { maskedRead = true, queueMaskCheck, request } = {}) {
    const { excerpt } = receipt;
    if (state.receiptDenials.size) {
      const { namespace } = scope;
      if (state.receiptDenials.has(JSON.stringify([namespace, key ?? await receiptIdentityKey(receipt)])) ||
          hasRawReceiptDenial(state.receiptDenials, namespace, receipt) ||
          (excerpt !== undefined && excerpt.length >= 799 &&
            state.receiptDenials.has(await receiptExcerptDenial(namespace, excerpt)))) return true;
    }

    const digests = [];
    /** @type {import("@cairn-ink/core").FingerprintKey[] | undefined} */
    let keys;
    if (excerpt !== undefined && policy.textFacts.length) {
      digests.push(...await allDigests(excerpt));
      keys = await ringKeys(scope.owner);
      for (const fingerprintKey of keys) digests.push(await coreDigest(excerpt, fingerprintKey));
    }
    if (policy.withholdsRaw(receipt, digests) ||
        (rawSourcesVisible && !await rawSourcesVisible(state, scope, receipt, admittedContent,
          { maskedRead, queueMaskCheck, request }))) return true;
    if (!maskedRead || excerpt === undefined || !policy.textFacts.some(hasMaskEvidence)) return false;
    const check = async () => {
      const compare = await prepareMaskedTextRead(scope, policy.textFacts, async () => ({
        fingerprintKey: keys?.[0] ?? null,
        digesters: await retainedDigestersForFacts?.(scope.owner, state.facts),
      }), { allOrigins: true });
      return (await compare([excerpt], undefined, false)).outcome;
    };
    if (!queueMaskCheck) return await check() !== "clear";
    queueMaskCheck(check);
    return false;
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
