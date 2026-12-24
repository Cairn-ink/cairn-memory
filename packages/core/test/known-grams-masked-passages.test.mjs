import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { shingleGrams, textVariants } from "../src/privacy/fingerprint.mjs";
import { keyedForgetPassages } from "../src/privacy/legacy-passages.mjs";
import { redactCore, redactHostedCurrent } from "../src/privacy/redact.mjs";
import { normalizeForHash, prepareCoreText } from "../src/privacy/text.mjs";
import { predecessorFact } from "../src/service/writes.mjs";

// Whoever still has the forgotten sentence passes its character groups, so that no other group is signed.
// Where something is masked, a group that touches the mark is never one of them, and still proves nothing.

const scope = { owner: "ann", namespace: null };
const key = { id: "k1", signingKey: await webcrypto.subtle.importKey("raw", new Uint8Array(32).fill(7), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
const clock = { sha256Hex: async (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex") };
const bearer = ["Bearer", "abcdefghijklmnop1234"].join(" ");

/** The mark of a forgotten text, and its character groups. @param {string[]} texts */
async function forget(texts) {
  const facts = await Promise.all(texts.map(async (text, index) => {
    const row = { id: `m${index}`, scope, text, textHash: "", createdAtMs: 1, updatedAtMs: 1, revision: 1, embedding: null };
    return /** @type {any} */ ((await predecessorFact(/** @type {any} */ (scope), /** @type {any} */ (row), key, /** @type {any} */ (clock), "forget")).fact);
  }));
  const known = new Set(texts.flatMap(text => textVariants(text, prepareCoreText(text)).flatMap(([spelling]) => [...shingleGrams(normalizeForHash(spelling).toWellFormed())])));
  return { match: /** @type {NonNullable<ReturnType<typeof keyedForgetPassages>>} */ (keyedForgetPassages(scope, facts, "host-exact\0")), known };
}

const notes = (/** @type {number} */ length, /** @type {Record<number, string>} */ at) =>
  Array.from({ length }, (_, i) => at[i] ?? `Kiln note number ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i} says cool.`).join(" ");

test("a forgotten sentence that begins, ends or continues with something masked is found with its groups known", async () => {
  for (const said of [`${bearer} opens the shed.`, `The shed opens with ${bearer}`, `The header is ${bearer} today.`, `Send it. ${bearer} Then call Ann.`, `ΟΔΑΣ${bearer} is old.`]) {
    for (const stored of new Set([said, prepareCoreText(said)])) {
      const { match, known } = await forget([stored]);
      for (const copy of new Set([said, redactHostedCurrent(said)])) {
        for (const length of [3, 200]) {
          assert.equal(await match(`${copy}\n${notes(length, {})}`, [key], true, known), true, `${stored} | ${copy}`);
          assert.equal(await match(`${notes(length, { 1: "The key is [REDACTED] now." })}\n${copy}`, [key], true, known), true, `${stored} | ${copy}`);
        }
      }
      assert.equal(await match(notes(200, { 1: "The key is [REDACTED] now." }), [key], true, known), false, stored);
    }
  }
});

test("known groups change no answer where something is masked", async () => {
  let seed = Number(process.env.PASSAGE_SEED ?? 3), hits = 0, masked = 0;
  const rounds = Number(process.env.PASSAGE_ROUNDS ?? 400);
  const random = () => { seed = seed + 0x6d2b79f5 | 0; let n = Math.imul(seed ^ seed >>> 15, seed | 1); n ^= n + Math.imul(n ^ n >>> 7, n | 61); return ((n ^ n >>> 14) >>> 0) / 2 ** 32; };
  const pick = (/** @type {readonly string[]} */ values) => values[Math.floor(random() * values.length)];
  const words = [bearer, "[REDACTED]", "[redacted]", "someone@example.net", "0912-345-678", "Go", "The lamp", "blue", "電話", "是", "ΟΔΟΣ", "ΑΣ", "ﬁne", "Ｋｅｙ", "😀", "x", "(ok)", "\"yes\"", "v1.2"];
  const sentence = () => Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(words)).join(pick([" ", " ", ""])) + pick([".", ". ", ".\n", "! ", "。", "\n", "", " "]);
  for (let round = 0; round < rounds; round++) {
    const pieces = Array.from({ length: 2 + Math.floor(random() * 10) }, sentence), first = Math.floor(random() * pieces.length);
    const part = pieces.slice(first, first + 1 + Math.floor(random() * 3)).join(""), text = pieces.join("");
    const texts = [pick([part, prepareCoreText(part), part.toUpperCase(), sentence()]).trim() || "The lamp."];
    if (random() < 0.3) texts.push(sentence().trim() || "Go.");
    const { match, known } = await forget(texts), expected = await match(text, [key]);
    assert.equal(await match(text, [key], true, known), expected, JSON.stringify({ round, texts, text }));
    if (expected === true) { hits++; if (redactCore(text.normalize("NFKC")).toLowerCase().includes("[redacted]")) masked++; }
  }
  assert.ok(hits > rounds / 5 && masked > rounds / 10, JSON.stringify({ rounds, hits, masked }));
});
