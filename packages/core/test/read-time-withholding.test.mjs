import assert from "node:assert/strict";
import { test } from "node:test";
import {
  coreDigest, coreFingerprintLabels, hostedV1Digest, legacyExactMac, userFingerprintKey,
} from "../src/privacy/fingerprint.mjs";
import * as passages from "../src/privacy/legacy-passages.mjs";
import { PRIVACY_REDACTION_VERSIONS, redactHostedCurrent, redactV1 } from "../src/privacy/redact.mjs";
import { normalizeForHash, prepareCoreText } from "../src/privacy/text.mjs";
import * as withholding from "../src/privacy/withholds.mjs";

const { forgetPassageMatcher, readTimePassageWithholding } = passages;
const { createTextWithholding, readTimeTextWithholding } = withholding;
const scope = { owner: "owner", namespace: null };
const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const plain = "The kiln is warm.";
const unrelated = "The glaze contact is fixture@example.net.";
const defaultKeys = async () => ({ fingerprintKey: null });

function fact(digest, { masked: marked, ...overrides } = {}) {
  return { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "forget",
    text: { digests: [digest], ...(marked && { maskedSpans: 1 }) }, ...overrides };
}

function unmarked(facts) {
  return facts.map(({ text: { maskedSpans, ...text }, ...fact }) => ({ ...fact, text }));
}

function countMasking(t, text) {
  let count = 0;
  const matchAll = String.prototype.matchAll;
  t.mock.method(String.prototype, "matchAll", function (pattern) {
    // The extended memory-secret scan runs at the start of each masking pass.
    if (String(this) === text && pattern.source?.includes("xox[abposr]")) count++;
    return matchAll.call(this, pattern);
  });
  return () => count;
}

test("passage withholding preserves original matches and adds masked whole passages", async () => {
  for (const digest of [coreDigest, hostedV1Digest]) {
    const facts = [fact(await digest(masked), { masked: true }), fact(await digest(plain))];
    const original = forgetPassageMatcher(scope, facts);
    const read = readTimePassageWithholding(scope, facts);
    for (const [text, before, after] of [
      [plain, true, true],
      [`Start. ${masked}\nEnd.`, true, true],
      [`Start. ${raw}\nEnd.`, false, true],
      [`A note says: ${raw}`, false, false],
      [unrelated, false, false],
    ]) {
      assert.equal(original(text), before, text);
      assert.equal(read(text), after, text);
      assert.equal(readTimePassageWithholding(scope, unmarked(facts))(text), before, text);
    }
    const overLimit = "x".repeat(200_001);
    assert.equal(read(overLimit), true);
    assert.equal(readTimePassageWithholding(scope, facts, { failClosed: false })(overLimit), false);
  }
});

test("passage withholding skips masking without eligible facts and gates the raw spelling", async t => {
  const forgotten = fact(await coreDigest(masked), { masked: true });
  const countRaw = countMasking(t, raw);
  for (const facts of [[], [{ ...forgotten, origin: "edit" }], [{ ...forgotten, owner: "other" }]]) {
    assert.equal(readTimePassageWithholding(scope, facts), forgetPassageMatcher(scope, facts));
  }
  assert.equal(countRaw(), 0);
  const read = readTimePassageWithholding(scope, [forgotten]);
  const countPlain = countMasking(t, plain);
  assert.equal(read(plain), false);
  assert.equal(countPlain(), 0);
  assert.equal(readTimePassageWithholding(scope, unmarked([forgotten]))(raw), false);
  assert.equal(countRaw(), 0);
  assert.equal(read(raw), true);
  assert.equal(countRaw(), 1);
});

test("both read-time predicates allow a different redacted secret in the same passage", async () => {
  const previouslyRedacted = "The kiln contact is sk-abcdefFromFixture99.";
  const facts = [fact(await coreDigest(previouslyRedacted), { masked: true })];
  assert.equal(forgetPassageMatcher(scope, facts)(raw), false);
  assert.equal(readTimePassageWithholding(scope, facts)(raw), true);
  assert.equal(await (await createTextWithholding(scope, facts, defaultKeys, false))([raw]), false);
  assert.equal(await (await readTimeTextWithholding(scope, facts, defaultKeys, false))([raw]), true);
  assert.equal(readTimePassageWithholding(scope, unmarked(facts))(raw), false);
  assert.equal(await (await readTimeTextWithholding(scope, unmarked(facts), defaultKeys, false))([raw]), false);
});

test("text withholding preserves the original and legacy inputs and follows their origin policy", async () => {
  const forgotten = fact(await coreDigest(masked), { masked: true });
  const legacy = fact(await hostedV1Digest(masked), { mode: "full", masked: true });
  const edited = fact(await coreDigest("The glaze contact is [REDACTED]."), { origin: "edit", masked: true });
  for (const allOrigins of [false, true]) {
    const facts = [forgotten, legacy, edited];
    const original = await createTextWithholding(scope, facts, defaultKeys, allOrigins);
    const read = await readTimeTextWithholding(scope, facts, defaultKeys, allOrigins);
    for (const [texts, legacyTexts, before, after] of [
      [[masked], undefined, true, true],
      [[raw], undefined, false, true],
      [[unrelated], undefined, false, allOrigins],
      [["The glaze contact is [REDACTED]."], undefined, allOrigins, allOrigins],
      [[unrelated], [`Start. ${masked} End.`], true, true],
      [[unrelated], [`Start. ${raw} End.`], false, true],
      [[unrelated], [], false, allOrigins],
    ]) {
      assert.equal(await original(texts, legacyTexts), before);
      assert.equal(await read(texts, legacyTexts), after);
      const control = await readTimeTextWithholding(scope, unmarked(facts), defaultKeys, allOrigins);
      assert.equal(await control(texts, legacyTexts), before);
    }
  }
});

test("text withholding gates each distinct input once and skips masking without eligible facts", async t => {
  const forgotten = fact(await coreDigest(masked), { masked: true });
  const countRaw = countMasking(t, raw);
  let keyLoads = 0;
  const loadKeys = async () => {
    keyLoads++;
    return defaultKeys();
  };
  const empty = await readTimeTextWithholding(scope, [], loadKeys, false);
  assert.equal(await empty([raw]), false);
  assert.equal(keyLoads, 0);
  const edit = { ...forgotten, origin: "edit" };
  const forgetOnly = await readTimeTextWithholding(scope, [edit], loadKeys, false);
  assert.equal(await forgetOnly([raw]), false);
  assert.equal(keyLoads, 0);
  const edited = await readTimeTextWithholding(scope, [edit], loadKeys, true);
  assert.equal(await edited([masked]), true);
  assert.equal(await edited([raw]), true);
  assert.equal(countRaw(), 1);
  const read = await readTimeTextWithholding(scope, [forgotten], loadKeys, false);
  const countPlain = countMasking(t, plain);
  assert.equal(await read([plain]), false);
  assert.equal(countPlain(), 0);
  assert.equal(await (await readTimeTextWithholding(scope, unmarked([forgotten]), defaultKeys, false))([raw]), false);
  assert.equal(countRaw(), 1);
  assert.equal(await read([raw, raw], [raw, raw]), true);
  assert.equal(countRaw(), 2);
  assert.equal(await read([raw], [raw]), true);
  assert.equal(countRaw(), 3);
  assert.equal(keyLoads, 2);
});

test("masked text uses the original keyless and active-key digest paths", async () => {
  const key = await userFingerprintKey("fixture signing key", scope.owner, coreFingerprintLabels);
  const cases = [[await hostedV1Digest(masked), null], [await coreDigest(masked, key), key]];
  for (const [digest, fingerprintKey] of cases) {
    const facts = [fact(digest, { masked: true })];
    const loadKeys = async () => ({ fingerprintKey });
    assert.notEqual(forgetPassageMatcher(scope, facts)?.(raw), true);
    const original = await createTextWithholding(scope, facts, loadKeys, false);
    const read = await readTimeTextWithholding(scope, facts, loadKeys, false);
    assert.equal(await original([raw]), false);
    assert.equal(await original([masked]), true);
    assert.equal(await read([raw]), true);
    assert.equal(await (await readTimeTextWithholding(scope, unmarked(facts), loadKeys, false))([raw]), false);
    assert.equal(await read([unrelated]), false);
  }
});

test("masked text uses each retained key, version, pipeline and label", async () => {
  const { v1, hostedCurrent, core } = PRIVACY_REDACTION_VERSIONS;
  const key = await userFingerprintKey("fixture retained signing key", scope.owner, coreFingerprintLabels);
  const labels = Object.freeze({ ...coreFingerprintLabels, legacyExactPrefix: "retained-exact:" });
  const digester = { alg: "hmac", keyId: key.id, label: "retained", mac: text => legacyExactMac(text, key, labels) };
  const { mac, ...domain } = digester;
  const input = `ｐａｓｓｗｏｒｄ＝fixtureLong ${raw}`;
  const stored = `ｐａｓｓｗｏｒｄ＝fixtureLong ${masked}`;
  const loadKeys = async () => ({ fingerprintKey: null, digesters: [digester] });
  const unrelatedDigest = await coreDigest(plain);
  for (const [pipeline, redactionVersion, spelling] of [
    ["hosted-v1", v1, redactV1(stored)],
    ["hosted-v1", hostedCurrent, redactHostedCurrent(stored)],
    ["core", core, prepareCoreText(stored)],
  ]) {
    const digest = { ...domain, pipeline, redactionVersion, value: await mac(normalizeForHash(spelling)) };
    const facts = [fact(digest, { masked: true })];
    const original = await createTextWithholding(scope, facts, loadKeys, false);
    const read = await readTimeTextWithholding(scope, facts, loadKeys, false);
    assert.notEqual(forgetPassageMatcher(scope, facts)?.(input), true);
    assert.equal(await original([input]), false);
    assert.equal(await original([spelling]), true);
    assert.equal(await read([input]), true);
    assert.equal(await (await readTimeTextWithholding(scope, unmarked(facts), loadKeys, false))([input]), false);
    assert.equal(await read([unrelated]), false);
    for (const override of [{ label: "other" }, { keyId: "other" }, { redactionVersion: 99 }]) {
      const wrongDomain = { ...facts[0], text: { digests: [{ ...digest, ...override }, unrelatedDigest], maskedSpans: 1 } };
      const check = await readTimeTextWithholding(scope, [wrongDomain], loadKeys, false);
      assert.equal(await check([input]), false);
      assert.equal(await (await readTimeTextWithholding(scope, unmarked([wrongDomain]), loadKeys, false))([input]), false);
    }
  }
});

test("a signer failure on a masked spelling withholds the text", async () => {
  const key = await userFingerprintKey("fixture retained signing key", scope.owner, coreFingerprintLabels);
  const mac = text => legacyExactMac(text, key, coreFingerprintLabels);
  const domain = { alg: "hmac", keyId: key.id, label: "retained" };
  const digest = { ...domain, pipeline: "core", redactionVersion: PRIVACY_REDACTION_VERSIONS.core,
    value: await mac(normalizeForHash(masked)) };
  const digester = { ...domain, mac: async text => {
    if (text.includes("[redacted]")) throw new Error("fixture signer failure");
    return mac(text);
  } };
  const loadKeys = async () => ({ fingerprintKey: null, digesters: [digester] });
  const facts = [fact(digest, { masked: true })];
  const original = await createTextWithholding(scope, facts, loadKeys, false);
  const read = await readTimeTextWithholding(scope, facts, loadKeys, false);
  assert.equal(await original([masked]), true);
  assert.equal(await original([raw]), false);
  // The masked verdict cannot be determined, so the read withholds the text.
  assert.equal(await read([raw]), true);
  assert.equal(await (await readTimeTextWithholding(scope, unmarked(facts), loadKeys, false))([raw]), false);
});
