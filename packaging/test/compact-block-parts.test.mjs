import assert from "node:assert/strict";
import { test } from "node:test";
import { compactBlockParts, formatBlock } from "../core-local/wire-tools.mjs";
import { get_encoding } from "../core-local/vendor/tiktoken/tiktoken.cjs";

const step = 512;
const recent = ["\u9fa6", "\u9fff", "\u{31350}", "\u{2ebf0}", "\u{1c89}", "\u{105c0}"];
const separators = ' ,.!?"\\、。，';
const mixed = [
  "A9Z123星空，。 、e\u0301 é🙂 it's we'll   \n\n\t end",
  JSON.stringify({ body: 'a"b\n星空 é\\' }),
  ...recent.map(c => `A ${c} ${c}，${c}。${c}!${c}`),
].join(" ");

test("fine cuts preserve exact counts and text across word and escape boundaries", t => {
  const encoding = get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  function check(text) {
    const parts = [...compactBlockParts(text)];
    assert.equal(parts.join(""), text);
    assert.equal(parts.reduce((sum, part) => sum + count(part), 0), count(text));
    let i = 0;
    for (const part of parts.slice(0, -1)) {
      i += part.length;
      if (text.slice(i - 6, i + 2) === '{"date":') continue;
      assert.ok(part.length >= step);
      assert.match(text[i - 1], /[A-Za-z\u4e00-\u9fa5]/);
      assert.ok(separators.includes(text[i]));
    }
    return parts;
  }
  for (const suffix of ["it's", "we'll", "he's", "can't"]) {
    const prefix = suffix.indexOf("'");
    check(" ".repeat(step - prefix) + suffix + " " + mixed);
  }
  for (const c of separators) for (const letter of "AaZz一龥") {
    const left = "7".repeat(step - 1) + letter;
    assert.equal(check(left + c + mixed)[0], left);
  }
  for (let i = 0; i < mixed.length; i++) check(" ".repeat(step - i) + mixed.repeat(6));
  const block = formatBlock({ items: [mixed.repeat(10), mixed, ""].map(body => ({ date: null, body })) });
  const parts = check(block);
  assert.equal(parts.filter(part => part.endsWith('{"date')).length, 3);
  assert.deepEqual(check(""), [""]);
  assert.deepEqual(check("7".repeat(3000)), ["7".repeat(3000)]);
});

test("fixed UTF-16 cut positions exclude letters outside the stable ranges", () => {
  const text = "x".repeat(511) + recent.map(c => c + " " + c + "，").join("") + "A " +
    "y".repeat(510) + "\u1c89!龥。" + "z".repeat(511) + "，tail";
  let end = 0;
  assert.deepEqual([...compactBlockParts(text)].slice(0, -1).map(part => end += part.length), [542, 1056, 1568]);
});
