import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTAINMENT_THRESHOLD } from "../src/decisions.mjs";
import { factHidesRow } from "../src/privacy/fact-match.mjs";
import { coreDigest, coreFingerprintLabels, fingerprintMemoryPassages, sha256Hex, userFingerprintKey } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, readTimeMaskedPassageWithholding, readTimePassageWithholding } from "../src/privacy/legacy-passages.mjs";
import { interiorMaskGrams, maskComparisonEvidence, maskedAnchorFloor, rawAnchorGrams, withProjectedDigests } from "../src/privacy/mask-evidence.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts, normalizeForHash, prepareCoreText, prepareMemoryText } from "../src/privacy/text.mjs";
import { createTextWithholding, prepareMaskedPassageWithholding, readTimeMaskedTextWithholding, readTimeTextWithholding } from "../src/privacy/withholds.mjs";
import { predecessorFact } from "../src/service/writes.mjs";
import { factBody, factIncarnationBody, validateSuppressionFact } from "../src/suppression-fact.mjs";

const scope = { owner: "owner", namespace: null };
const key = await userFingerprintKey("test signing key", scope.owner, coreFingerprintLabels);
const keys = fingerprintKey => async () => ({ fingerprintKey });

async function makeFact(text, fingerprintKey = key, storedHashOf = text, origin = "forget") {
  const row = { id: "memory", revision: 1, createdAtMs: 1, text, textHash: "sha256:" + (await coreDigest(storedHashOf)).value };
  const { fact } = await predecessorFact(scope, row, fingerprintKey, { sha256Hex }, origin);
  assert.equal(fact.kind, "text");
  return fact;
}

function withoutFloor(fact) {
  const { bracketGrams, exactAnchors, ...text } = fact.text;
  return { ...fact, text };
}

function withoutMarker(fact) {
  const { maskedSpans, ...text } = withoutFloor(fact).text;
  return { ...fact, text };
}

async function readers(fact, fingerprintKey) {
  const options = { fingerprintKey };
  const readPassage = readTimePassageWithholding(scope, [fact], options);
  const readText = await readTimeTextWithholding(scope, [fact], keys(fingerprintKey), false);
  const originalText = await createTextWithholding(scope, [fact], keys(fingerprintKey), false);
  const originalSha = forgetPassageMatcher(scope, [fact]);
  const maskedText = await readTimeMaskedTextWithholding(scope, [fact], keys(fingerprintKey));
  const fullSha = readTimeMaskedPassageWithholding(scope, [fact], options);
  return async raw => {
    const { withheld, plan } = await maskedText.withAnchorPlan([raw]);
    const planned = readTimeMaskedPassageWithholding(scope, [fact], { ...options, plan });
    assert.equal(planned([raw]), fullSha([raw]), raw);
    const actual = [readPassage?.(raw) ?? false, await readText([raw])];
    assert.deepEqual(actual, [originalSha?.(raw) === true || fullSha(raw), await originalText([raw]) || withheld], raw);
    return actual;
  };
}

const bracketFixture = [
  "aaa [re ted] xxx bbb [re ted] yyy ccc [re ted] zzz ddd [re ted] www [REDACTED] quivering foam",
  "-----BEGIN PRIVATE KEY-----\naaa a@example.org xxx bbb b@example.org yyy ccc c@example.org zzz ddd d@example.org www\n-----END PRIVATE KEY-----",
];
const coreAlias = [
  "Meeting tel [REDACTED] password=azbzcydxeufvgtishjkrlnmopqwv1234567890",
  "Start.\nMeeting tel 0223456789 password=fixture9385164\nEnd.",
];
const storedAlias = [
  "[REDACTED] azure brick warehouse catalog zebra quilting economics.",
  "Start.\nMeeting tel 0223456789.\nEnd.",
  "Meeting tel [REDACTED].",
];

test("B counts distinct bracket grams outside the seven marker interiors", () => {
  assert.deepEqual([...interiorMaskGrams], ["[red", "reda", "edac", "dact", "acte", "cted", "ted]"]);
  for (const [text, maskedSpans, bracketGrams] of [
    ["[REDACTED][REDACTED]", 2, 3], ["[REDACTED] abc [REDACTED]", 2, 6],
    ["[re ted] [REDACTED]", 1, 5], ["[REDACTED]", 1, 0],
  ]) {
    assert.deepEqual(maskComparisonEvidence(text, [], true), { maskedSpans, bracketGrams, exactAnchors: 0 }, text);
  }
});

test("E covers canonical, historical and most-redacted digest preimages", async () => {
  const contact = await makeFact("My dentist Dr Lin is at [REDACTED] on weekdays.");
  const { bracketGrams, exactAnchors, shingles } = contact.text;
  const threshold = Math.ceil((CONTAINMENT_THRESHOLD - 1e-12) * (shingles.length - 7));
  assert.ok(exactAnchors >= threshold - bracketGrams);
  assert.equal(maskedAnchorFloor(shingles.length - 7, bracketGrams, exactAnchors), threshold - bracketGrams);
  assert.equal(maskedAnchorFloor(60, 6, 21), 21);
  assert.equal(maskedAnchorFloor(1, 2, 4), -1);
  const decomposed = "J\u030Cxyz [REDACTED]";
  const hashed = normalizeForHash(decomposed);
  assert.notEqual(hashed, normalizeForHash(hashed));
  assert.equal(maskComparisonEvidence(decomposed, [hashed], false).exactAnchors, 3);
  const historical = await makeFact(storedAlias[0], key, storedAlias[2]);
  assert.equal(historical.text.exactAnchors, 0);
  const secret = await makeFact(coreAlias[0]);
  const mostRedacted = normalizeForHash(prepareCoreText(coreAlias[0]));
  assert.equal(secret.text.exactAnchors, maskComparisonEvidence(coreAlias[0], [mostRedacted], false).exactAnchors);
  assert.ok(secret.text.exactAnchors < maskedAnchorFloor(secret.text.shingles.length - 7, secret.text.bracketGrams, Infinity));
  const corrected = await makeFact("Call [REDACTED] for kiln delivery.", key, undefined, "edit");
  assert.equal(corrected.text.maskedSpans, 1);
});

test("mask evidence validates, serializes and stays out of incarnation", async () => {
  const fact = await makeFact("My dentist Dr Lin is at [REDACTED] on weekdays.");
  assert.deepEqual(JSON.parse(factBody(fact)).text, {
    ...fact.text, digests: JSON.parse(factBody(withoutMarker(fact))).text.digests,
  });
  assert.equal(factIncarnationBody(fact), factIncarnationBody(withoutMarker(fact)));
  for (const name of ["maskedSpans", "bracketGrams", "exactAnchors"]) {
    for (const value of [null, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => validateSuppressionFact({ ...fact, text: { ...fact.text, [name]: value } }), { code: "invalid_input" });
    }
  }
  assert.throws(() => validateSuppressionFact({ ...fact, text: { ...fact.text, maskedSpans: 0 } }), { code: "invalid_input" });
});

test("the row matcher copies and validates every comparison field", async () => {
  const fact = await makeFact("Call [REDACTED] for kiln delivery.", null);
  const row = { type: "memory", scope, memoryId: "another", revision: 1,
    digests: [await coreDigest("Unrelated memory.")], createdAtMs: 2 };
  const stored = { fact, factId: "fact", incarnation: "fixture", epoch: 1n, createdAtMs: 1 };
  assert.equal(factHidesRow(stored, row), false);
  for (const field of ["maskedSpans", "bracketGrams", "exactAnchors"]) {
    const invalid = { ...stored, fact: { ...fact, text: { ...fact.text, [field]: -1 } } };
    assert.equal(factHidesRow(invalid, row), "ineligible");
  }
});

test("digest projections discard E even when the marker and bracket count survive", async () => {
  const fact = await makeFact("My dentist Dr Lin is at [REDACTED] on weekdays.");
  const replacement = [await coreDigest("Another exact alias with no shared anchors.")];
  const updated = withProjectedDigests(fact, replacement);
  assert.equal(updated.text.maskedSpans, fact.text.maskedSpans);
  assert.equal(updated.text.bracketGrams, fact.text.bracketGrams);
  assert.equal(updated.text.exactAnchors, undefined);
  assert.deepEqual(updated.text.digests, replacement);
  assert.ok(fact.text.exactAnchors > 0);
});

test("filtered readers agree on bracket and exact aliases, unrelated contacts and restatements", async () => {
  for (const fingerprintKey of [key, null]) {
    const cases = [
      [...coreAlias, undefined, fingerprintKey ? [false, true] : undefined],
      [...storedAlias, [true, true]],
      ["tel [REDACTED]", "Call me at 0223456789 tomorrow.", undefined, [false, false]],
      ["tel [REDACTED]", "Email the invoice to billing@example.org please.", undefined, [false, false]],
      ["tel [REDACTED]", "tel 0223456789", undefined, [true, true]],
      ["My dentist Dr Lin is at [REDACTED] on weekdays.", "Dr Lin is at 0277778888 on weekdays.",
        undefined, [false, fingerprintKey !== null]],
    ];
    if (fingerprintKey) cases.push([...bracketFixture, undefined, [false, true]]);
    for (const [saved, raw, stored, expected] of cases) {
      const fact = await makeFact(saved, fingerprintKey, stored);
      const filtered = await readers(fact, fingerprintKey);
      const full = await readers(withoutFloor(fact), fingerprintKey);
      const actual = await filtered(raw);
      if ([bracketFixture[0], coreAlias[0], storedAlias[0]].includes(saved)) {
        const original = await createTextWithholding(scope, [fact], keys(fingerprintKey), false);
        assert.equal(await original([raw]), false, raw);
      }
      assert.deepEqual(actual, await full(raw), raw);
      if (expected) assert.deepEqual(actual, expected, raw);
    }
  }
});

test("a masked whole spelling can match a canonical SHA by sentence", async () => {
  const saved = "The office contact is [REDACTED].";
  const raw = "Opening line.\nThe office contact is new@example.org.\nClosing line.";
  const fact = await makeFact(saved);
  const canonical = await coreDigest(saved);
  assert.ok(fact.text.digests.some(digest => digest.alg === "sha256" && digest.value === canonical.value));
  const onlyCanonical = { ...fact, text: { ...fact.text, digests: [canonical] } };
  const originals = forgetPassageMatcher(scope, [onlyCanonical]);
  assert.equal(originals(raw), false);
  const whole = new Set();
  maskedComparisonTexts(raw, whole);
  assert.ok([...whole].some(originals));
  for (const input of [onlyCanonical, withoutFloor(onlyCanonical)]) {
    assert.equal(readTimePassageWithholding(scope, [input])(raw), true);
    assert.deepEqual(await (await readers(input, key))(raw), [true, true]);
  }
});

test("a prefixed core MAC keeps its legacy exact match eligible", async () => {
  const raw = "tel 0912345678";
  const fact = await makeFact("core-exact:tel [REDACTED]");
  const original = await createTextWithholding(scope, [fact], keys(key), false);
  const full = await readTimeMaskedTextWithholding(scope, [withoutFloor(fact)], keys(key));
  const filtered = await readTimeMaskedTextWithholding(scope, [fact], keys(key));
  assert.equal(await original([raw]), false);
  assert.equal(await full([raw]), true);
  assert.equal(await filtered([raw]), true);
});

test("the SHA plan counts anchors across text and legacy input together", async () => {
  const raw = "abcd 0912345678";
  const legacy = "wxyz";
  const stored = "abcdwxyz sandstone [REDACTED]";
  const fact = await makeFact(stored);
  // Project a SHA hit onto the test fact to observe whether its comparison runs.
  const hit = { ...fact, text: { ...fact.text, exactAnchors: 2, digests: [await coreDigest(prepareMemoryText(raw))] } };
  const anchors = rawAnchorGrams(stored);
  assert.deepEqual([...rawAnchorGrams(raw)].filter(gram => anchors.has(gram)), ["abcd"]);
  assert.deepEqual([...rawAnchorGrams(legacy)].filter(gram => anchors.has(gram)), ["wxyz"]);
  assert.equal(maskedAnchorFloor(hit.text.shingles.length - 7, hit.text.bracketGrams, hit.text.exactAnchors), 2);
  const miss = await makeFact("Quivering kiln fixtures precede [REDACTED] throughout the warehouse.");
  const facts = [hit, miss];
  const read = await readTimeMaskedTextWithholding(scope, facts, keys(key));
  const { plan } = await read.withAnchorPlan([raw], [legacy]);
  assert.ok(plan, "the unrelated fact produced a skip");
  const full = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key });
  assert.equal(full([raw, legacy]), true);
  const planned = readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key, plan });
  assert.equal(planned([legacy, raw, raw]), true);
  assert.equal(planned(raw), true);
});

test("a plan skips only matching entries and all other SHA comparisons run", async t => {
  const miss = "Call 0223456789 today.";
  const hit = "The office contact is new@example.org.";
  const fact = { ...await makeFact("The office contact is [REDACTED]."), factId: "fact", incarnation: "version" };
  const otherKey = await userFingerprintKey("other signing key", scope.owner, coreFingerprintLabels);
  const read = await readTimeMaskedTextWithholding(scope, [fact], keys(key));
  const { plan } = await read.withAnchorPlan([miss]);
  assert.ok(plan);
  assert.ok(Object.isFrozen(plan));
  let scans = 0;
  const matchAll = String.prototype.matchAll;
  t.mock.method(String.prototype, "matchAll", function (pattern) {
    if (pattern.source?.includes("xox[abposr]")) scans++;
    return matchAll.call(this, pattern);
  });
  const passage = (facts, options, raw = miss) => {
    scans = 0;
    return readTimeMaskedPassageWithholding(scope, facts, options)([raw]);
  };
  assert.equal(passage([structuredClone(fact)], { fingerprintKey: key, plan }), false);
  assert.equal(scans, 0);
  assert.equal(passage([fact], { fingerprintKey: key, plan }, hit), true);
  assert.ok(scans > 0);
  const outside = "Call 0912345678 tomorrow.";
  const full = readTimeMaskedPassageWithholding(scope, [fact], { fingerprintKey: key });
  const planned = readTimeMaskedPassageWithholding(scope, [fact], { fingerprintKey: key, plan });
  scans = 0;
  assert.equal(full([miss, outside]), false);
  const fullScans = scans;
  assert.ok(fullScans > 0);
  scans = 0;
  assert.equal(planned([miss, outside]), false);
  assert.equal(scans, fullScans);

  const extraDigest = await coreDigest(prepareMemoryText(miss));
  const changed = { ...fact, text: { ...fact.text, digests: [...fact.text.digests, extraDigest] } };
  assert.equal(passage([changed], { fingerprintKey: key, plan }), true);
  assert.ok(scans > 0);
  for (const [facts, options] of [
    [[fact], { fingerprintKey: key }],
    [[fact], { fingerprintKey: otherKey, plan }],
    [[fact], { fingerprintKey: { ...otherKey, id: key.id }, plan }],
    [[{ ...fact, factId: "new" }], { fingerprintKey: key, plan }],
    [[{ ...fact, incarnation: "new" }], { fingerprintKey: key, plan }],
    [[withoutFloor(fact)], { fingerprintKey: key, plan }],
    [[fact, withoutMarker(fact)], { fingerprintKey: key, plan }],
    [[fact], { fingerprintKey: key, plan: Object.freeze({}) }],
  ]) {
    assert.equal(passage(facts, options), false);
    assert.ok(scans > 0);
  }
});

test("a keyed group preserves masked verdicts for facts carrying a different key", async () => {
  const otherKey = await userFingerprintKey("other signing key", scope.owner, coreFingerprintLabels);
  const raw = "The office contact is new@example.org.";
  const active = await makeFact("Quivering sandstone anchors precede [REDACTED] throughout the warehouse.");
  const other = await makeFact(prepareMemoryText(raw), otherKey);
  const facts = [active, other];
  const read = await readTimeMaskedTextWithholding(scope, facts, keys(key));
  const fullText = await readTimeMaskedTextWithholding(scope, facts.map(withoutFloor), keys(key));
  const { withheld, plan } = await read.withAnchorPlan([raw]);
  assert.ok(plan, "the unrelated active-key fact produced a skip");
  assert.equal(withheld, true);
  assert.equal(withheld, await fullText([raw]));
  assert.equal(readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key })([raw]), true);
  assert.equal(readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key, plan })([raw]), true);
});

test("reordering facts during key loading cannot attach a skip to another fact", async () => {
  const raw = "The office contact is new@example.org.";
  const miss = await makeFact("Quivering sandstone anchors precede [REDACTED] throughout the warehouse.");
  const hit = await makeFact(prepareMemoryText(raw));
  const facts = [miss, hit];
  const read = await readTimeMaskedTextWithholding(scope, facts, async () => {
    facts.reverse();
    return { fingerprintKey: key };
  });
  const { plan } = await read.withAnchorPlan([raw]);
  assert.equal(plan, undefined);
  assert.equal(readTimeMaskedPassageWithholding(scope, facts, { fingerprintKey: key, plan })(raw), true);
});

test("only the keyless masked readers withhold when a Raw message exceeds the work cap", async () => {
  const raw = "Call 0223456789. ".repeat(200).trimEnd();
  assert.equal(maskedComparisonTexts(raw, undefined, KEYLESS_MASK_WORK_UNITS), null);
  for (const fingerprintKey of [key, null]) {
    const fact = await makeFact("Unrelated office contact is [REDACTED].", fingerprintKey);
    const text = await readTimeMaskedTextWithholding(scope, [fact], keys(fingerprintKey));
    const sha = readTimeMaskedPassageWithholding(scope, [fact], { fingerprintKey });
    assert.equal(await text([raw]), fingerprintKey === null);
    assert.equal(sha([raw]), fingerprintKey === null);
    const originalText = await createTextWithholding(scope, [fact], keys(fingerprintKey), false);
    assert.equal(await originalText([raw]), false);
    assert.equal(forgetPassageMatcher(scope, [fact])(raw), false);
  }
  const unmarked = withoutMarker(await makeFact("Unrelated office contact is [REDACTED].", null));
  const text = await readTimeMaskedTextWithholding(scope, [unmarked], async () => assert.fail("unexpected key load"));
  assert.equal(await text([raw]), false);
  assert.equal(readTimeMaskedPassageWithholding(scope, [unmarked])([raw]), false);
});

test("an empty masked denominator cannot hide an unrelated spelling or turn ineligible", async () => {
  const fact = await makeFact("[REDACTED]");
  const compare = await prepareMaskedPassageWithholding([fact], key);
  const raw = "Call me at [REDACTED] tomorrow.";
  assert.equal(compare(await fingerprintMemoryPassages(raw, prepareCoreText(raw), key)), false);
  assert.equal(compare(await fingerprintMemoryPassages("[REDACTED]", "[REDACTED]", key)), true);
});

test("the Unicode guard and missing evidence take the required paths", async t => {
  const matchAll = String.prototype.matchAll;
  let scans = 0;
  t.mock.method(String.prototype, "matchAll", function (pattern) {
    if (pattern.source?.includes("xox[abposr]")) scans++;
    return matchAll.call(this, pattern);
  });
  const fact = await makeFact("Quivering sandstone anchors precede [REDACTED] throughout the warehouse.");
  const filtered = await readers(fact, key);
  const textOnly = await readTimeTextWithholding(scope, [fact], keys(key), false);
  const baseline = await readers(withoutFloor(fact), key);
  for (const [raw, eligible] of [
    ["Call a@example.org\u0301 today.", false],
    ["Call 0223456789 다\u11ab today.", false],
    ["Call 0223456789 with Greek Σ today.", false],
    ["Call 0223456789 ภาษาไทย today.", true],
    ["Call 0223456789 हिन्दी today.", true],
    ["Call 0223456789 tiếng Việt today.", true],
    ["Ｃａｌｌ ０２２３４５６７８９ today．", true],
    ["Call 0223456789\ud800\0 today.", true],
  ]) {
    assert.equal(rawAnchorGrams(raw) !== null, eligible, raw);
    scans = 0;
    assert.equal(await textOnly([raw]), false, raw);
    assert.equal(scans === 0, eligible, raw);
    assert.deepEqual(await filtered(raw), await baseline(raw), raw);
  }
  const raw = "Call me at 0223456789 tomorrow.";
  for (const name of ["bracketGrams", "exactAnchors"]) {
    const incomplete = { ...fact, text: { ...fact.text } };
    delete incomplete.text[name];
    const read = await readTimeTextWithholding(scope, [incomplete], keys(key), false);
    scans = 0;
    assert.equal(await read([raw]), false);
    assert.ok(scans > 0);
  }
  const noMarker = await readers(withoutMarker(fact), key);
  scans = 0;
  assert.deepEqual(await noMarker(raw), [false, false]);
  assert.equal(scans, 0);
});

test("cleaning and Unicode boundaries agree with an unfiltered comparison", async () => {
  for (const [saved, raw] of [
    ["The caller provided [REDACTED] q\u0301xyz beside the north gate.",
      "The caller provided a@example.org e\0\u0301xyz beside the north gate."],
    ["The caller provided [REDACTED] with a malformed unit \uFFFD beside the north gate.",
      "The caller provided a@example.org with a malformed unit \ud800\0 beside the north gate."],
    ["The caller provided [REDACTED][REDACTED] beside the north gate.",
      "The caller provided first@example.org/second@example.org beside the north gate．"],
    ["Here is the literal [REDACTED] marker.", "Here is the literal [REDACTED] marker."],
  ]) {
    for (const fingerprintKey of [key, null]) {
      const fact = await makeFact(saved, fingerprintKey);
      const actual = await readers(fact, fingerprintKey);
      const baseline = await readers(withoutFloor(fact), fingerprintKey);
      assert.deepEqual(await actual(raw), await baseline(raw), raw);
    }
  }
});

test("differential matches the golden corpus and any supplied public corpus", async () => {
  const golden = readFileSync(new URL("./memory-mask-v1-golden.test.mjs", import.meta.url), "utf8")
    .split("const v1 = [\n")[1].split("\n];")[0];
  const original = golden.split("\n").filter(line => line.trim().startsWith("["))
    .map(line => JSON.parse(line.trim().replace(/,$/u, ""))[0]);
  const publicCorpus = process.env.CAIRN_MASK_PUBLIC_CORPUS;
  if (publicCorpus) {
    for (const line of readFileSync(publicCorpus, "utf8").trimEnd().split("\n")) original.push(JSON.parse(line).text);
  }
  const sample = original.filter((_, index) => index % Math.max(1, Math.floor(original.length / 8)) === 0).slice(0, 8);
  const savedRows = new Map();
  for (const raw of new Set(original)) {
    const saved = prepareMemoryText(raw);
    if (saved.includes("[REDACTED]") && !savedRows.has(saved)) savedRows.set(saved, []);
    savedRows.get(saved)?.push(raw);
  }
  assert.ok(savedRows.size > 30);
  for (const [saved, sources] of savedRows) {
    for (const fingerprintKey of [key, null]) {
      const fact = await makeFact(saved, fingerprintKey);
      const filtered = await readers(fact, fingerprintKey);
      const full = await readers(withoutFloor(fact), fingerprintKey);
      const embedded = sources.map(raw => "Opening.\n" + raw + "\nClosing.");
      for (const raw of [...embedded, ...sample]) assert.deepEqual(await filtered(raw), await full(raw), raw);
    }
  }
});
