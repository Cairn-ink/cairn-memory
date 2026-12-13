import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { maskResultsFor, ReadSpellings } from "../src/privacy/mask-spelling-memo.mjs";

const key = Symbol.for("cairn.test.mask-rule-scan-parity");
const probe = globalThis[key] = { full: false, phoneScans: 0, runScans: 0, traceScans: 0 };
const textUrl = new URL("../src/privacy/text.mjs", import.meta.url).href;
const redactUrl = new URL("../src/privacy/redact.mjs", import.meta.url).href;
const binding = `const scanProbe = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];\n`;
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== textUrl && url !== redactUrl) return loaded;
    let source = Buffer.from(loaded.source).toString("utf8");
    if (url === textUrl) {
      source = source.replace("if (!HAS_EMAIL_AT.test(text)) return [];",
        "if (!scanProbe.full && !HAS_EMAIL_AT.test(text)) return [];")
        .replace("if (!PHONE_CANDIDATE.test(chunk)) return;",
          "if (!scanProbe.full && !PHONE_CANDIDATE.test(chunk)) return;")
        .replace("if (canSkipComparisonMasks(text, source, sentences, remaining)) return [];",
          "if (!scanProbe.full && canSkipComparisonMasks(text, source, sentences, remaining)) return [];")
        .replace("if (cannotChangeComparisonSpelling(text, workLimit)) return [];",
          "if (!scanProbe.full && cannotChangeComparisonSpelling(text, workLimit)) return [];")
        .replace("if (tail !== undefined && stop >= 0) chunk =",
          "if (!scanProbe.full && tail !== undefined && stop >= 0) chunk =")
        .replace("if (mask === maskMemoryTextV1 && !/[@＠\\p{Nd}]/u.test(input)",
          "if (!scanProbe.full && mask === maskMemoryTextV1 && !/[@＠\\p{Nd}]/u.test(input)")
        .replace("const tokens = new RegExp(TOKEN);", "scanProbe.phoneScans++; const tokens = new RegExp(TOKEN);")
        .replace("const runs = new Set([text]);", "scanProbe.runScans++; const runs = new Set([text]);");
    } else {
      source = source.replace("return HISTORICAL_SECRET_CUE.test(text)",
        "return (scanProbe.full || HISTORICAL_SECRET_CUE.test(text))")
        .replace("if (!HISTORICAL_SECRET_CUE.test(text)) return [];",
          "if (!scanProbe.full && !HISTORICAL_SECRET_CUE.test(text)) return [];")
        .replace("function traceMasks(text, rules, secrets) {",
          "function traceMasks(text, rules, secrets) { scanProbe.traceScans++;");
    }
    return { ...loaded, source: binding + source };
  },
});
const [{ contactSpans, KEYLESS_MASK_WORK_UNITS, maskMemoryText, maskedComparisonTexts },
  { collectRedactedSecretValues, redactCore, redactV1, redactHostedCurrent }] = await Promise.all([
  import(textUrl), import(redactUrl),
]).finally(() => hooks.deregister());

function exhaustive(run) {
  probe.full = true;
  try {
    return run();
  } finally {
    probe.full = false;
  }
}

function seededTexts() {
  let state = 0xb4f3a162;
  const pick = items => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return items[(state >>> 16) % items.length];
  };
  const parts = [
    "週四回顧材料清冊，請核對標籤與窯爐設定。", "報告收在 shelf 42，下午再確認！",
    "The glazing schedule was updated on 2025/04/12. Please retain version v2.4.1.",
    "今天聯絡 ０２００－０００－０００，資料已寄到測試＠example.test。",
    "Contact 202-555-0143 ext 12；下週再通知。", "Phone 231 4567.",
    "電話 𐒠𐒢𐒣𐒤𐒥𐒦𐒧。", "The FY2020 to 2024 plan was accepted.",
    "聯絡方式 0 12 到 34567。", "Please dial 021−232−0900.",
    "See https://guest:example@example.test/file. 檔案已上傳。",
    "轉交 000123456789123。", "Please ask for the new pass\0word: synthetic12.",
    "密碼為「測試樣本１２３」，請更新。", "Bearer synthetic1234567890!",
    "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
    "The id_token is a field name.", '"id_token":"synthetic-fixture"',
    "ＡＫＩＡABCDEFGHIJKLMNOP。 ＡＳＩＡABCDEFGHIJKLMNOP。",
    "pk-abcdefghijklmnop", "xoxb-synthetic", "crn_pat_0123456789abcdef0123456789abcdef",
    "省略\ud800字元． 下一行\u2028紀錄 42。", "合併 j\u030c 與 Å。 Σ IS HERE.",
  ];
  return [...parts, ...Array.from({ length: 108 }, () =>
    Array.from({ length: pick([1, 2, 4, 9, 24]) }, () => pick(parts)).join(pick(["", " ", "\n"])))];
}

function spellings(text, workLimit) {
  const whole = new Set(["previous"]);
  return [maskedComparisonTexts(text, whole, workLimit), [...whole]];
}

test("rule scans and spelling verdicts agree at every exercised work budget", () => {
  const overflow = Array.from({ length: 180 }, (_, i) => `第 ${i} 批已核對，更新存量之後再交給晚班。`).join("");
  const repeated = "記錄 42 並安排交接。".repeat(150);
  const long = "Inventory report 42 was revised. 請把文件交給晚班並重新盤點材料。".repeat(36);
  assert.equal(exhaustive(() => spellings(overflow, KEYLESS_MASK_WORK_UNITS))[0], null);
  for (const [i, text] of [...seededTexts(), overflow, repeated, long].entries()) {
    function masks() {
      const values = new Set();
      collectRedactedSecretValues(text, values);
      return [[...contactSpans(text)], maskMemoryText(text), redactCore(text), redactV1(text),
        redactHostedCurrent(text), [...values]];
    }
    assert.deepEqual(masks(), exhaustive(masks), `mask rules, case ${i}`);
    for (const limit of [0, text.length, 3 * text.length, 20_000, KEYLESS_MASK_WORK_UNITS, undefined]) {
      assert.deepEqual(spellings(text, limit), exhaustive(() => spellings(text, limit)), `case ${i}, budget ${limit}`);
    }
  }
});

test("long multilingual text skips the scans that cannot produce masks", () => {
  const text = "新的一批工具清冊。 Review 42 is scheduled tomorrow! 確認完請安排同伴交接。".repeat(5);
  probe.phoneScans = probe.runScans = probe.traceScans = 0;
  assert.equal(maskMemoryText(text), text);
  assert.deepEqual(spellings(text, KEYLESS_MASK_WORK_UNITS), [[], ["previous"]]);
  assert.equal(redactCore(text), text);
  assert.deepEqual(
    [probe.phoneScans, probe.runScans, probe.traceScans],
    [0, 0, 0],
  );
  exhaustive(() => {
    maskMemoryText(text);
    spellings(text, KEYLESS_MASK_WORK_UNITS);
    redactCore(text);
  });
  assert.ok(probe.phoneScans > 0 && probe.runScans > 0 && probe.traceScans > 0);
});

test("a cached V1 mask still exhausts the same comparison budget", () => {
  const text = "Kiln inventory 42.";
  const v1 = maskResultsFor({});
  const compare = limit => maskedComparisonTexts(text, new ReadSpellings(v1, "scope"), limit);
  assert.deepEqual(compare(text.length * 2), []);
  // One mask charge plus one sentence run, even when the mask is cached.
  assert.equal(compare(text.length * 2 - 1), null);
  assert.deepEqual(compare(text.length * 2), []);
});

for (const part of ["input", "rule", "version", "mode", "scope", "read"]) {
  test(`mask reuse separates each ${part}`, () => {
    const read = {};
    let calls = 0;
    const rule = () => String(++calls);
    const otherRule = () => String(++calls);
    const key = { input: "same 42", rule, version: 1, mode: "memory-comparison", scope: "one", read };
    const other = { input: "same 43", rule: otherRule, version: 2, mode: "hosted-v1", scope: "two", read: {} };
    const apply = ({ input, rule, version, mode, scope, read }) =>
      maskResultsFor(read).apply(input, rule, version, mode, scope);
    assert.equal(apply(key), "1");
    assert.equal(apply({ ...key, [part]: other[part] }), "2");
    assert.equal(apply(key), "1");
  });
}

test("a full mask cache computes every miss without evicting or aliasing entries", () => {
  const memo = maskResultsFor({});
  let calls = 0;
  const rule = () => String(++calls);
  const apply = input => memo.apply(input, rule, 1, "memory-comparison", "one");
  const long = "a".repeat(4097);
  assert.equal(apply(long), "1");
  assert.equal(apply(long), "2");
  for (let i = 0; i < 128; i++) assert.equal(apply(String(i)), String(i + 3));
  assert.equal(apply("127"), "130");
  assert.equal(apply("overflow"), "131");
  assert.equal(apply("overflow"), "132");
  assert.equal(apply("0"), "3");
});
