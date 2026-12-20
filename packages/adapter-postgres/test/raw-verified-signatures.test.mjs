import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { coreDigest, passageShingles, prepareRowMatchFact, userFingerprintKey } from "../../core/src/index.mjs";
import { keyedForgetPassages } from "../../core/src/privacy/legacy-passages.mjs";
import { redactHostedCurrent, redactV1 } from "../../core/src/privacy/redact.mjs";
import { normalizeForHash, prepareCoreText } from "../../core/src/privacy/text.mjs";
import { HOSTED_FINGERPRINT_LABELS as labels } from "../src/fingerprint-labels.mjs";
import { forgottenSourceFilter, prepareRawTextMatcher } from "../src/raw-purge.mjs";
import { createRawScanFingerprints, verifiedForgetSignatures, verifyForgetGrams } from "../src/raw-text-fingerprints.mjs";

// Signatures proven while verifying a forget text are reused within one scan and one signer.
// The fixtures below match raw-gram-prefilter.test.mjs.

const scope = { owner: "owner", namespace: null };
const client = "fixture";
const sessionId = "source";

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
