import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  coreDigest, fingerprintLegacyCapture, passageShingles, prepareRowMatchFact, userFingerprintKey,
} from "../../core/src/index.mjs";
import { signShingleGrams } from "../../core/src/privacy/fingerprint.mjs";
import { redactHostedCurrent, redactV1 } from "../../core/src/privacy/redact.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";
import { HOSTED_FINGERPRINT_LABELS as labels } from "../src/fingerprint-labels.mjs";
import { forgottenSourceFilter, prepareRawTextMatcher } from "../src/raw-purge.mjs";
import { createRawScanFingerprints, verifiedForgetSignatures, verifyForgetGrams } from "../src/raw-text-fingerprints.mjs";
import { keyedForgetPassages } from "../../core/src/privacy/legacy-passages.mjs";

const scope = { owner: "owner", namespace: null };
const client = "fixture";
const sessionId = "source";
const reference = "abc🐢defghijkl";
const atThreshold = "ＡＢＣ🐢ＤＥＦＧＨ ultraviolet";
const belowThreshold = "ＡＢＣ🐢ＤＥＦＧ ultraviolet";
const disjoint = "zzzzzzzz";

const keyFor = () => userFingerprintKey(randomBytes(32).toString("hex"), scope.owner, labels);

async function storedFact(key, factId, text, shingles, digests) {
  return { factId, fact: { ...scope, kind: "text", mode: "full", origin: "forget", actionId: factId,
    text: { keyId: key.id, shingles: shingles ?? await passageShingles(text, key, labels),
      digests: digests ?? [await coreDigest("Comparable digest for containment checks")] } } };
}

function judge(facts, keys, grams, pipeline = "core") {
  const scanFingerprints = grams && createRawScanFingerprints(grams);
  const match = prepareRawTextMatcher(scope, keys.map(key => ({ key, pipeline })), facts.map(prepareRowMatchFact), scanFingerprints);
  const denies = forgottenSourceFilter(scope, facts, { fingerprintKeys: () => keys, scanFingerprints });
  return async (content, legacy) => [await match(content, legacy),
    await denies({ client, sessionId, content, messageId: "message", occurredAtMs: null })];
}

function countSigns(t) {
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const counts = { calls: 0, disjointGrams: 0 };
  t.mock.method(crypto.subtle, "sign", (algorithm, key, bytes) => {
    assert.equal(algorithm, "HMAC");
    counts.calls++;
    if (Buffer.from(bytes).toString() === "zzzz") counts.disjointGrams++;
    return sign(algorithm, key, bytes);
  });
  return counts;
}

function plainGrams(text) {
  const points = [...normalizeForHash(text)];
  return new Set(points.slice(3).map((_, i) => points.slice(i, i + 4).join("")));
}

function spellings(content) {
  const raw = new Set([content, redactV1(content), redactHostedCurrent(content)].map(normalizeForHash));
  const denial = new Set([content, redactV1(content), redactV1(content.normalize("NFKC")), prepareCoreText(content)]
    .map(normalizeForHash));
  return { raw, denial, shared: new Set([...raw, ...denial]) };
}

test("verified Raw and ledger fingerprints preserve the containment boundary and an empty intersection", async () => {
  const key = await keyFor();
  const fact = await storedFact(key, "boundary", reference);
  const grams = await verifyForgetGrams([fact], [key], new Map([[fact.factId, reference]]));
  assert.deepEqual(grams, plainGrams(reference));
  assert.equal(fact.fact.text.shingles.length, 10);
  const shared = text => [...plainGrams(text)].filter(gram => grams.has(gram)).length;
  assert.equal(shared(atThreshold), 6);
  assert.equal(shared(belowThreshold), 5);
  assert.equal(shared(disjoint), 0);
  const unfiltered = judge([fact], [key]);
  const filtered = judge([fact], [key], grams);
  for (const [text, withheld] of [[atThreshold, true], [belowThreshold, false], [disjoint, false]]) {
    assert.deepEqual(await unfiltered(text), [withheld, withheld]);
    assert.deepEqual(await filtered(text), [withheld, withheld]);
  }
});

test("verification covers the original, both V1 spellings, the hosted redaction and the core spelling", async () => {
  const key = await keyFor();
  const row = 'Photograph password=aaaaaaaaaaa near "id_token":"bbbbbbbbbbb" followed by ｐａｓｓｗｏｒｄ＝ccccccccccc today';
  const text = `${row} xyzzy`;
  assert.equal(spellings(row).shared.size, 5);
  // Three of the five reference grams must be present in a single spelling.
  const cases = [
    [["aaaa", "bbbb", "cccc"], [true, true]],
    [["] ne", "bbbb", "cccc"], [true, true]],
    [["] ne", ']" f', "cccc"], [true, false]],
    [["] ne", ']" f', "] to"], [false, true]],
    [["] ne", "bbbb", "] to"], [false, true]],
  ];
  for (const [needles, expected] of cases) {
    const shingles = await signShingleGrams([...needles, "xyzz", "yzzy"], key, labels);
    const fact = await storedFact(key, "spelling", text, shingles);
    const grams = await verifyForgetGrams([fact], [key], new Map([[fact.factId, text]]));
    assert.ok(grams && needles.every(gram => grams.has(gram)));
    assert.deepEqual(await judge([fact], [key])(row), expected);
    assert.deepEqual(await judge([fact], [key], grams)(row), expected);
  }
});

test("filtered containment preserves the UTF-8 replacement used for legacy ledger text", async () => {
  const key = await keyFor();
  const text = "ice\uFFFDstorm";
  const fact = await storedFact(key, "replacement", text);
  const grams = await verifyForgetGrams([fact], [key], new Map([[fact.factId, text]]));
  assert.ok(grams);
  const legacyRow = "An ice\uD800storm arrived";
  assert.deepEqual(await judge([fact], [key])(legacyRow), [true, true]);
  assert.deepEqual(await judge([fact], [key], grams)(legacyRow), [true, true]);
});

test("a forget text with a lone surrogate verifies grams that match the row's replacement character", async () => {
  const key = await keyFor();
  const text = "ice\uD800storm";
  const fact = await storedFact(key, "lone-surrogate", text);
  const grams = await verifyForgetGrams([fact], [key], new Map([[fact.factId, text]]));
  assert.ok(grams);
  assert.ok(grams.has("e\uFFFDst"));
  assert.ok(![...grams].some(gram => /[\uD800-\uDFFF]/u.test(gram)));
  for (const row of ["An ice\uFFFDstorm arrived", "An ice\uD800storm arrived"]) {
    assert.deepEqual(await judge([fact], [key])(row), [true, true]);
    assert.deepEqual(await judge([fact], [key], grams)(row), [true, true]);
  }
});

test("a verified scan keeps hosted exact MACs and message-specific stored ledger evidence", async () => {
  const key = await keyFor();
  const exact = "Cedar writing desk";
  const legacy = await fingerprintLegacyCapture(exact, key, labels);
  const fact = await storedFact(key, "exact-alias", reference, undefined, [{ alg: "hmac", pipeline: "hosted-v1",
    redactionVersion: 1, keyId: key.id, value: legacy.text_hmac }]);
  const grams = await verifyForgetGrams([fact], [key], new Map([[fact.factId, reference]]));
  assert.ok(grams);
  for (const allowed of [undefined, grams]) {
    const check = judge([fact], [key], allowed, "hosted-v1");
    assert.deepEqual(await check(exact), [true, true]);
    assert.deepEqual(await check(disjoint, legacy), [true, false]);
    assert.deepEqual(await check(disjoint), [false, false]);
  }
});

test("missing text, failed coverage, and mixed keys disable the filter for the whole scan", async t => {
  const key = await keyFor();
  const otherKey = await keyFor();
  const first = await storedFact(key, "first", reference);
  const secondText = "topographic relief";
  const second = await storedFact(key, "second", secondText);
  const rotated = await storedFact(otherKey, second.factId, secondText);
  const known = new Map([[first.factId, reference], [second.factId, secondText]]);
  const cases = [
    { facts: [first], keys: [key], texts: new Map(), target: atThreshold },
    { facts: [first], keys: [key], texts: new Map([[first.factId, "missing the reference"]]), target: atThreshold },
    { facts: [first, second], keys: [key], texts: new Map([[first.factId, reference]]), target: secondText },
    { facts: [first, second], keys: [key], texts: new Map([[first.factId, reference], [second.factId, reference]]), target: secondText },
    { facts: [first, rotated], keys: [key, otherKey], texts: known, target: secondText },
    { facts: [first], keys: [], texts: known, target: atThreshold },
  ];
  const counts = countSigns(t);
  for (const { facts, keys, texts, target } of cases) {
    const grams = await verifyForgetGrams(facts, keys, texts);
    assert.equal(grams, undefined);
    const start = counts.disjointGrams;
    const baseline = judge(facts, keys);
    const expected = [await baseline(disjoint), await baseline(target)];
    const baselineSigns = counts.disjointGrams - start;
    assert.ok(keys.length ? baselineSigns > 0 : baselineSigns === 0);
    const fallback = judge(facts, keys, grams);
    assert.deepEqual([await fallback(disjoint), await fallback(target)], expected);
    assert.equal(counts.disjointGrams - start, 2 * baselineSigns);
  }
});

test("key guards stop verification before signing a fact under another key or a shared signer ID", async t => {
  const key = await keyFor();
  const otherKey = await keyFor();
  const first = await storedFact(key, "first", reference);
  const secondText = "topographic relief";
  const rotated = await storedFact(otherKey, "rotated", secondText);
  const texts = new Map([[first.factId, reference], [rotated.factId, secondText]]);
  const counts = countSigns(t);

  let start = counts.calls;
  assert.ok(await verifyForgetGrams([first], [key], texts));
  const firstOnly = counts.calls - start;
  assert.ok(firstOnly > 0);
  start = counts.calls;
  assert.equal(await verifyForgetGrams([first, rotated], [key, otherKey], texts), undefined);
  assert.equal(counts.calls - start, firstOnly);

  const impostor = { ...key, signingKey: otherKey.signingKey };
  start = counts.calls;
  assert.equal(await verifyForgetGrams([first], [key, impostor], texts), undefined);
  assert.equal(counts.calls - start, 0);
});

test("verified signatures stay with their signer and cover every boundary probe", async t => {
  const key = await keyFor();
  const other = { ...await keyFor(), id: key.id };
  const text = "First line. Rain fell。";
  const stored = await storedFact(key, "current", text, undefined, [await coreDigest(text, key)]);
  const grams = await verifyForgetGrams([stored], [key], new Map([[stored.factId, text]]));
  const proof = verifiedForgetSignatures(grams);
  const expected = await passageShingles(text, other, labels);
  const counts = countSigns(t);
  const row = createRawScanFingerprints(grams)(text);
  assert.deepEqual(await row.shingles(normalizeForHash(text), key, labels), stored.fact.text.shingles);
  assert.equal(counts.calls, 0);
  assert.deepEqual(await row.shingles(normalizeForHash(text), other, labels), expected);
  assert.equal(counts.calls, expected.length);
  for (const evidence of [proof, { ...proof, signer: other.signingKey }, { ...proof, macs: new Map() }]) {
    const match = keyedForgetPassages(scope, [stored.fact], labels.legacyExactPrefix);
    counts.calls = 0;
    assert.equal(await match("Before. First line. Rain fell。After.", [key], false, evidence), true);
    const before = counts.calls;
    assert.equal(await match("An unrelated sentence.", [key], false, evidence), false);
    assert.equal(counts.calls === before, evidence === proof);
  }
});

test("the verified scan signs shared grams once across all rows and spellings", async t => {
  const rowCount = 8;
  const bytesPerRow = 1024;
  const texts = ["mossy arch displays the bronze map", "mossy arch beside a stone staircase"];
  const key = await keyFor();
  const facts = await Promise.all(texts.map((text, i) => storedFact(key, `fact-${i}`, text)));
  const rows = Array.from({ length: rowCount }, (_, i) => {
    const start = 'mossy arch password=aaaaaaaaaaa near "id_token":"ｐａｓｓｗｏｒｄ＝bbbbbbbbbbb inside" and ';
    const length = bytesPerRow - Buffer.byteLength(start);
    let filler = "";
    for (let block = 0; filler.length < length; block++) {
      filler += createHash("sha256").update(`${i}:${block}`).digest("hex");
    }
    return start + filler.slice(0, length);
  });
  assert.ok(rows.every(row => Buffer.byteLength(row) === bytesPerRow));
  const expectedGrams = new Set(texts.flatMap(text => [...plainGrams(text)]));
  const counts = countSigns(t);
  const baseline = judge(facts, [key]);
  for (const row of rows) assert.deepEqual(await baseline(row), [false, false]);
  const baselineCalls = counts.calls;
  counts.calls = 0;
  const grams = await verifyForgetGrams(facts, [key], new Map(facts.map(({ factId }, i) => [factId, texts[i]])));
  assert.deepEqual(grams, expectedGrams);
  assert.equal(counts.calls, grams.size);
  const filtered = judge(facts, [key], grams);
  for (const row of rows) assert.deepEqual(await filtered(row), [false, false]);

  let oldGrams = 0;
  let matchingGrams = 0;
  for (const row of rows) {
    const { raw, denial, shared } = spellings(row);
    assert.deepEqual([raw.size, denial.size, shared.size], [3, 4, 4]);
    for (const spelling of [...raw, ...denial]) oldGrams += plainGrams(spelling).size;
    for (const spelling of shared) matchingGrams += [...plainGrams(spelling)].filter(gram => grams.has(gram)).length;
  }
  const spellingCount = 4;
  const estimate = rowCount * (bytesPerRow - 3) * spellingCount * 2;
  assert.equal(baselineCalls, oldGrams + rowCount * 7);
  assert.ok(baselineCalls >= 0.8 * estimate && baselineCalls <= estimate);
  assert.ok(matchingGrams > 0);
  const limit = rowCount * spellingCount + grams.size;
  assert.equal(counts.calls, limit);
  t.diagnostic(`HMAC signs across ${rowCount} rows of ${bytesPerRow} bytes: ${baselineCalls} unfiltered, ` +
    `${counts.calls} filtered, ${grams.size} verification, ${matchingGrams} matching grams, ${limit} bound`);
});
