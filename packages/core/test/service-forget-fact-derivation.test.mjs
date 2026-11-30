import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  allDigests, coreDigest, coreFingerprintLabels, legacyExactMac, passageShingles, sha256Hex, textVariants,
} from "../src/privacy/fingerprint.mjs";
import { collectRedactedSecretValues, redactCore, redactHostedCurrent, redactV1 } from "../src/privacy/redact.mjs";
import { cleanContent, normalizeForHash, prepareCoreText } from "../src/privacy/text.mjs";
import { createMemoryService } from "../src/service/index.mjs";

// CI runs the core suite before installing the sibling adapter's dependencies.
const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const scope = { owner: "owner", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const ordinary = "The garden gate opens toward the pond.";
const secretText = `The fixture contains Bearer ${"x".repeat(18)} today.`;
const foreignText = "The shelves were painted yesterday.";
const now = 12_345;

async function setup(text, { hasKey = true, windows = false, hashText = text, hooked = true } = {}) {
  const storage = createMemoryAdapter({ now: () => now, hostWriteHooks: hooked,
    capabilities: { fingerprintKey: hasKey, embeddingRequiredOnInsert: false } });
  const textHash = "sha256:" + (await coreDigest(hashText)).value;
  const { id } = await storage.uow.run(scope.owner, { pauseLock: true }, tx =>
    storage.memories.insert(tx, scope, {
      kind: "fact", origin: "explicit", text, textHash, confidence: 1, source,
      createdAtMs: now - 1000, embedding: { model: "fixture", vector: Float32Array.of(1, 0) },
    }, [], now));
  const row = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.memories.get(tx, scope, id));
  const forgets = [];
  const hostWriteHooks = {
    async beforeSave() { return { status: "proceed" }; },
    async beforeCorrect() { return { status: "proceed" }; },
    async onSave() {},
    async onCorrect() {},
    async onForget(_tx, event) { forgets.push(event); },
    async onCaptureFinish() {},
  };
  const service = createMemoryService({
    storage, config: { explicitWindowFence: { enabled: windows } },
    clock: { nowMs: () => now, monotonicMs: () => now, sha256Hex,
      hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: hasKey ? { model: "fixture", contextWindow: 32_768, countTokens: () => 1,
      async call() { assert.fail("forget must not call the model"); } } : null,
    ...(hooked && { hostWriteHooks }),
  });
  return { storage, service, row, forgets, key: await storage.keys.userKey(scope.owner) };
}

async function derivedFingerprints(text, key) {
  const spellings = new Set([text, ...textVariants(text, prepareCoreText(text)).map(([variant]) => variant)]);
  const digests = new Set();
  const shingles = new Set();
  for (const spelling of spellings) {
    for (const { alg, value } of await allDigests(spelling, null)) digests.add(`${alg}:${value}`);
    digests.add(`sha256:${await sha256Hex(normalizeForHash(spelling))}`);
    if (key) {
      const { value } = await coreDigest(spelling, key);
      digests.add(`hmac:${value}`);
      digests.add(`hmac:${await legacyExactMac(spelling, key, coreFingerprintLabels)}`);
      for (const shingle of await passageShingles(spelling, key, coreFingerprintLabels)) shingles.add(shingle);
    }
  }
  return { digests, shingles };
}

function holdsSecret(text, key) {
  const cleaned = cleanContent(text);
  const normalized = cleaned.normalize("NFKC");
  if (key) {
    return [text, normalized].some(spelling =>
      redactCore(spelling) !== spelling || redactV1(spelling) !== spelling || redactHostedCurrent(spelling) !== spelling);
  }
  const masked = new Set();
  for (const spelling of new Set([text, cleaned, normalized])) collectRedactedSecretValues(spelling, masked);
  return [...masked].some(value => normalizeForHash(cleanContent(value)).length > 0);
}

function assertTextFingerprints(fact, row, key, derived, heldSecret) {
  assert.equal(fact.mode, key ? "full" : "exact");
  assert.equal(fact.text.keyId, key?.id ?? null);
  assert.equal(fact.legacyTextHash, undefined);
  assert.ok(fact.text.digests.length > 0);
  for (const { alg, value, keyId } of fact.text.digests) {
    const digest = `${alg}:${value}`;
    const isStoredHash = alg === "sha256" && digest === row.textHash;
    // A host that mirrors the forgotten row copies the row's own stored hash for a non-secret row.
    if (heldSecret) assert.equal(isStoredHash, false, "secret row's stored hash is present");
    assert.ok(derived.digests.has(digest) || (isStoredHash && !heldSecret),
      `${alg} digest is outside the predecessor's text variants`);
    assert.equal(keyId, alg === "hmac" ? key?.id : null);
    if (key && heldSecret) assert.equal(alg, "hmac");
  }
  if (key) {
    assert.ok(fact.text.shingles.length > 0);
    assert.deepEqual(fact.text.embedding, Array.from(row.embedding.vector));
    for (const shingle of fact.text.shingles) {
      assert.ok(derived.shingles.has(shingle), "shingle is outside the predecessor's text variants");
    }
  } else {
    assert.equal(fact.text.shingles, undefined);
    assert.equal(fact.text.embedding, undefined);
  }
}

const cases = [
  { name: "English", text: ordinary },
  { name: "CJK", text: "記得把花園的小門關好。" },
  { name: "a held secret", text: secretText, secret: true },
  { name: "a distinct NFKC spelling", text: "The Ⅳ shelf has Ａ labels.", nfkc: true },
  { name: "a keyless predecessor", text: ordinary, hasKey: false },
  { name: "a predecessor with source windows", text: ordinary, windows: true },
  { name: "a held secret with a foreign stored hash", text: secretText, hashText: foreignText, secret: true },
  { name: "a keyless secret with a foreign stored hash", text: secretText, hashText: foreignText, hasKey: false, secret: true },
];

for (const { name, text, hasKey = true, windows, hashText, secret = false, nfkc } of cases) {
  test(`forget writes only derivable text fingerprints for ${name}`, async () => {
    const { storage, service, row, forgets, key } = await setup(text, { hasKey, windows, hashText });
    assert.equal(row.text, text);
    assert.equal(key !== null, hasKey);
    const heldSecret = holdsSecret(row.text, key);
    assert.equal(heldSecret, secret);
    if (heldSecret) assert.match(prepareCoreText(row.text), /\[REDACTED\]/u);
    if (nfkc) assert.notEqual(row.text.normalize("NFKC"), row.text);

    assert.equal((await service.forget(scope, row.id, source)).status, "forgotten");
    assert.equal(forgets.length, 1);
    const [{ predecessor, facts: references }] = forgets;
    assert.equal(predecessor.id, row.id);
    assert.equal(predecessor.revision, row.revision);
    const [{ facts: stored }] = await storage.harness.dump();
    assert.deepEqual(references.map(({ factId }) => factId).sort(), stored.map(({ factId }) => factId).sort());
    assert.deepEqual(references.map(({ kind }) => kind), windows ? ["text", "window", "window"] : ["text"]);

    const derived = await derivedFingerprints(row.text, key);
    if (hashText) assert.equal(derived.digests.has(row.textHash), false);
    for (const { factId, kind, epoch, createdAtMs } of references) {
      const record = stored.find(candidate => candidate.factId === factId);
      assert.equal(BigInt(record.epoch), epoch);
      assert.equal(record.createdAtMs, createdAtMs);
      const { fact } = record;
      assert.equal(fact.kind, kind);
      if (fact.kind === "text") assertTextFingerprints(fact, row, key, derived, heldSecret);
    }
  });
}

for (const hasKey of [true, false]) {
  test(`hooked ${hasKey ? "keyed" : "keyless"} forget carries the row's foreign stored hash`, async () => {
    const { storage, service, row, forgets, key } = await setup(ordinary, {
      hasKey, windows: true, hashText: foreignText,
    });
    assert.equal(key !== null, hasKey);
    const heldSecret = holdsSecret(row.text, key);
    assert.equal(heldSecret, false);
    assert.equal((await service.forget(scope, row.id, source)).status, "forgotten");

    const [{ facts: stored }] = await storage.harness.dump();
    const textFacts = stored.filter(({ fact }) => fact.kind === "text");
    assert.equal(textFacts.length, 1);
    const [{ fact, factId, epoch, createdAtMs }] = textFacts;
    const derived = await derivedFingerprints(row.text, key);
    assertTextFingerprints(fact, row, key, derived, heldSecret);
    const exceptions = fact.text.digests.map(({ alg, value }) => `${alg}:${value}`)
      .filter(digest => !derived.digests.has(digest));
    assert.deepEqual(exceptions, [row.textHash]);

    assert.equal(forgets.length, 1);
    assert.deepEqual(forgets[0].facts.filter(({ kind }) => kind === "text"),
      [{ kind: "text", factId, epoch: BigInt(epoch), createdAtMs }]);
  });
}

test("forget without hooks can erase a row with a historical stored digest", async () => {
  const { service, row } = await setup(ordinary, {
    hooked: false, hashText: foreignText,
  });
  assert.equal((await service.forget(scope, row.id, source)).status, "forgotten");
});
