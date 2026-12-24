import assert from "node:assert/strict";
import { createHash, createHmac, webcrypto } from "node:crypto";
import test from "node:test";
import { fingerprintLegacyCapture, coreFingerprintLabels } from "../src/privacy/fingerprint.mjs";
import { keyedExactText, keyedForgetPassages, sentencesOf } from "../src/privacy/legacy-passages.mjs";
import { redactCore, redactHostedCurrent, redactV1 } from "../src/privacy/redact.mjs";
import { cleanContent } from "../src/privacy/text.mjs";
import { predecessorFact } from "../src/service/writes.mjs";

const scope = { owner: "ann", namespace: null };
const secret = Buffer.alloc(32, 7);
const key = { id: "k1", signingKey: await webcrypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
const hosted = Object.freeze({ ...coreFingerprintLabels, legacyExactPrefix: "host-exact\0" });
const clock = { sha256Hex: async (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex") };

/** The mark that forgetting a stored memory leaves. @param {string} text */
async function forgotten(text) {
  const row = { id: "m1", scope, text, textHash: "", createdAtMs: 1, updatedAtMs: 1, revision: 1, embedding: null };
  return /** @type {any} */ ((await predecessorFact(/** @type {any} */ (scope), /** @type {any} */ (row), key, /** @type {any} */ (clock), "forget")).fact);
}

/** A mark that the host wrote before the core did. @param {string} text */
async function hostMark(text) {
  const { text_hmac, shingles, key_id } = await fingerprintLegacyCapture(text, key, hosted);
  return /** @type {any} */ ({ ...scope, kind: "text", mode: "full", origin: "forget", actionId: "legacy",
    text: { digests: [{ alg: "hmac", pipeline: "hosted-v1", label: "hosted-v1", redactionVersion: 1, value: text_hmac, keyId: key_id }], shingles, keyId: key_id } });
}

/** @param {any[]} facts @param {string} text */
const verdict = async (facts, text) => /** @type {NonNullable<ReturnType<typeof keyedForgetPassages>>} */ (keyedForgetPassages(scope, facts, hosted.legacyExactPrefix))(text, [key]);

/** Every run of sentences against every digest, with no shortcut and no limit. @param {any[]} facts @param {string} text */
function everyRun(facts, text) {
  const digests = new Set(facts.flatMap(fact => fact.text.digests.filter((/** @type {any} */ digest) => digest.alg === "hmac").map((/** @type {any} */ digest) => `${digest.pipeline} ${digest.value}`)));
  const clean = cleanContent(text), normalized = clean.normalize("NFKC");
  for (const [pipeline, prefix, spellings] of /** @type {const} */ ([["core", "", [redactCore(normalized)]],
    ["hosted-v1", hosted.legacyExactPrefix, [redactV1(clean), redactV1(normalized)]]])) {
    for (const spelling of spellings) {
      const parts = sentencesOf(spelling) ?? assert.fail("too long");
      for (let first = 0; first < parts.length; first++) {
        let run = "";
        for (let last = first; last < parts.length; last++) {
          run += (run && parts[last].spaceBefore ? " " : "") + parts[last].text;
          if (digests.has(`${pipeline} ${createHmac("sha256", secret).update(prefix + run).digest("hex")}`)) return true;
        }
      }
    }
  }
  return false;
}

const lamp = "The spare lamp is in the blue cupboard.";
const bearer = ["Bearer", "abcdefghijklmnop1234"].join(" ");
/** @param {number} length @param {Record<number, string>} [at] */
const note = (length, at = {}) => Array.from({ length }, (_, i) => at[i] ?? `Kiln note number ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i} says cool.`).join(" ");

for (const length of [63, 64, 200, 1_500]) {
  test(`a text of ${length} sentences with something masked goes only with what it says`, async () => {
    const facts = [await forgotten(lamp)];
    for (const masked of ["The key is [REDACTED] today.", `The header is ${bearer} today.`]) {
      assert.equal(await verdict(facts, note(length, { 3: masked })), false);
      assert.equal(await verdict(facts, note(length, { 3: masked, [length - 2]: lamp })), true);
      assert.equal(await verdict(facts, note(length, { 3: `${masked} ${lamp}` })), true);
    }
    assert.equal(await verdict(facts, note(length)), false);
    assert.equal(await verdict(facts, note(length, { 40: lamp })), true);
  });

  test(`a text of ${length} sentences goes with a forgotten one that had something masked`, async () => {
    for (const [said, stored] of [[`The header is ${bearer} today.`, "The header is [REDACTED] today."], [`Send it. ${bearer} Then call Ann.`, "Send it. [REDACTED] Then call Ann."],
      [`Send it.\n${bearer}\nThen call Ann.`, "Send it.\n[REDACTED]\nThen call Ann."]]) {
      for (const text of [said, stored]) {
        const facts = [await forgotten(text)];
        for (const copy of [said, stored]) {
          assert.equal(await verdict(facts, note(length, { 30: copy })), true, `${text} in ${copy}`);
          assert.equal(await verdict(facts, note(length, { 5: "The key is [REDACTED] now.", 30: copy })), true, `${text} in ${copy}`);
        }
        assert.equal(await verdict(facts, note(length, { 5: "The key is [REDACTED] now." })), false);
      }
    }
  });
}

test("a long list in which every line has something masked can be read", async () => {
  const facts = [await forgotten(lamp)];
  const lines = Array.from({ length: 300 }, (_, i) => `- Door ${i} opens with [REDACTED]`);
  assert.equal(await verdict(facts, lines.join("\n")), false);
  assert.equal(await verdict(facts, [...lines, lamp].join("\n")), true);
  assert.equal(await verdict(facts, Array.from({ length: 300 }, () => "- [REDACTED]").join("\n")), false);
  // One line is nothing but the marker, and that is what was forgotten.
  for (const line of [bearer, "[REDACTED]"]) {
    assert.equal(await verdict([await forgotten(bearer)], [...lines, line, ...lines].join("\n")), true);
    assert.equal(await verdict(facts, [...lines, line, ...lines].join("\n")), false);
  }
  assert.equal(await verdict([await forgotten(bearer)], lines.join("\n")), false);
});

test("a forgotten text is found where its own marks are spelled differently", async () => {
  // Before a letter, a capital sigma becomes another small one than before a marker.
  const glued = `ΟΔΑΣ${bearer} is old.`;
  // The first characters are the label under which an older digest was signed.
  const labelled = `${coreFingerprintLabels.legacyExactPrefix}${lamp}`;
  for (const [stored, said] of [[glued, glued], [lamp, labelled]]) {
    const facts = [await forgotten(stored)], text = note(20, { 5: "The key is [REDACTED] now.", 9: said });
    assert.equal(everyRun(facts, text), true, said);
    assert.equal(await verdict(facts, text), true, said);
  }
});

test("a mark without usable shingles still has every run compared, up to the limit", async () => {
  const exact = /** @type {any} */ ({ ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "a", text: await keyedExactText(lamp, key) });
  for (const facts of [[exact], [await forgotten(lamp), exact]]) {
    assert.equal(await verdict(facts, note(63, { 3: "The key is [REDACTED] today." })), false);
    assert.equal(await verdict(facts, note(64, { 3: "The key is [REDACTED] today." })), "unavailable");
  }
});

test("nothing that every run finds is missed", async () => {
  let seed = Number(process.env.PASSAGE_SEED ?? 1), found = 0, foundMasked = 0, unavailable = 0;
  const rounds = Number(process.env.PASSAGE_ROUNDS ?? 400);
  const random = () => { seed = seed + 0x6d2b79f5 | 0; let n = Math.imul(seed ^ seed >>> 15, seed | 1); n ^= n + Math.imul(n ^ n >>> 7, n | 61); return ((n ^ n >>> 14) >>> 0) / 2 ** 32; };
  const below = (/** @type {number} */ n) => Math.floor(random() * n);
  const pick = (/** @type {readonly string[]} */ values) => values[below(values.length)];
  const secrets = [bearer, ["sk", "abcdefghijklmnopqrstuv"].join("-"), "password: hunter22222", "api_key='abcdefgh1234'", '"access_token": "abc.def ghi"',
    "client_secret=abcdefgh.", "[REDACTED]", "[redacted]", "someone@example.net", "0912-345-678", `password = ${bearer}`];
  const words = ["Go", "The lamp", "blue", "電話", "是", "ΟΔΟΣ", "ΑΣ", "ﬁne", "Ｋｅｙ", "😀", "İstanbul", "e\u0301", "x", "(ok)", "\"yes\"", "v1.2", "ﾊﾟ", "≮", "the", "The", "today"];
  const ends = [".", ". ", ".\n", "! ", "? ", "。", "．", "\n", ".\" ", "?) ", "", " ", "…", "\r\n", "  \n\n", "。」"];
  const sentence = () => `${Array.from({ length: below(4) + (random() < 0.9 ? 1 : 0) }, () => random() < 0.25 ? pick(secrets) : pick(words)).join(pick([" ", " ", "", "  "]))}${pick(ends)}`;
  for (let round = 0; round < rounds; round++) {
    const pieces = Array.from({ length: 2 + below(14) }, sentence), first = below(pieces.length), part = pieces.slice(first, first + 1 + below(4)).join("");
    const spelled = [part, redactCore(part.normalize("NFKC")), redactHostedCurrent(part), redactV1(part), part.toUpperCase(), sentence()][below(6)].trim();
    if (!spelled) continue;
    const facts = [random() < 0.7 ? await forgotten(spelled) : await hostMark(spelled)];
    if (random() < 0.3) facts.push(await forgotten(sentence().trim() || lamp));
    const text = pieces.join(""), expected = everyRun(facts, text), actual = await verdict(facts, text);
    if (actual === "unavailable") unavailable++;
    else assert.equal(actual, expected, JSON.stringify({ round, spelled, text }));
    if (expected) { found++; if (/\[redacted\]/iu.test(redactCore(text.normalize("NFKC")))) foundMasked++; }
  }
  if (process.env.PASSAGE_ROUNDS) console.log(JSON.stringify({ rounds, found, foundMasked, unavailable }));
  assert.ok(found > rounds / 10 && foundMasked > rounds / 20 && unavailable === 0, JSON.stringify({ found, foundMasked, unavailable }));
});
