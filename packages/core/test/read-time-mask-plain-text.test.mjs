import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const textUrl = new URL("../src/privacy/text.mjs", import.meta.url).href;
const probeKey = Symbol.for("cairn.test.mask-plain-text");
const probe = globalThis[probeKey] = { full: false, scans: 0 };
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== textUrl) return loaded;
    const source = Buffer.from(loaded.source).toString("utf8")
      .replace("if (cannotChangeComparisonSpelling(text, workLimit)) return [];",
        "if (!maskProbe.full && cannotChangeComparisonSpelling(text, workLimit)) return [];")
      .replace("const sentences = sentencesOf(text);", "maskProbe.scans++; const sentences = sentencesOf(text);");
    return { ...loaded, source: 'const maskProbe = globalThis[Symbol.for("cairn.test.mask-plain-text")];\n' + source };
  },
});
const [{ KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts }, { coreDigest, coreFingerprintLabels, userFingerprintKey },
  { createTextWithholding, prepareMaskedTextRead }, { forgetPassageMatcher, prepareMaskedShaRead }] = await Promise.all([
  import(textUrl), import("../src/privacy/fingerprint.mjs"), import("../src/privacy/withholds.mjs"),
  import("../src/privacy/legacy-passages.mjs"),
]).finally(() => hooks.deregister());

const scope = { owner: "owner", namespace: null };
const original = "Kiln manual 19 is on the shelf.";
const contact = "The kiln contact is guest@example.test.";
const masked = "The kiln contact is [REDACTED].";
const retainedRaw = "The glaze desk can call 202-555-0143.";
const retainedMasked = "The glaze desk can call [REDACTED].";
const overflow = Array.from({ length: 150 }, (_, i) => `Kiln order ${i + 2100} is $24.50.`).join(" ");

function seededTexts() {
  let state = 0x45f109a1;
  function pick(items) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return items[(state >>> 16) % items.length];
  }
  const plain = ["Clay", "kiln", "spare", "parts", "123", "456", "9", "?", ".", "  ", "front desk"];
  const cases = [
    "Inventory entry 4095 records the studio checklist and the next scheduled review.",
    ".!? ".repeat(20), "A? ".repeat(26), "A? ".repeat(27),
    "Kiln password is fixture123.", "Kiln passwd is fixture123.", "Kiln pwd is fixture123.",
    "A Bearer 123456abcdefgh token.", "A AKIAABCDEFGHIJKLMNOP token.",
    "A ASIAABCDEFGHIJKLMNOP token.", "A AIza" + "a".repeat(35),
    "eyJ" + "a".repeat(10) + "." + "b".repeat(10) + "." + "c".repeat(10),
    "The number is 02 123 4567.", "The number is １２３４５６７.",
    "The contact is guest＠example.test.", "A pass\0word is fixture123.",
    "Milk. \u212A\u0301 Σ test.", "The contact is \"a b\"@example.test.",
  ];
  return [...cases, ...Array.from({ length: 160 }, () =>
    Array.from({ length: pick([2, 5, 13]) }, () => pick(plain)).join(" "))];
}

async function inMode(full, call) {
  probe.full = full;
  try {
    return await call();
  } finally {
    probe.full = false;
  }
}

test("short plain text skips the spelling scan and preserves whole spellings and work limits", async () => {
  const texts = [...seededTexts(), contact, retainedRaw, overflow];
  function enumerate(raw, limit) {
    const whole = new Set(["prior spelling"]);
    const variants = maskedComparisonTexts(raw, whole, limit);
    return [variants, [...whole]];
  }
  for (const raw of texts) {
    for (const limit of [undefined, 0, KEYLESS_MASK_WORK_UNITS]) {
      const reference = await inMode(true, () => enumerate(raw, limit));
      assert.deepEqual(enumerate(raw, limit), reference, JSON.stringify([raw, limit]));
    }
  }
  probe.scans = 0;
  assert.deepEqual(enumerate(texts[0], KEYLESS_MASK_WORK_UNITS), [[], ["prior spelling"]]);
  assert.equal(probe.scans, 0);
  await inMode(true, () => enumerate(texts[0], KEYLESS_MASK_WORK_UNITS));
  assert.equal(probe.scans, 1);
});

test("each original and masked lane agrees with exhaustive comparison, including failures", async () => {
  const active = await userFingerprintKey("active fixture key", scope.owner, coreFingerprintLabels);
  const retained = await userFingerprintKey("retained fixture key", scope.owner, coreFingerprintLabels);
  const fact = (actionId, digests, marked = true) => ({
    ...scope, actionId, origin: "forget", kind: "text", mode: "exact",
    text: { digests, ...(marked && { maskedSpans: 1 }) },
  });
  const facts = [fact("plain", [await coreDigest(original)], false), fact("contact", [await coreDigest(masked)])];
  const retainedFact = fact("retained", [await coreDigest(retainedMasked, retained)]);
  const keyless = async () => ({ fingerprintKey: null });
  const keyed = async () => ({ fingerprintKey: active, digesters: [{
    alg: "hmac", label: "core", keyId: retained.id,
    mac: async () => { throw new Error("Retained signer unavailable"); },
  }] });
  const comparisons = [];
  for (const [stored, keys, key] of [[facts, keyless, null], [[...facts, retainedFact], keyed, active]]) {
    const originalText = await createTextWithholding(scope, facts, keyless);
    const originalSha = forgetPassageMatcher(scope, stored);
    const maskedText = await prepareMaskedTextRead(scope, stored, keys);
    const maskedSha = prepareMaskedShaRead(scope, stored, { fingerprintKey: key });
    const compare = async raw => [
      await originalText([raw]), originalSha(raw), (await maskedText([raw])).outcome, maskedSha(raw),
    ];
    const texts = [original, contact, retainedRaw, overflow, ...seededTexts().slice(0, 64)];
    const reference = await inMode(true, async () => {
      const outcomes = [];
      for (const raw of texts) outcomes.push(await compare(raw));
      return outcomes;
    });
    for (const [index, raw] of texts.entries()) assert.deepEqual(await compare(raw), reference[index], raw);
    comparisons.push(reference);
  }
  assert.deepEqual(comparisons[0].slice(0, 4), [
    [true, true, "clear", "clear"],
    [false, false, "masked", "masked"],
    [false, false, "clear", "clear"],
    [false, false, "unavailable", "unavailable"],
  ]);
  assert.deepEqual(comparisons[1][2], [false, false, "unavailable", "clear"]);
});
