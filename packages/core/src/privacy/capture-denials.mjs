import { CoreError } from "../errors.mjs";
import { fingerprintSigningKeyProbe, sha256Hex } from "./fingerprint.mjs";

/** @import { CaptureKey, CaptureMessage } from "../ports/capture.d.ts" */
/** @import { FingerprintKey } from "./fingerprint.mjs" */
/** @typedef {{facts: readonly unknown[], keys: readonly FingerprintKey[]}} Snapshot */

/** Bind the complete private batch, including blank positions, to the effective facts
 * and signer domains. A provider can replace a signer even while reusing its ID.
 * @param {CaptureKey} key @param {CaptureMessage[]} messages @param {Snapshot} snapshot */
async function digest(key, messages, { facts, keys }) {
  try {
    const ring = await Promise.all(keys.map(async k => [k.id, await fingerprintSigningKeyProbe(k.signingKey)]));
    // Stored admissions and caller objects need not have the same property order.
    const event = [key.scope.owner, key.scope.namespace, key.client, key.sessionId, key.eventId, key.payloadDigest];
    const copies = messages.map(({ id, content, role, occurredAtMs }) => [id, content, role, occurredAtMs]);
    return await sha256Hex(JSON.stringify([event, copies, facts, ring],
      (_, value) => typeof value === "bigint" ? String(value) : value));
  } catch {
    throw new CoreError("fingerprint_unavailable");
  }
}

// Tokens carry no caller-controlled verdicts. Each adapter owns its private table.
// Archive winners are always looked up and classified in the writer transaction.
export function createCapturePreparation() {
  /** @type {WeakMap<object, {digest: string, blocked: Set<number>}>} */
  const prepared = new WeakMap();
  return {
    /** @param {CaptureKey} key @param {CaptureMessage[]} messages @param {Snapshot} snapshot
     * @param {(message: CaptureMessage) => Promise<boolean>} denies */
    async prepare(key, messages, snapshot, denies) {
      const token = Object.freeze({});
      const blocked = new Set();
      for (const [index, message] of messages.entries()) {
        if (message.content && await denies(message)) blocked.add(index);
      }
      prepared.set(token, { digest: await digest(key, messages, snapshot), blocked });
      return token;
    },
    /** @param {object | undefined} token @param {CaptureKey} key @param {CaptureMessage[]} messages
     * @param {Snapshot} snapshot */
    async restore(token, key, messages, snapshot) {
      const entry = token && prepared.get(token);
      return entry && entry.digest === await digest(key, messages, snapshot) ? entry.blocked : undefined;
    },
  };
}

// Only the adapter that received Core's originals can recover them. Neither
// the admission arguments nor the ledger expose a transferable allow verdict.
export function createWithheldMarker() {
  /** @type {WeakMap<object, {payload: string, copies: CaptureMessage[], eligible: Set<number>, marked?: Set<number>}>} */
  const pending = new WeakMap();
  return {
    /** @param {object} tx @param {CaptureKey} key @param {readonly CaptureMessage[]} originals
     * @param {readonly number[]} eligible */
    bind(tx, key, originals, eligible) {
      if (pending.has(tx)) throw new CoreError("invalid_input");
      const entry = { payload: key.payloadDigest, copies: originals.map(m => ({ ...m })), eligible: new Set(eligible) };
      pending.set(tx, entry);
      return (/** @type {readonly number[]} */ withheld) => {
        if (pending.get(tx) !== entry) throw new CoreError("invalid_input");
        pending.set(tx, { ...entry, marked: new Set(withheld) });
      };
    },
    /** @param {object} tx @param {CaptureKey} key @param {CaptureMessage[]} batch */
    take(tx, key, batch) {
      const entry = pending.get(tx);
      if (!entry) return;
      pending.delete(tx);
      const { payload, copies, eligible, marked } = entry;
      if (copies.length !== batch.length ||
          copies.some((m, i) => m.id !== batch[i].id || m.role !== batch[i].role ||
            m.occurredAtMs !== batch[i].occurredAtMs || (batch[i].content && m.content !== batch[i].content))) {
        throw new CoreError("invalid_input");
      }
      // Never trust an absent or incomplete marker to clear an address.
      // Re-evaluate the original eligible copies on any discrepancy.
      const verified = payload === key.payloadDigest && marked && copies.every((m, i) => !eligible.has(i) ||
        batch[i].content === (marked.has(i) ? "" : m.content));
      return { copies, marked: verified ? marked : eligible, verified };
    },
  };
}
