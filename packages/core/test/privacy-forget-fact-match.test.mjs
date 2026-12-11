import assert from "node:assert/strict";
import { test } from "node:test";
import { factHidesRow, prepareRowMatcher, prepareRowMatchFact } from "../src/index.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const source = { client: "fixture-client", sessionId: "fixture-thread", occurredAtMs: 10 };
const hex = digit => digit.repeat(64);
const sha = digit => ({ alg: "sha256", pipeline: "core", value: hex(digit), keyId: null, redactionVersion: 1 });
const mac = keyId => ({ ...sha("c"), alg: "hmac", keyId });
const shingles = [hex("d"), hex("e"), hex("f")];
const raw = { type: "raw", scope, source, sessionKeyHash: hex("1"), messageKey: "fixture-message",
  startUtf16: 0, endUtf16: 8, digests: [sha("b")], shingles: [hex("0")], keyId: "active" };
const memory = { type: "memory", scope, source, memoryId: "fixture-memory", revision: 2, digests: raw.digests };
const text = { kind: "text", mode: "full", text: { digests: [sha("a")], shingles, keyId: "active", embedding: [1, 0] } };

test("prepared forget matchers agree with direct matching for every fact and row", () => {
  const facts = {
    text,
    exact: { ...text, mode: "exact", text: { digests: [sha("a")] } },
    session: { kind: "session", session: { client: source.client, sessionId: source.sessionId } },
    window: { kind: "window", client: source.client, window: { startMs: 10, endMs: 20 } },
    rawSpan: { kind: "rawSpan", sessionKeyHash: raw.sessionKeyHash, messageKey: raw.messageKey,
      startUtf16: 2, endUtf16: 6, contentDigest: hex("2") },
    identity: { kind: "identity", memoryId: memory.memoryId, throughRevision: memory.revision },
    malformed: { ...text, text: { ...text.text, embedding: Array(2) } },
    retiredKey: { kind: "text", mode: "exact", text: { digests: [mac("retired")] } },
  };
  const rows = {
    digestHit: { ...raw, digests: [sha("a")] },
    shingleHit: { ...raw, shingles },
    vectorHit: { ...memory, embedding: new Float32Array([1, 0]) },
    keyMismatch: { ...raw, digests: [mac("active")] },
    retiredKeyHit: { ...raw, digests: [mac("retired")], keyId: "retired" },
    overlap: raw,
    adjacent: { ...raw, startUtf16: 6, source: { ...source, occurredAtMs: 20, sessionId: "other-thread" } },
    unbound: { ...raw, sessionKeyHash: "", messageKey: "", source: undefined },
    otherScope: { ...raw, scope: { ...scope, namespace: "other" } },
  };
  const variants = Object.entries(facts).map(([name, fact]) => {
    const stored = { fact: { ...scope, origin: "forget", actionId: "fixture-action", ...fact } };
    return { name, stored, prepared: prepareRowMatchFact(stored) };
  });
  const defaultExpected = {
    digestHit: { text: true, exact: true },
    shingleHit: { text: true, exact: false },
    vectorHit: { identity: true },
    keyMismatch: { retiredKey: "ineligible" },
    retiredKeyHit: { retiredKey: true },
    overlap: { session: true, window: true, rawSpan: true, text: false },
    adjacent: { session: false, window: false, rawSpan: false },
    unbound: { session: "ineligible", window: "ineligible", rawSpan: "ineligible" },
    otherScope: { text: false, session: false, window: false, rawSpan: false },
  };
  for (const policy of [{}, { vectorSuppression: true, rowShingles: false }]) {
    for (const [rowName, row] of Object.entries(rows)) {
      const match = prepareRowMatcher(row, policy);
      for (const { name, stored, prepared } of variants) {
        const label = `${rowName} / ${name} / ${JSON.stringify(policy)}`;
        const result = match(prepared);
        assert.equal(result, factHidesRow(stored, row, policy), label);
        if (name === "malformed") assert.equal(result, "ineligible", label);
        if (!policy.vectorSuppression && Object.hasOwn(defaultExpected[rowName], name)) {
          assert.equal(result, defaultExpected[rowName][name], label);
        }
        if (policy.vectorSuppression && name === "text" && rowName === "vectorHit") assert.equal(result, true, label);
      }
    }
  }
});
