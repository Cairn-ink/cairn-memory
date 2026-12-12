import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, hostedV1Digest, sha256Hex } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, readTimePassageWithholding } from "../src/privacy/legacy-passages.mjs";
import {
  cleanContent, maskMemoryText, maskedComparisonTexts, mayMaskMemoryText, normalizeMemoryText, prepareMemoryText,
} from "../src/privacy/text.mjs";
import { createTextWithholding, readTimeTextWithholding } from "../src/privacy/withholds.mjs";
import { predecessorFact } from "../src/service/writes.mjs";

const cases = [
  {
    name: "line break before a password value",
    raw: "The wifi password is\nKiln-2026!",
    saved: "The wifi password is [REDACTED]",
    firstPass: false,
  },
  {
    name: "fullwidth password cue without digits",
    raw: "ｐａｓｓｗｏｒｄ ｉｓ ｋｉｌｎ！ｆｉｒｅ",
    saved: "password is [REDACTED]",
    firstPass: true,
  },
  {
    name: "fullwidth password cue with a digit",
    raw: "ｐａｓｓｗｏｒｄ ｉｓ ｈｕｎｔｅｒ２!",
    saved: "password is [REDACTED]",
    firstPass: true,
  },
];
const scope = { owner: "owner", namespace: null };
const loadKeys = async () => ({ fingerprintKey: null });

async function forgetSavedText(text) {
  const row = { id: "memory", createdAtMs: 1, text, textHash: "sha256:" + (await coreDigest(text)).value };
  const { fact } = await predecessorFact(scope, row, null, { sha256Hex }, "forget");
  assert.equal(fact.kind, "text");
  return fact;
}

const followers = [
  ["password with bang and sentence", "The wifi password is\nKiln-2026!", "\nThanks.", "The wifi password is [REDACTED]"],
  ["password with bang and line", "The wifi password is\nKiln-2026!", "\nthanks", "The wifi password is [REDACTED]"],
  ["password without punctuation", "The wifi password is\nKiln-2026", "\nThanks.", "The wifi password is [REDACTED]"],
  ["phone across lines", "Phone:\n23456789", "\nThanks.", "Phone: [REDACTED]"],
  ["password with period", "The wifi password is\nKiln-2026.", "\nThanks.", "The wifi password is [REDACTED]."],
  ["fullwidth password", "ｐａｓｓｗｏｒｄ ｉｓ ｋｉｌｎ！ｆｉｒｅ", "\nThanks.", "password is [REDACTED]"],
  ["inline password with bang", "My password is hunter2!", " Thanks.", "My password is [REDACTED]"],
  ["inline password with question mark", "My password is hunter2?", " Thanks.", "My password is [REDACTED]"],
  ["inline email with bang", "Contact email: fixture@example.net!", " Thanks.", "Contact email: [REDACTED]!"],
];

for (const [name, cue, follower, saved] of followers) {
  test(`a follower stays outside the masked passage for ${name}`, async () => {
    assert.equal(normalizeMemoryText(cue), saved);
    const [fact, followerFact] = await Promise.all([forgetSavedText(saved), forgetSavedText(follower.trim())]);
    const facts = [fact];
    const readPassage = readTimePassageWithholding(scope, facts);
    const readText = await readTimeTextWithholding(scope, facts, loadKeys, false);
    const raw = cue + follower;
    assert.deepEqual([readPassage(raw), await readText([raw])], [true, true]);
    assert.deepEqual([readPassage(saved), await readText([saved])], [true, true]);
    assert.deepEqual([readPassage(follower.trim()), await readText([follower.trim()])], [false, false]);
    const readFollower = readTimePassageWithholding(scope, [followerFact]);
    assert.equal(readFollower(raw), true);
  });
}

for (const { name, raw, saved, firstPass } of cases) {
  for (const { shape, input, digest, mode } of [
    { shape: "passage", input: `…\n${raw}`, digest: hostedV1Digest, mode: "full" },
    { shape: "whole text", input: raw, digest: coreDigest, mode: "exact" },
  ]) {
    async function forgotten() {
      assert.equal(prepareMemoryText(raw), saved);
      return [{ ...scope, kind: "text", origin: "forget", mode, actionId: "forget",
        text: { digests: [await digest(saved)], maskedSpans: 1 } }];
    }

    test(`passage withholding hides ${name} as ${shape}`, async () => {
      const facts = await forgotten();
      assert.equal(forgetPassageMatcher(scope, facts)(input), false);
      assert.equal(readTimePassageWithholding(scope, facts)(input), true);
      const [fact] = facts;
      assert.equal(readTimePassageWithholding(scope, [{ ...fact, text: { digests: fact.text.digests } }])(input), false);
    });

    test(`text withholding hides ${name} as ${shape}`, async () => {
      const facts = await forgotten();
      const original = await createTextWithholding(scope, facts, loadKeys, false);
      const read = await readTimeTextWithholding(scope, facts, loadKeys, false);
      assert.equal(await original([input]), false);
      assert.equal(await read([input]), true);
      const [fact] = facts;
      const control = await readTimeTextWithholding(scope, [{ ...fact, text: { digests: fact.text.digests } }], loadKeys, false);
      assert.equal(await control([input]), false);
    });
  }

  test(`the prefilter admits the save-time mask input for ${name}`, () => {
    for (const input of [raw, `…\n${raw}`]) {
      const normalized = cleanContent(input).normalize("NFKC");
      const first = maskMemoryText(normalized);
      assert.equal(first !== normalized, firstPass);
      const collapsed = first.replace(/\s+/gu, " ").trim();
      const spellings = maskedComparisonTexts(input);
      if (firstPass) {
        assert.equal(mayMaskMemoryText(normalized), true);
        assert.ok(spellings.includes(first));
      } else {
        assert.equal(mayMaskMemoryText(collapsed), true);
        assert.notEqual(maskMemoryText(collapsed), collapsed);
      }
      assert.ok(spellings.includes(prepareMemoryText(input)));
    }
  });
}

test("the comparison keeps the cleaned first pass and its collapsed save spelling", () => {
  const raw = "\0Ｓｔａｒｔ.\npassword is kiln!fire";
  const first = "Start.\npassword is [REDACTED]";
  const saved = "Start. password is [REDACTED]";
  assert.equal(prepareMemoryText(raw), saved);
  assert.deepEqual(maskedComparisonTexts(raw), ["\0Ｓｔａｒｔ.\npassword is [REDACTED]", first, saved, "password is [REDACTED]"]);
  assert.deepEqual(maskedComparisonTexts("\0Ｓｔａｒｔ.\nEnd."), []);
});

test("seeded password and contact passages are withheld after forgetting the saved memory", async () => {
  let seed = 0x27af3ce1;
  function random(limit) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  }
  function fullwidth(char) {
    return String.fromCharCode(char.charCodeAt(0) + 0xfee0);
  }
  const breaks = ["\n", "\r\n", "\r", "\n\t", "\r\n  "];
  const shapes = [
    (id, gap) => `The wifi${gap}password is${gap}kiln!${id.toString(36)}`,
    (id, gap) => `Password${gap}is kiln!${id.toString(36)}`,
    (id, gap) => `Contact${gap}email: kiln${id}@example.net`,
    (id, gap) => `Contact${gap}phone: 0912${String(id).padStart(6, "0")}`,
  ];
  const unrelated = ["The kiln is warm.", "燒窯完成！", "Bring the glaze", "🐈 nearby?", "Tiles dried"];
  function neighbors(count) {
    return Array.from({ length: count }, () => unrelated[random(unrelated.length)]);
  }
  const matchers = new Map();
  const misses = [0, 0];
  let firstMiss;
  for (let id = 0; id < 24_000; id++) {
    const gap = breaks[random(breaks.length)];
    const cue = shapes[id % shapes.length](id, gap)
      .replace(/[!-~]/gu, (char, index) => index === 0 || random(3) === 0 ? fullwidth(char) : char);
    const raw = [...neighbors(random(4)), cue, ...neighbors(random(4))].join(breaks[random(breaks.length)]);
    const saved = normalizeMemoryText(cue);
    assert.match(saved, /\[REDACTED\]/u, cue);
    if (!matchers.has(saved)) {
      const facts = [await forgetSavedText(saved)];
      matchers.set(saved, [
        readTimePassageWithholding(scope, facts),
        await readTimeTextWithholding(scope, facts, loadKeys, false),
      ]);
    }
    const [readPassage, readText] = matchers.get(saved);
    const passage = readPassage(raw);
    const text = await readText([raw]);
    if (!passage || !text) {
      misses[0] += Number(!passage);
      misses[1] += Number(!text);
      firstMiss ??= { raw, saved, passage, text };
    }
  }
  assert.deepEqual(misses, [0, 0], JSON.stringify(firstMiss));
});
