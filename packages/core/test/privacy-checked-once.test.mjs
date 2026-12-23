import assert from "node:assert/strict";
import test from "node:test";
import { prepareTrustedRowMatchFact, prepareTrustedRowMatcher } from "../src/privacy/fact-match.mjs";

// An account that forgot much compares one text with every fact. Neither the text nor a fact that cannot change is
// checked again for each comparison.

const owner = "owner", keyId = "key";
const hex = n => n.toString(16).padStart(64, "0");
const shingles = (from, to) => Array.from({ length: to - from }, (_, n) => hex(from + n));
const digest = n => ({ alg: "hmac", value: hex(n), pipeline: "core", redactionVersion: 1, keyId });
const fact = (n, list) => prepareTrustedRowMatchFact({ fact: {
  owner, namespace: null, kind: "text", mode: "full", origin: "forget", actionId: `forget-${n}`,
  text: { digests: [digest(1_000_000 + n)], shingles: list, keyId },
} });
const matcher = list => prepareTrustedRowMatcher(
  { type: "raw", scope: { owner, namespace: null }, digests: [digest(1)], keyId, shingles: list }, {});

/** The list, and how often one of its items was read. */
function counted(list) {
  const reads = { items: 0 };
  return { reads, list: new Proxy(list, { get(target, name) {
    if (typeof name === "string" && /^\d+$/u.test(name)) reads.items++;
    return target[name];
  } }) };
}

test("one text is read once, however many facts it is compared with", () => {
  const { reads, list } = counted(Object.freeze(shingles(0, 1_000)));
  const matches = matcher(list);
  assert.equal(matches(fact(0, Object.freeze(shingles(5_000, 5_100)))), false);
  const once = reads.items;
  assert.ok(once >= 1_000);
  for (let n = 1; n < 50; n++) assert.equal(matches(fact(n, Object.freeze(shingles(5_000 + n, 5_100 + n)))), false);
  assert.equal(reads.items, once);
});

test("a fact is read once, however many texts are compared with it", () => {
  const { reads, list } = counted(Object.freeze(shingles(0, 100)));
  const forgotten = fact(0, list);
  // Each text is shorter than the fact, so counting what they share does not read the fact again.
  assert.equal(matcher(Object.freeze(shingles(500, 550)))(forgotten), false);
  const once = reads.items;
  assert.ok(once >= 100);
  for (let n = 1; n < 50; n++) assert.equal(matcher(Object.freeze(shingles(500 + n, 550 + n)))(forgotten), false);
  assert.equal(reads.items, once);
});

test("frozen and other lists get the same answer, the first time and later", () => {
  const lists = {
    "the whole fact": [shingles(0, 100), true], "just enough of the fact": [shingles(40, 100), true], "one less": [shingles(41, 100), false],
    "the fact inside a longer text": [shingles(0, 1_000), true], "another text": [shingles(500, 600), false], "nothing": [[], false],
    "a list with something else in it": [[...shingles(0, 100), "not hex"], "ineligible"],
    "a list with a number in it": [[...shingles(0, 100), 7], "ineligible"], "no list": [null, "ineligible"],
  };
  for (const [name, [list, expected]] of Object.entries(lists)) {
    for (const freeze of [false, true]) {
      const forgotten = fact(0, freeze ? Object.freeze(shingles(0, 100)) : shingles(0, 100));
      const matches = matcher(freeze && list ? Object.freeze([...list]) : list);
      for (let time = 1; time <= 3; time++) assert.equal(matches(forgotten), expected, `${name}, frozen: ${freeze}, time ${time}`);
    }
  }
  const broken = fact(0, Object.freeze([...shingles(0, 100), "NOT HEX"]));
  for (let time = 1; time <= 3; time++) assert.equal(matcher(Object.freeze(shingles(0, 100)))(broken), "ineligible");
});

test("a fact that lists a shingle twice counts it twice", () => {
  // Nine different ones and one of them 91 times: a text with only that one shares 91 of 100.
  const repeated = Object.freeze([...shingles(0, 9), ...Array(91).fill(hex(9))]);
  for (const list of [[hex(9)], Object.freeze([hex(9)])]) {
    for (let time = 1; time <= 2; time++) assert.equal(matcher(list)(fact(0, repeated)), true);
  }
});

test("a list that can still change is checked every time", () => {
  const text = shingles(500, 600), forgotten = fact(0, Object.freeze(shingles(0, 100))), matches = matcher(text);
  assert.equal(matches(forgotten), false);
  text.splice(0, text.length, ...shingles(0, 100));
  assert.equal(matches(forgotten), true);
  text[3] = "not hex";
  assert.equal(matches(forgotten), "ineligible");
});

test("the digests of a row are checked once, however many facts it is compared with", () => {
  for (const [value, expected] of [[hex(1), false], ["not hex", "ineligible"]]) {
    const { reads, list } = counted([{ ...digest(1), value }]);
    const matches = prepareTrustedRowMatcher({ type: "raw", scope: { owner, namespace: null }, digests: list }, { rowShingles: false });
    assert.equal(matches(fact(0, null)), expected);
    const once = reads.items;
    assert.equal(matches(fact(1, null)), expected);
    // What is left is comparing the one digest with the one of the fact.
    const compared = reads.items - once;
    assert.ok(once > compared, `${once} reads for the first fact and ${compared} for the second`);
    for (let n = 2; n < 50; n++) assert.equal(matches(fact(n, null)), expected);
    assert.equal(reads.items, once + 49 * compared);
  }
});

test("a row that cannot be compared stays that way for every fact", () => {
  const matches = prepareTrustedRowMatcher({ type: "raw", scope: { owner, namespace: null }, digests: [] }, { rowShingles: false });
  for (let n = 0; n < 3; n++) assert.equal(matches(fact(n, null)), "ineligible");
});
