import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { coreFingerprintLabels, normalizeForHash, userFingerprintKey } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { createScannedMessages, createUnrelatedCheck, messageNumbers, verifyForgetGrams } from "../src/raw-text-fingerprints.mjs";

const texts = ["The spare key hangs behind the blue lamp in the garage.", "The harbour office moves to the third floor in May.",
  "備用鑰匙掛在車庫藍色檯燈後面。", "Tea."];
const plain = "Tuesday we plan the summer party, and nobody has to bring a laptop.";
const nearly = ["The spare key hangs behind the blue lamp in the kitchen.", "The harbour office moves to the third floor in June.",
  "備用鑰匙掛在車庫藍色檯燈旁邊。"];
const messages = [plain, ...texts, ...nearly, ...texts.map(text => `Sure. ${text} Anything else?`), ...texts.map(text => text.slice(0, 24)), texts.join("\n"),
  "The spare key is lost.", "The office moves.", "Tea or coffee?", "The login is password=hunter2abcdef for now", "[REDACTED]", "x ".repeat(10_001),
  Array.from({ length: 300 }, (_, i) => `The spare key number ${i} hangs here.`).join(" "), ""];

/** What a forget of each text knows, with and without the others. */
async function forgets(seen = createScannedMessages(texts), names = texts) {
  const key = await userFingerprintKey(randomBytes(32).toString("hex"), "owner", coreFingerprintLabels);
  return Promise.all(names.map(async text => {
    const { fact } = await predecessorFact({ owner: "owner", namespace: null }, { id: "memory", createdAtMs: 1, text, embedding: null }, key,
      { sha256Hex }, "forget");
    const facts = [{ factId: "fact", fact }], known = new Map([["fact", text]]);
    const grams = await verifyForgetGrams(facts, [key], known);
    return { grams, shingles: fact.text.shingles.length, alone: await createUnrelatedCheck(facts, [key], known, grams),
      together: seen.forgetting(text, fact.text.shingles.length, grams, 1) };
  }));
}

test("a message is unrelated to the same texts as when each of them is compared alone", async () => {
  const found = [];
  for (const { alone, together } of await forgets()) {
    const unrelated = messages.map(message => together.unrelated(message));
    assert.deepEqual(unrelated, messages.map(message => alone(message)));
    // Another word at the end leaves most of a text.
    assert.equal(nearly.filter(message => !together.unrelated(message)).length, found.length < nearly.length ? 1 : 0);
    found.push(unrelated.filter(Boolean).length);
  }
  assert.ok(found.every(count => count > 4 && count < messages.length - 6), String(found));
});

test("a row is left unread for the texts that are not in it, in the version that was read", async () => {
  const [key, office, , tea] = (await forgets()).map(({ together }) => together);
  assert.equal(key.skips("row", "1"), false);
  key.remember("row", "1", [plain, `Sure. ${texts[1]}`]);
  assert.deepEqual([key, office, tea].map(text => text.skips("row", "1")), [true, false, true]);
  assert.equal(key.skips("row", "2"), false);
  assert.equal(key.skips("other", "1"), false);
  // Another message that says something else can be a repeat of what the memory came from.
  assert.equal(key.skips("row", "1", messageNumbers([normalizeForHash(plain)])), false);
  assert.equal(key.skips("row", "1", messageNumbers([normalizeForHash("Something else.")])), true);
  office.remember("row", "2", [plain]);
  assert.deepEqual([key, office].map(text => [text.skips("row", "1"), text.skips("row", "2")]), [[false, true], [false, true]]);
});

test("nothing is known of a row with a message that always has to be compared", async () => {
  const seen = createScannedMessages(texts), [{ together }] = await forgets(seen);
  for (const message of ["The login is password=hunter2abcdef for now", "[REDACTED]", "x ".repeat(10_001)]) {
    together.remember("row", "1", [plain, message]);
    assert.equal(together.skips("row", "1"), false, message.slice(0, 40));
  }
  assert.equal(seen.size(), 0);
});

test("a forget that compares with something else knows nothing", async () => {
  const seen = createScannedMessages(texts), [{ grams, shingles }] = await forgets(seen), [text] = texts;
  assert.ok(seen.forgetting(text, shingles, grams, 1));
  assert.equal(seen.forgetting("Another text.", shingles, grams, 1), undefined);
  assert.equal(seen.forgetting(text, shingles - 1, grams, 1), undefined);
  assert.equal(seen.forgetting(text, shingles, new Set([...grams].slice(1)), 1), undefined);
  assert.equal(seen.forgetting(text, shingles, new Set([...[...grams].slice(1), "else"]), 1), undefined);
  assert.equal(seen.forgetting(text, shingles, grams, 2), undefined);
  assert.deepEqual([seen.has(text), seen.has("Another text."), createScannedMessages(["..."]).has("...")], [true, false, false]);
});
