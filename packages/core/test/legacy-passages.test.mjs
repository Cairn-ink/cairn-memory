import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest, hostedV1Digest, sha256Hex } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, legacyPassageMatcher, MAX_LEGACY_PASSAGE_SENTENCES } from "../src/privacy/legacy-passages.mjs";
import { StreamingSha256 } from "../src/privacy/streaming-sha256.mjs";
import { captureTextWithholding } from "../src/service/capture.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const source = { kind: "mcp", client: null, sessionId: null };
const forgotten = "The cedar gate opens at sunrise.";
const sentences = count => Array.from({ length: count }, (_, index) => `Entry ${index} is empty.`);

async function fact(text, overrides) {
  return { ...scope, kind: "text", actionId: "test-passage", origin: "forget", mode: "full",
    text: { keyId: null, shingles: null, digests: [await hostedV1Digest(text)] }, ...overrides };
}

test("streaming SHA-256 agrees with Web Crypto across blocks and padding boundaries", async () => {
  const stream = new StreamingSha256();
  const copy = new StreamingSha256();
  const encoder = new TextEncoder();
  const hex = words => Array.from(words, word => word.toString(16).padStart(8, "0")).join("");
  const chunks = ["", "a".repeat(55), "b", "c".repeat(7), "d", "雪".repeat(30), "🎋"];
  let input = "";
  for (const chunk of chunks) {
    input += chunk;
    stream.update(encoder.encode(chunk));
    copy.copyFrom(stream);
    assert.equal(hex(copy.finish()), await sha256Hex(input));
  }
  stream.reset();
  stream.update(encoder.encode("abc"));
  assert.equal(hex(stream.finish()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

for (const [name, passage, text] of [
  ["CJK punctuation without whitespace", "雨很大！天很暗？", "門已關。雨很大！天很暗？船已到。"],
  ["line breaks without punctuation", "the old bridge", "first line\r\n  the old bridge\nlast line"],
  ["lowercase after a period", forgotten, `It is late. ${forgotten.toLowerCase()} The road is empty.`],
  ["a period within a version number", "Use release 1.2.", "Start. Use release 1.2. Stop."],
  ["CJK dialogue with a closing quote", "門是紅色的。", "他說：「好。」門是紅色的。"],
  ["a period before a closing quote", forgotten, `I said "no." ${forgotten}`],
  ["an exclamation mark before a closing quote", forgotten, `She yelled "stop!" ${forgotten}`],
  ["a terminator before multiple closing brackets", forgotten, `[The creek is dry.)] ${forgotten}`],
  ["a fullwidth period before CJK text", "我住在台北．", "我喜歡貓．我住在台北．"],
  ["an ASCII period before CJK text", "我住在台北。", "我喜歡貓.我住在台北。"],
  ["a fullwidth period before an ASCII letter", forgotten, `It is late．${forgotten}`],
  ["the last sentence inside CJK dialogue", "我住在台北。", "她說：「我喜歡貓。我住在台北。」"],
  ["the last sentence inside CJK dialogue before narration", "我住在台北。", "她說：「我喜歡貓。我住在台北。」然後走了。"],
  ["the last sentence inside fullwidth parentheses", "門是紅色的。", "（前言。門是紅色的。）下一句。"],
  ["the last sentence inside double corner brackets", "門是紅色的。", "『前言。門是紅色的。』"],
  ["a CJK exclamation before a closing quote", "快開門！", "他喊：「來了！快開門！」"],
  ["a question before a closing double quote", "Is the gate open?", 'He asked: "Ready? Is the gate open?" Then left.'],
  ["an exclamation before a closing double quote", "Open the gate!", 'He shouted: "Now! Open the gate!" Then left.'],
  ["an exclamation before a closing parenthesis", "Open the gate!", "(Hurry! Open the gate!) Then left."],
  ["an exclamation before a closing square bracket", "Open the gate!", "[Hurry! Open the gate!] Then left."],
  ["an exclamation before a closing single quote", "Open the gate!", "'Hurry! Open the gate!' Then left."],
  ["a passage between an ellipsis and a closing quote", "Open the gate!", 'Wait... Open the gate!" ok.'],
  ["an exclamation before an apostrophe followed by a letter", "Stop!", "Pre. Stop!'s meaning."],
  ["Greek sigma across a sentence boundary", "ΟΣ.Ω.", "Start. ΟΣ.Ω. End."],
  ["Greek final sigma in a quoted standalone sentence", "ΟΣ.", "Start. ΟΣ.Ω. End."],
  ["Greek final sigma before a space", "ΟΣ.", "Start. ΟΣ. Ω. End."],
  ["Greek sigma with a lowercase expansion and fullwidth period", "İ ΟΣ.Ω.", "Start.İ ΟΣ．Ω. End."],
  ["two sentences with mixed spacing", "Roses grow here. The wind is cold.", "Go north! Roses grow here.\nThe wind is cold. Stop."],
  ["six sentences", sentences(6).join(" "), `Go north. ${sentences(6).join(" ")} Stop.`],
  ["redaction that consumes terminal punctuation", "A password=invalidFixtureSecret123.", "Begin. A password=invalidFixtureSecret123. Continue."],
]) {
  test(`legacy passages match ${name}`, async () => {
    const facts = [await fact(passage)];
    assert.equal(legacyPassageMatcher(scope, facts)(text), true);
    assert.equal(forgetPassageMatcher(scope, facts, { forgetText: passage })(text), true);
  });
}

for (const [name, passage, text] of [
  ["a decimal", "14 liters remain.", "3.14 liters remain."],
  ["a version", "2 is stable.", "v1.2 is stable."],
]) {
  test(`legacy passages do not start inside ${name}`, async () => {
    const facts = [await fact(passage)];
    assert.equal(legacyPassageMatcher(scope, facts)(text), false);
    assert.equal(forgetPassageMatcher(scope, facts, { forgetText: passage })(text), false);
  });
}

test("a verified forget compares whole runs without hashing every combination", async t => {
  const target = "Green trees. 雨很大。";
  const facts = [await fact(target)];
  const finish = t.mock.method(StreamingSha256.prototype, "finish");
  const match = forgetPassageMatcher(scope, facts, { forgetText: target });
  const prepared = finish.mock.callCount();
  const lines = sentences(MAX_LEGACY_PASSAGE_SENTENCES);
  assert.equal(match(lines.join("\n")), false);
  lines.splice(-2, 2, "Green trees.", "雨很大。");
  assert.equal(match(lines.join("\n")), true);
  assert.equal(match("Blue and green trees. 雨很大。"), false);
  assert.equal(match("Green trees. 雨很大嗎。"), false);
  assert.equal(finish.mock.callCount(), prepared);

  const over = sentences(MAX_LEGACY_PASSAGE_SENTENCES + 1).join("\n");
  assert.equal(match(over), true);
  assert.equal(forgetPassageMatcher(scope, facts, { forgetText: target, failClosed: false })(over), false);
  const onLimit = () => { throw new Error("limit"); };
  assert.throws(() => forgetPassageMatcher(scope, facts, { forgetText: target, onLimit })(over), /limit/);
});

test("forget uses the original matcher for unknown spellings and preserves UTF-8 replacement", async () => {
  const facts = [await fact(forgotten), await fact("Old wording.")];
  const match = forgetPassageMatcher(scope, facts, { forgetText: forgotten });
  assert.equal(match("Before. Old wording. After."), true);
  assert.equal(match("Before. An unrelated sentence. After."), false);
  assert.equal(forgetPassageMatcher(scope, facts, { forgetText: "Wrong." })("Before. Wrong. After."), false);
  for (const target of ["Hello \uD800.", "🪴花園。", " ", "\0"]) {
    const stored = await fact(target);
    stored.text.digests = [await coreDigest(target)];
    const original = forgetPassageMatcher(scope, [stored]);
    const verified = forgetPassageMatcher(scope, [stored], { forgetText: target });
    for (const raw of ["甲。乙。", "Before. Hello \uFFFD. After.", `Before. ${target} After.`]) {
      assert.equal(verified(raw), original(raw));
    }
  }
});

test("capture withholding requires a scope for a legacy SHA passage fact", async () => {
  const passages = [{ fact: await fact(forgotten) }];
  assert.throws(() => captureTextWithholding(passages), { code: "internal_error" });
});

test("save withholds a passage in a 250-sentence text", async () => {
  const fake = serviceFake({ writes: true, hasKey: false });
  fake.seedFact(await fact(forgotten));
  const service = createMemoryService(fake.deps);
  const utterances = sentences(250);
  utterances[170] = forgotten;
  assert.equal((await service.save(scope, utterances.join(" "), source)).status, "suppressed");
  assert.equal(fake.mutations.some(({ method }) => method === "memories.insert"), false);
});

test("only a scoped full-mode hosted SHA fact without shingles activates the cap", async () => {
  const unrelated = sentences(MAX_LEGACY_PASSAGE_SENTENCES + 1).join(" ");
  const eligible = await fact(forgotten);
  const { text } = eligible;
  assert.equal(legacyPassageMatcher(scope, [eligible])(unrelated), true);
  assert.equal(legacyPassageMatcher(scope, [{ ...eligible, text: { ...text, shingles: [] } }])(unrelated), true);
  for (const excluded of [
    { ...eligible, mode: "exact", origin: "edit" },
    { ...eligible, owner: "other-owner" },
    { ...eligible, namespace: "other-namespace" },
    { ...eligible, text: { ...text, keyId: "test-key", shingles: ["ab"] } },
    { ...eligible, text: { ...text, digests: [{ ...text.digests[0], pipeline: "core" }] } },
  ]) assert.equal(legacyPassageMatcher(scope, [excluded]), undefined);
  assert.equal(legacyPassageMatcher(scope, []), undefined);
});

test("legacy passage text is capped at 200,000 UTF-16 code units when a fact applies", async () => {
  const eligible = await fact(forgotten);
  const match = legacyPassageMatcher(scope, [eligible]);
  const atLimit = "🌲".repeat(100_000);
  const overLimit = atLimit + "x";
  assert.equal(match(atLimit), false);
  assert.equal(match(overLimit), true);

  const fake = serviceFake({ writes: true, hasKey: false });
  fake.seedFact(eligible);
  const service = createMemoryService(fake.deps);
  assert.equal((await service.save(scope, overLimit, source)).status, "suppressed");
  assert.equal((await service.save({ ...scope, owner: "other-owner" }, overLimit, source)).status, "saved");
});

test("2,000 sentences and 50 legacy facts stay within the scanning budget", async t => {
  const facts = await Promise.all(Array.from({ length: 50 }, (_, index) => fact(`Missing sentence ${index}.`)));
  const match = legacyPassageMatcher(scope, facts);
  const text = sentences(2_000).join(" ");
  const started = performance.now();
  assert.equal(match(text), false);
  const elapsed = performance.now() - started;
  t.diagnostic(`Legacy scan took ${Math.round(elapsed)} ms (budget 12,000 ms)`);
  assert.ok(elapsed < 12_000, `Legacy scan took ${elapsed} ms`);
});

test("a verified forget agrees with the hash matcher on generated sentence runs", async t => {
  // Deterministic generator: the verified string comparison must never decide differently
  // from the hash enumeration for the same stored digests, in either digest pipeline.
  let seed = 0x9a443;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const pick = items => items[Math.floor(next() * items.length)];
  const words = ["gate", "cedar", "雨", "門", "ΟΣ", "İ", "1.2", "north", "the", "lantern"];
  const ends = [".", "!", "?", "。", "！", "．", "…", ".)", "!\""];
  const gaps = [" ", "  ", "\n", "\r\n", "", " \n "];
  const sentence = () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(words)).join(" ") + pick(ends);
  const join = parts => parts.map((part, i) => (i ? pick(gaps) : "") + part).join("");
  const finish = t.mock.method(StreamingSha256.prototype, "finish");
  let verifiedRuns = 0;
  for (let round = 0; round < 150; round++) {
    const parts = Array.from({ length: 2 + Math.floor(next() * 5) }, sentence);
    const start = Math.floor(next() * parts.length);
    const target = next() < 0.8 ? join(parts.slice(start, start + 1 + Math.floor(next() * 3))) : sentence();
    const stored = await fact(target);
    if (round % 2) stored.text.digests = [await coreDigest(target)];
    const original = forgetPassageMatcher(scope, [stored]);
    const verified = forgetPassageMatcher(scope, [stored], { forgetText: target });
    const twice = [...parts.slice(0, start + 1), ...parts.slice(start)];
    for (const raw of [join(parts), join([...parts].reverse()), `${pick(ends)} ${join(parts)}`, join(parts).toUpperCase(),
      join(parts.slice(0, start)), `${sentence()} ${target}${pick(gaps)}${sentence()}`,
      // Duplicate sentences, repeated targets, empty and punctuation-only segments, leading and trailing breaks.
      join(twice), `${target} ${target}${pick(gaps)}${target}`, `\n\n${join(parts)}\n`, `. . ${join(parts)} 。。`,
      `${join(parts.slice(0, start))} ... ${target}`, ` ${pick(gaps)}${target}`]) {
      const before = finish.mock.callCount();
      const decision = verified(raw);
      if (finish.mock.callCount() === before) verifiedRuns++;
      assert.equal(decision, original(raw), JSON.stringify({ round, target, raw }));
    }
  }
  // The comparison is only meaningful if the verified path actually ran without hashing.
  assert.ok(verifiedRuns > 1000, `verified path ran ${verifiedRuns} times`);
});
