import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, hostedV1Digest, sha256Hex, userFingerprintKey } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, readTimeMaskedPassageWithholding } from "../src/privacy/legacy-passages.mjs";
import { withProjectedDigests } from "../src/privacy/mask-evidence.mjs";
import { createTextWithholding, readTimeMaskedTextWithholding, readTimeTextWithholding } from "../src/privacy/withholds.mjs";
import { predecessorFact } from "../src/service/writes.mjs";
import { redactionService, scope } from "./helpers/memory-redaction-scenarios.mjs";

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

const rawOptions = { allOrigins: true, legacyPassages: false };
const cardOptions = { allOrigins: true };
const key = await userFingerprintKey("test signing key", scope.owner, coreFingerprintLabels);
const loadKeys = async () => ({ fingerprintKey: key });
const keyless = async () => ({ fingerprintKey: null });
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";

async function keyedPredecessor(text, origin) {
  const row = { id: "memory", revision: 1, createdAtMs: 1, text, textHash: "sha256:" + (await coreDigest(text)).value };
  return (await predecessorFact(scope, row, key, { sha256Hex }, origin)).fact;
}

test("masked reads use the same fact origins and lanes as their original Raw and card counterparts", async () => {
  const stored = await keyedPredecessor(masked, "forget");
  const otherDigest = await coreDigest("Unrelated visitor instructions.");
  const shingle = withProjectedDigests(stored, [otherDigest]);
  const legacy = { ...stored, text: { digests: [await hostedV1Digest(masked)], maskedSpans: 1 } };
  const rawWindow = `Opening. ${raw} Closing.`;
  const maskedWindow = `Opening. ${masked} Closing.`;

  for (const origin of ["forget", "correct", "edit", "backfill", "import"]) {
    const shingles = [{ ...shingle, origin }];
    const originalShingle = await createTextWithholding(scope, shingles, loadKeys, true);
    const expectedShingle = await originalShingle([masked], []);
    assert.equal(expectedShingle, true, origin);
    for (const options of [rawOptions, cardOptions]) {
      const read = await readTimeMaskedTextWithholding(scope, shingles, loadKeys, options);
      assert.equal(await read([raw], []), expectedShingle, origin);
    }
    const forgetOnly = await readTimeMaskedTextWithholding(scope, shingles, loadKeys);
    assert.equal(await forgetOnly([raw], []), origin === "forget", origin);

    const history = [{ ...legacy, origin }];
    const originalLegacy = await createTextWithholding(scope, history, keyless, true);
    const cardLegacy = await readTimeMaskedTextWithholding(scope, history, keyless, cardOptions);
    const rawLegacy = await readTimeMaskedTextWithholding(scope, history, keyless, rawOptions);
    assert.equal(await originalLegacy([], [maskedWindow]), true, origin);
    assert.equal(await cardLegacy([], [rawWindow]), await originalLegacy([], [maskedWindow]), origin);
    assert.equal(await rawLegacy([], [rawWindow]), await originalLegacy([], []), origin);

    const originalPassage = forgetPassageMatcher(scope, history);
    const maskedPassage = readTimeMaskedPassageWithholding(scope, history);
    const expectedPassage = originalPassage?.(maskedWindow) ?? false;
    assert.equal(expectedPassage, origin === "forget", origin);
    assert.equal(maskedPassage(rawWindow), expectedPassage, origin);
  }
});

test("a correction's edit fact withholds a card and Raw only through the masked text spelling", async () => {
  const storage = createMemoryAdapter();
  const service = redactionService(storage);
  const saved = await service.save(raw);
  assert.equal(saved.status, "saved");
  assert.equal(saved.item.text, masked);
  const corrected = await service.correct(saved.item, "The studio switched to a different booking system.");
  assert.equal(corrected.status, "saved");
  const { passages } = await storage.uow.run(scope.owner, { readOnly: true },
    tx => storage.suppressions.snapshot(tx, scope, {}));
  assert.equal(passages.length, 1);
  const { fact } = passages[0];
  assert.equal(fact.origin, "edit");
  assert.equal(fact.text.maskedSpans, 1);

  const facts = [fact];
  const original = await createTextWithholding(scope, facts, keyless, true);
  assert.equal(await original([masked], []), true);
  const cardText = "The kiln contact is bookings@example.org.";
  const rawText = "The kiln contact is studio@example.com.";
  for (const [input, options] of [[cardText, cardOptions], [rawText, rawOptions]]) {
    assert.equal(await original([input], []), false);
    const read = await readTimeMaskedTextWithholding(scope, facts, keyless, options);
    assert.equal(await read([input]), true);
  }
  const combined = await readTimeTextWithholding(scope, facts, keyless, true);
  assert.equal(await combined([cardText]), true);
  assert.equal(readTimeMaskedPassageWithholding(scope, facts)(rawText), false);
  assert.equal(readTimeMaskedPassageWithholding(scope, [{ ...fact, origin: "forget" }])(rawText), true);
});

test("an edit skip cannot shift the anchor plan's forget-only passage indexes", async () => {
  const facts = [
    await keyedPredecessor("Apply ultraviolet primer before the repair. Access pin [REDACTED].", "edit"),
    await keyedPredecessor(masked, "forget"),
    await keyedPredecessor("A quivering sandstone anchor belongs by [REDACTED] in the warehouse.", "forget"),
  ];
  const text = await readTimeMaskedTextWithholding(scope, facts, loadKeys, rawOptions);
  const { plan } = await text.withAnchorPlan([raw]);
  assert.ok(plan);
  const original = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key });
  const planned = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key, plan });
  assert.equal(original(raw), true);
  assert.equal(planned(raw), original(raw));
});
