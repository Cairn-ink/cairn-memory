import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  coreDigest, coreFingerprintLabels, legacyExactMac, passageShingles, prepareRowMatchFact, userFingerprintKey,
} from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import { forgottenSourceFilter, prepareRawTextMatcher } from "../src/raw-purge.mjs";
import { lettersOf, createUnrelatedCheck, verifyForgetGrams } from "../src/raw-text-fingerprints.mjs";

const scope = { owner: "owner", namespace: null };
const keyFor = () => userFingerprintKey(randomBytes(32).toString("hex"), scope.owner, coreFingerprintLabels);

/** The fact that a forget of this text makes. */
async function forget(key, text, factId = "fact") {
  const { fact } = await predecessorFact(scope, { id: factId, createdAtMs: 1, text, embedding: null }, key, { sha256Hex }, "forget");
  return { factId, fact };
}

/** What the scan says about messages with the check, and without it. A digest of the hosted kind has the sentences of a
 * message compared in two more spellings, if its width changes. */
async function scans(texts, { key, keys, facts, hosted } = {}) {
  key ??= await keyFor();
  keys ??= [key];
  facts ??= await Promise.all(texts.map((text, i) => forget(key, text, `fact-${i}`)));
  if (hosted) {
    facts[0].fact.text.digests.push({ alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id,
      value: await legacyExactMac(texts[0], key, HOSTED_FINGERPRINT_LABELS) });
  }
  const known = new Map(facts.map(({ factId }, i) => [factId, texts[i]]));
  const grams = await verifyForgetGrams(facts, keys, known);
  const unrelated = grams && await createUnrelatedCheck(facts, keys, known, grams);
  const judge = check => {
    const matches = prepareRawTextMatcher(scope, keys.map(key => ({ key, pipeline: "core" })), facts.map(prepareRowMatchFact), undefined, grams, check);
    const denies = forgottenSourceFilter(scope, facts, { fingerprintKeys: () => keys, throwOnKeyFailure: true,
      verifyGrams: grams && (async () => grams) }, check);
    return async content => {
      const source = { client: "client", sessionId: "session", messageId: "message", occurredAtMs: null, content };
      return { matches: await matches(content), denies: await denies(source), proven: await denies(source, true) };
    };
  };
  const [plain, checked] = [judge(), judge(unrelated)];
  return {
    unrelated,
    /** The verdict, which is the same with the check. */
    async verdict(content) {
      const verdict = await plain(content);
      assert.deepEqual(await checked(content), verdict, JSON.stringify(content).slice(0, 200));
      return verdict;
    },
  };
}
/** The numbers of repetitions from which on the comparison of a message does not come to an end. */
async function unfinished(verdict, counts, message) {
  const denied = [];
  for (const count of counts) if ((await verdict(message(count))).denies) denied.push(count);
  return denied;
}
const repeat = (count, sentence, between = " ") => Array.from({ length: count }, (_, i) => sentence(String.fromCharCode(0x4e00 + i))).join(between);
const visible = { matches: false, denies: false, proven: false };
const said = { matches: true, denies: true, proven: true };
const text = "The spare key hangs behind the blue lamp in the garage.";
const other = "Tuesday we plan the harbour office move, and nobody has to bring a laptop.";

test("a message about something else needs no fingerprints", async t => {
  const { unrelated, verdict } = await scans([text]);
  assert.equal(unrelated(other), true);
  assert.deepEqual(await verdict(other), visible);
  const key = await keyFor(), facts = [await forget(key, text)], known = new Map([["fact", text]]);
  const grams = await verifyForgetGrams(facts, [key], known), check = await createUnrelatedCheck(facts, [key], known, grams);
  const matches = prepareRawTextMatcher(scope, [{ key, pipeline: "core" }], facts.map(prepareRowMatchFact), undefined, grams, check);
  const signs = t.mock.method(crypto.subtle, "sign"), digests = t.mock.method(crypto.subtle, "digest");
  assert.equal(await matches(other), false);
  assert.equal(signs.mock.callCount() + digests.mock.callCount(), 0);
  assert.equal(await matches(text), true);
  assert.ok(signs.mock.callCount() + digests.mock.callCount() > 0);
});

test("every way to write the forgotten text is found as before", async () => {
  const { unrelated, verdict } = await scans([text]);
  const fullwidth = text.replace(/[!-~]/gu, letter => String.fromCharCode(letter.charCodeAt(0) + 0xfee0));
  for (const content of [text, text.toUpperCase(), fullwidth, text.replaceAll(" ", "\n"), `${other} ${text}`, `${other}\n${text}\n${other}`]) {
    assert.equal(unrelated(content), false, content);
    assert.equal((await verdict(content)).denies, true, content);
  }
  assert.deepEqual(await verdict(text), said);
  // The letters in the same order are enough for a comparison, also when no gram is the same.
  assert.equal(unrelated([...text].join(" ")), false);
});

test("the containment rule keeps its limit", async () => {
  const { unrelated, verdict } = await scans(["abcdefghijklmnopqrstuvwxyz"]);
  // 23 grams, of which 14 are more than six tenths and 13 are fewer.
  assert.equal((await verdict("abcdefghijklmnopq 1")).matches, true);
  assert.equal((await verdict("abcdefghijklmnop 1")).matches, false);
  assert.equal(unrelated("abcdefghijklmnopq 1"), false);
  assert.equal(unrelated("abcdefghijklmnop 1"), true);
  for (let count = 2; count <= 40; count++) {
    const letters = Array.from({ length: count + 3 }, (_, i) => String.fromCharCode(0x5000 + i)).join("");
    const { verdict } = await scans([letters]);
    const enough = Math.ceil(count * 6 / 10);
    assert.equal((await verdict(`${letters.slice(0, enough + 3)} 1`)).matches, true, `${enough} of ${count}`);
    assert.equal((await verdict(`${letters.slice(0, enough + 2)} 1`)).matches, false, `${enough - 1} of ${count}`);
  }
  // Of several texts, the shortest one is reached first.
  const several = await scans(["blue lamp key", text]);
  assert.equal((await several.verdict("blue lamp k")).matches, true);
});

test("a sentence that is written differently inside a message is found by its letters", async () => {
  // The last letter of the word has another form when the message is read as a whole.
  const { verdict } = await scans([text, "ΟΔΟΣ."]);
  assert.equal((await verdict("ΟΔΟΣ.Και αυτό")).proven, true);
});

test("a message with something masked is compared", async () => {
  for (const [forgotten, content] of [
    ["redacted", "The login is password=hunter2abcdef for now"],
    // The mask changes the form of the letter beside it, or separates an accent from its letter.
    ["Σ abcdef", "sk-000000000000000000zΣ abcd xyz"],
    ["μα ΟΔΟΣ", "α ΟΔΟΣsk-000000000000000000z"],
    ["q\u0301 abcdef", "sk-000000000000000000e\u0301 abcde xyz"],
  ]) {
    const { unrelated, verdict } = await scans([forgotten]);
    assert.equal(unrelated(content), false, content);
    assert.deepEqual(await verdict(content), said, content);
  }
  // A secret that only shows in one width of the text.
  const { unrelated } = await scans([text]);
  assert.equal(unrelated("The login is ｐａｓｓｗｏｒｄ＝hunter2abcdef for now"), false);
  assert.equal(unrelated("The login is password=hunt＂er2 for now"), false);
});

test("a message that has more than one normalized form is compared", async () => {
  // Lowercase is not the last form of this letter.
  const { verdict } = await scans(["ǰabcdefgh"]);
  assert.equal((await verdict("J\u030cabcdef xyz")).matches, true);
  // A mark that counts as a space decides about the form of the letter beside it, before it becomes one.
  for (const [forgotten, content] of [["Σ abcdef", "x\ufeffΣ abcd xyz"], ["μα ΟΔΟΣ", "α ΟΔΟΣ\ufeffx"]]) {
    const { unrelated, verdict } = await scans([forgotten]);
    assert.equal(unrelated(content), false);
    assert.equal((await verdict(content)).denies, true);
  }
});

test("messages that a scan cannot finish stay denied", async () => {
  const { unrelated, verdict } = await scans([text]);
  const long = "x ".repeat(10_001);
  assert.equal(unrelated(long), false);
  assert.deepEqual(await verdict(long), { ...visible, denies: true });
  for (const content of ["one\0two", "one\ud800two"]) assert.equal(unrelated(content), false);

  // Sentences that begin and end like the forgotten one: from 64 on there are more runs of them than are compared.
  const alike = count => repeat(count, sign => `The ${sign} rage.`);
  assert.deepEqual(await unfinished(verdict, [5, 36, 63, 64], alike), [64]);
  assert.equal(unrelated(alike(5)), true);
  // Many sentences that begin with something else are no reason to compare.
  const lines = repeat(300, sign => `Nummer ${sign} ist da.`, "\n");
  assert.equal(unrelated(lines), true);
  assert.deepEqual(await verdict(lines), visible);
  // With this label in it, every run is tried. A mask only makes the runs beside it possible.
  for (const [word, denied] of [["Core-Exact: x", [64]], ["password=hunter2abcdef", []], ["[redacted]", []]]) {
    assert.deepEqual(await unfinished(verdict, [62, 64], count => `${repeat(count - 1, sign => `Nummer ${sign} ist da.`, "\n")}\n${word}`), denied, word);
  }
  assert.deepEqual(await verdict("a\n\n".repeat(1_999)), visible);
  assert.equal((await verdict(repeat(2_001, sign => `${sign}x`, "\n"))).denies, true);
});

test("the limit counts every sentence in every spelling", async () => {
  const { verdict } = await scans([text], { hosted: true });
  assert.deepEqual(await unfinished(verdict, [5, 36, 37], count => repeat(count, sign => `The ${sign} ｒage.`)), [37]);
  // Each entry in the list of keys counts, also the same key again.
  const key = await keyFor(), twice = await scans([text], { key, keys: [key, key], hosted: true });
  assert.deepEqual(await unfinished(twice.verdict, [25, 26], count => repeat(count, sign => `The ${sign} ｒage.`)), [26]);
  // A closing quote is a sentence of its own.
  const quoted = await scans(["The lamp rage.” The desk rage.”"], { hosted: true });
  assert.deepEqual(await unfinished(quoted.verdict, [18, 19, 21], count => repeat(count, sign => `The ${sign} ｒage.”`)), [19, 21]);
  const once = await scans(["The lamp rage.” The desk rage.”"]);
  assert.deepEqual(await unfinished(once.verdict, [32, 33], count => repeat(count, sign => `The ${sign} rage.”`)), [33]);
  // A fullwidth period ends a sentence before a letter too.
  assert.deepEqual(await unfinished(verdict, [63, 64], count => repeat(count, sign => `The ${sign} rage．`, "")), [64]);
  // The start of a short sentence goes on in the next one.
  const list = await scans(["1. 2. abcd and whatever stands in the garage beside it efgh."], { hosted: true });
  assert.deepEqual(await unfinished(list.verdict, [12, 13], count => repeat(count, sign => `1. 2. abcd ${sign} ｅfgh.`)), [13]);
});

test("a fact that its text does not explain is compared with everything", async () => {
  const key = await keyFor();
  const known = texts => new Map(Object.entries(texts));
  const check = async (facts, texts) => {
    const grams = await verifyForgetGrams(facts, [key], known(texts));
    return grams && createUnrelatedCheck(facts, [key], known(texts), grams);
  };
  assert.equal(typeof await check([await forget(key, text)], { fact: text }), "function");
  // A digest of another text, which an earlier version stored.
  const older = await forget(key, text);
  older.fact.text.digests.push(await coreDigest(other, key));
  assert.equal(await check([older], { fact: text }), undefined);
  assert.equal((await (await scans([text], { key, facts: [older] })).verdict(other)).matches, true);
  // No text, a masked one, one in brackets, one without letters, and one that is too short for a gram.
  assert.equal(await check([await forget(key, text)], {}), undefined);
  for (const odd of ["The code is password=hunter2abcdef", "The [spare] key", "The ［spare］ key", "?!?!?!", "key"]) {
    assert.equal(await check([await forget(key, odd)], { fact: odd }), undefined, odd);
  }
  // A digest of the same text with another key: every run of sentences is tried for it.
  const second = await keyFor(), both = await forget(key, text);
  both.fact.text.digests.push(await coreDigest(text, second));
  const several = await scans([text], { keys: [key, second], facts: [both] });
  assert.equal(several.unrelated, undefined);
  assert.deepEqual(await unfinished(several.verdict, [63, 64], count => repeat(count, sign => `Nummer ${sign} ist da.`, "\n")), [64]);
  // The keyed digest of this text is also what stands for the rest of it alone.
  const prefixed = await scans(["core-exact:foo bar baz"], { key });
  assert.equal(prefixed.unrelated, undefined);
  assert.equal((await prefixed.verdict("foo bar baz")).matches, true);
  // A key that is not there, or that cannot sign.
  const grams = await verifyForgetGrams([await forget(key, text)], [key], known({ fact: text }));
  for (const keys of [[], [second], [{ ...key, signingKey: {} }]]) {
    assert.equal(await createUnrelatedCheck([await forget(key, text)], keys, known({ fact: text }), grams), undefined);
  }
  const masked = await forget(key, text);
  masked.fact.text.maskedSpans = 1;
  assert.equal(await check([masked], { fact: text }), undefined);
  const twice = await forget(key, text);
  twice.fact.text.shingles.push(twice.fact.text.shingles[0]);
  assert.equal(await check([twice], { fact: text }), undefined);
});

test("facts that leave every message uncertain deny every message", async () => {
  const key = await keyFor(), stranger = await keyFor();
  const fact = await forget(key, text);
  // Only a digest of a key that is not there, so that no comparison can settle it.
  fact.fact.text.digests = [await coreDigest(text, stranger)];
  fact.fact.text.shingles = await passageShingles(text, key, coreFingerprintLabels);
  const source = { client: "client", sessionId: "session", messageId: "message", occurredAtMs: null, content: other };
  for (const unrelated of [undefined, () => true]) {
    const denies = forgottenSourceFilter(scope, [fact], { fingerprintKeys: () => [key], throwOnKeyFailure: true }, unrelated);
    assert.equal(await denies(source), true);
  }
  // A saved document that comes first has no grams to compare, and says nothing about the messages after it.
  const locked = await forget(stranger, text);
  locked.fact.text.digests = [await coreDigest(text)];
  const documents = forgottenSourceFilter(scope, [locked], { fingerprintKeys: () => [key], wholeDocuments: true }, () => true);
  assert.equal(await documents({ ...source, client: "mcp", sessionId: "mcp-save:5f0c7c52-7a05-4d0b-9f43-0d6c1c1b8a11" }), false);
  assert.equal(await documents(source), true);
});

test("evidence that was stored with a message is compared in any case", async () => {
  const key = await keyFor(), fact = await forget(key, text), known = new Map([[fact.factId, text]]);
  const evidence = { key_id: key.id, text_hmac: await legacyExactMac(text, key, HOSTED_FINGERPRINT_LABELS), shingles: null };
  fact.fact.text.digests.push({ alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id, value: evidence.text_hmac });
  const grams = await verifyForgetGrams([fact], [key], known), unrelated = await createUnrelatedCheck([fact], [key], known, grams);
  assert.equal(unrelated(other), true);
  const matches = prepareRawTextMatcher(scope, [{ key, pipeline: "core" }], [prepareRowMatchFact(fact)], undefined, grams, unrelated);
  assert.equal(await matches(other), false);
  assert.equal(await matches(other, evidence), true);
  assert.equal(await matches(other, { ...evidence, text_hmac: "0".repeat(64) }), false);
});

test("several forgotten texts are looked for together", async () => {
  const second = "鑰匙放在北邊閣樓第三個箱子裡，下面有一支手電筒。";
  const { unrelated, verdict } = await scans([text, second]);
  assert.equal(unrelated(other), true);
  for (const content of [text, second, `${other} ${second}`]) {
    assert.equal(unrelated(content), false);
    assert.equal((await verdict(content)).denies, true);
  }
});

test("letters are compared without case, accents, width and signs", () => {
  assert.equal(lettersOf("Crème brûlée, 10² ＯＫ!"), "cremebrulee102ok");
  assert.equal(lettersOf("ΟΔΟΣ οδος"), "οδοσοδοσ");
  // Lowercasing and normalizing again does not change them, for any character.
  for (let point = 0; point < 0x110000; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const character = String.fromCodePoint(point);
    const letters = lettersOf(character);
    const normalized = character.normalize("NFKC").toLowerCase();
    if (lettersOf(normalized) !== letters || lettersOf(normalized.normalize("NFKC").toLowerCase()) !== letters) {
      assert.fail(`U+${point.toString(16)}: ${letters} ${lettersOf(normalized)}`);
    }
  }
});

test("random messages get the same verdict with the check", async () => {
  let seed = 11;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  const pick = list => list[random(list.length)];
  const words = Array.from({ length: 600 }, (_, i) => i % 3 ? Array.from({ length: 1 + random(3) }, () => pick(["ba", "kor", "ti", "Mu", "sé", "lo", "ñan", "vi"])).join("")
    : String.fromCharCode(0x4e00 + random(9000), 0x4e00 + random(9000)));
  const marks = [".", "。", "!", "？", "\n", ". ", "．", "…", ".” "];
  const sentence = () => Array.from({ length: 2 + random(8) }, () => pick(words)).join(" ") + pick(marks);
  const many = n => Array.from({ length: n }, sentence).join(pick(["", " "]));
  const change = source => {
    const points = Array.from(source), at = random(points.length);
    return pick([source, source.toUpperCase(), source.normalize("NFD"), points.slice(at >> 1).join(""), points.slice(0, points.length - (at >> 1)).join(""),
      `${points.slice(at).join("")} ${points.slice(0, at).join("")}`, source.replaceAll(" ", "\n")]);
  };
  let skipped = 0, denied = 0;
  for (let i = 0; i < 25; i++) {
    const forgotten = pick([sentence(), many(2), `${sentence()} ${sentence()}`]);
    const { unrelated, verdict } = await scans([forgotten]);
    for (let k = 0; k < 8; k++) {
      const content = pick([many(1 + random(4)), many(random(60) + 1), `${many(random(3))} ${change(forgotten)}`, `${change(forgotten)} ${many(random(30))}`,
        `${many(random(4))} password=hunter2abcdef ${many(random(4))}`]);
      const { denies } = await verdict(content);
      if (denies) denied++;
      if (unrelated?.(content)) skipped++;
    }
  }
  assert.ok(skipped > 25 && denied > 25, `${skipped} skipped, ${denied} denied`);
});
