import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest, coreFingerprintLabels, passageShingles } from "../src/index.mjs";
import { shingleGrams, textVariants } from "../src/privacy/fingerprint.mjs";
import { keyedForgetPassages } from "../src/privacy/legacy-passages.mjs";
import { normalizeForHash, prepareCoreText } from "../src/privacy/text.mjs";

// A forget looks for the forgotten sentence in every message. Whoever still has that sentence can tell without signing which
// character groups of a message cannot be from it. The answers must stay the same.

const scope = { owner: "me", namespace: null };
const key = { id: "key", signingKey: await crypto.subtle.importKey("raw", new Uint8Array(32).fill(7), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
const forget = async (texts, over = {}) => ({
  match: keyedForgetPassages(scope, await Promise.all(texts.map(async (text, index) => ({ ...scope, kind: "text", origin: "forget", actionId: "a" + index,
    mode: "full", text: { digests: [await coreDigest(text, key)], keyId: key.id, shingles: await passageShingles(prepareCoreText(text), key, coreFingerprintLabels) },
    ...over }))), ""),
  known: new Set(texts.flatMap(text => textVariants(text, prepareCoreText(text))
    .flatMap(([spelling]) => [...shingleGrams(normalizeForHash(spelling).toWellFormed())]))),
});
/** How many signatures a call takes. */
async function counted(t, fn) {
  const sign = crypto.subtle.sign, mock = t.mock.method(crypto.subtle, "sign", (...args) => sign.apply(crypto.subtle, args));
  const result = await fn(), count = mock.mock.callCount();
  mock.mock.restore();
  return { result, count };
}

const forgotten = [
  ["The boiler is serviced every second Friday."],
  ["鍋爐每兩週的星期五保養。"],
  ["Go."],
  ["好。"],
  ["The gate code is 4417. Ring twice! Then wait."],
  ["The 🚲 is in the shed 🏚️, next to the \ud83d ladder."],
  ["Call me on 0912-345-678 about the boiler.", "The boiler is serviced every second Friday.", "Hm."],
  ["ﬁve ﬂoors, Ａ to Ｅ, İstanbul."],
  ["\ud83d lamp by the door."],
  ["The lamp by the door \udeb2\ud83d."],
];
const fillers = ["The roof was tiled in spring.", "Every second Friday there is a market.", "屋頂春天換過。", "每兩週開一次市集。", "Go!", "好！", "1. ", "[redacted] called.",
  "The boiler is old.", "Friday.", "🚲 🚲 🚲.", "\ud83d.", "x.y.z", "Ring twice!", "Then wait.", "ＦＵＬＬ．", "\n", "\n\n- "];

test("known character groups change no answer", async () => {
  let seed = 11, hits = 0, asked = 0;
  const pick = list => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length];
  for (const texts of forgotten) {
    const { match, known } = await forget(texts);
    for (let round = 0; round < 150; round++) {
      const parts = Array.from({ length: 1 + round % 9 }, () => pick(fillers));
      if (round % 2) parts.splice(seed % parts.length, 0, pick([texts[0], texts[0].slice(0, -1), texts[0].toUpperCase(), " " + texts[0] + " ", texts[0].replace(" ", "\n")]));
      const content = parts.join(pick([" ", "", "\n"]));
      for (const failClosed of [true, false]) {
        const answer = await match(content, [key], failClosed);
        assert.equal(await match(content, [key], failClosed, known), answer, JSON.stringify([texts, content]));
        asked++, hits += Number(answer === true);
      }
    }
  }
  assert.ok(hits > asked / 5 && hits < asked * 4 / 5, `${hits} of ${asked}`);
});

test("a message that shares nothing with the forgotten sentence is not signed", async t => {
  const { match, known } = await forget(["The boiler is serviced every second Friday."]);
  const unrelated = Array.from({ length: 60 }, (_, index) => `${100 + index} plums, quinces and ${100 + index}.`).join(" ");
  const before = await counted(t, () => match(unrelated, [key], false)), after = await counted(t, () => match(unrelated, [key], false, known));
  assert.deepEqual([before.result, after.result, after.count], [false, false, 0]);
  assert.equal(before.count, 120);
  const found = await counted(t, () => match(`${unrelated} The boiler is serviced every second Friday. ${unrelated}`, [key], false, known));
  // The first and the last group of the sentence, and the sentence.
  assert.deepEqual([found.result, found.count], [true, 3]);
});

test("a fact that has to be compared in full still is", async () => {
  const text = "The boiler is serviced every second Friday.", message = `Hello there. ${text} Bye now.`;
  const { match } = await forget([text], { mode: "exact" });
  assert.equal(await match(message, [key], false, new Set()), true);
  assert.equal(await match("Hello there. Bye now.", [key], false, new Set()), false);
});
