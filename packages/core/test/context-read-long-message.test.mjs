import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenizeT1 } from "../src/retrieval/tokenize.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { format, input, readSet } from "./helpers/context-read-compact.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

// A rough stand-in for a real tokenizer: one token for a Chinese character, a word, a digit or a mark, three for an emoji.
const tokens = text => (text.match(/\p{Script=Han}|(?:(?!\p{Script=Han})\p{L})+|[^\s\p{L}]/gu) ?? []).length +
  2 * (text.match(/\p{Extended_Pictographic}/gu) ?? []).length;

/** Reads the dated format over the given messages. A token count can take time on the clock, by the length of its text. */
async function read(query, messages, unitsPerMs = Infinity) {
  const { storage, deps } = serviceFake({ rows: [], recall: true, semantic: true });
  Object.assign(storage.capabilities, { contextRead: true, contextRawRead: true, inspect: true });
  storage.inspect = { identity() {}, item() {}, list() {} };
  let time = 0, counted = 0;
  storage.contextRead = {
    maintenanceAvailable: true,
    async identity() { return { storeId: "fixture", cursorKey: new TextEncoder().encode("fixture signing material") }; },
    async observeIndex() {
      return { indexState: "current", ready: true, byType: { memory: { eligible: 0, indexed: 0 } },
        maintenance: { available: true, state: "ready", buildState: "ready", reason: null, progress: null } };
    },
    async lexical() { return { matched: 0, rows: [] }; },
    async snapshotState() { return [{ memory: 1 }]; },
    async evidence() { return []; },
    raw: {
      async search() {
        return { coverage: "included", turns: messages.map((text, i) => ({ scope, conversationId: "trip", messageId: "note" + i,
          role: "user", occurredAtMs: i + 1, ranges: [{ start: 0, text }], witness: "visible" })) };
      },
      async revalidate() { return true; },
    },
  };
  const service = createMemoryService({ ...deps, storage, clock: { ...deps.clock, nowMs: () => 1, monotonicMs: () => time },
    contextReadCounter: { count(text) {
      assert.ok(text.isWellFormed());
      counted += text.length;
      time += text.length / unitsPerMs;
      return tokens(text);
    } }, contextReadFormat: format });
  const { assembly, diagnostics } = await service.readContext(readSet, { ...input, query, raw: true, semantic: false,
    representation: "representation-v2-dated" });
  return { items: assembly.items, raw: diagnostics.coverage.raw, time, counted };
}

test("long Chinese messages that repeat the words of a question are read within the time limit", async () => {
  const message = i => "第" + i + "段。" + "今天的天氣很好，適合出門走走。".repeat(300);
  const { items, raw, time } = await read("今天的天氣好嗎？", Array.from({ length: 6 }, (_, i) => message(i)), 5000);
  assert.equal(raw, "included");
  assert.ok(items.length > 0);
  for (const { body } of items) assert.match(body, /天氣/u);
  assert.ok(time < 500, String(time));
});

/** How many different words of the question a text holds, and how often. @param {string} query @param {string} body */
function found(query, body) {
  const terms = new Set(tokenizeT1(query)), held = tokenizeT1(body).filter(term => terms.has(term));
  return { words: new Set(held).size, matches: held.length };
}

/** The best excerpt a slow search finds: it measures the text from each match on, and from 160 characters before it.
 * It counts 1,600 characters from each of these starts first, so it reads at least `reads` in all. */
function exact(query, text) {
  const terms = new Set(tokenizeT1(query)), starts = new Set([0]);
  for (const { 0: word, index } of text.matchAll(/\p{Script=Han}|[\p{L}\p{N}]+/gu)) {
    const probe = /\p{Script=Han}/u.test(word) ? text.slice(index, index + 4) : word;
    if (tokenizeT1(probe).some(term => terms.has(term))) for (const start of [Math.max(0, index - 160), index]) starts.add(start);
  }
  let best;
  for (let start of starts) {
    if (/[\uDC00-\uDFFF]/u.test(text[start])) start++;
    let end = start, over = Math.min(text.length, start + 1600) + 1;
    while (over - end > 1) {
      const middle = (end + over) >> 1;
      if (tokens(text.slice(start, middle)) <= 200) end = middle;
      else over = middle;
    }
    if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const body = text.slice(start, end), { words, matches } = found(query, body), score = words * 10000 + matches;
    if (!best || score > best.score || (score === best.score && start < best.start)) best = { start, body, score, words, matches };
  }
  const reads = [...starts].reduce((sum, start) => sum + Math.min(1600, text.length - start), 0);
  return { ...best, starts: starts.size, reads };
}

/** @param {number} state */
const picker = state => list => list[((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % list.length];

test("one place with all words of the question wins over many places with one of them", async () => {
  const often = "天氣，".repeat(400), other = "我們去港口看船。".repeat(60), fact = "天氣預報說颱風星期三登陸花蓮。";
  for (const text of [often + other + fact, fact + other + often, often + other + fact + other + often]) {
    const { items } = await read("天氣預報說颱風哪一天登陸花蓮？", [text]);
    assert.equal(items.length, 1);
    assert.ok(items[0].body.includes(fact), String(text.indexOf(fact)));
    assert.ok(text.includes(items[0].body));
    assert.ok(tokens(items[0].body) <= 200);
  }
});

test("with one word to find, the excerpt is where it comes most often, with some of the text before it", async () => {
  const apart = ("The ferry left. " + "The harbor was quiet that day. ".repeat(12)).repeat(40);
  const row = "These are the hours of departure for this week and the next one: " + "ferry, ".repeat(30);
  for (const text of [apart + row, row + apart, apart + row + apart]) {
    const [item] = (await read("ferry", [text])).items;
    assert.ok(found("ferry", item.body).matches >= 30, item.body);
    assert.match(item.body, /These are the hours of departure/u);
  }
});

test("a message that fits is given whole", async () => {
  // Words this long are cut by the short steps, so the estimate says that the message does not fit.
  const text = "Notes of the day. " + ("a".repeat(60) + " ").repeat(17) + "🦉".repeat(52) + " ferry".repeat(20);
  assert.ok(tokens(text) <= 200);
  assert.deepEqual((await read("ferry", [text])).items.map(item => item.body), [text]);
});

test("a message without any whole word of the question gives its beginning", async () => {
  const [item] = (await read("ferr", ["Monday: " + "ferryboat港 leaves early. ".repeat(80)])).items;
  assert.match(item.body, /^Monday: ferryboat港 leaves early\./u);
});

test("the excerpt of a message with many matches holds as much as the best one", async () => {
  const boat = "The boat was late. ", table = "Harbor. " + boat.repeat(39) + "Ferry 1: 09:15\n".repeat(30);
  const ships = "船舶".repeat(100), long = ("a".repeat(60) + " ").repeat(20);
  /** @type {[string, string][]} */
  const texts = [
    // Both words fit in one excerpt only from the first character on.
    ["harbor ferry", table],
    // The same two words come many times just too far from each other before that.
    ["harbor ferry", ("Harbor. " + boat.repeat(40) + "Ferry. " + boat.repeat(40)).repeat(8) + table],
    // The same again, but here the estimate is too high for the only place that fits, and right for the others.
    ["harbor ferry", ("Harbor " + ships + " Ferry " + ships + " ").repeat(20) + "Harbor " + long + "🦉".repeat(57) + " Ferry. " + boat.repeat(40)],
    // The best place is next to text that needs many tokens.
    ["ferry", "ferry " + boat.repeat(35) + "The " + "船舶".repeat(80) + "ferry ".repeat(25) + "north ".repeat(150)],
    ["ferry", " ".repeat(45) + "🦉".repeat(66) + "ferry ".repeat(20) + "north ".repeat(150)],
  ];
  const pick = picker(52417), many = (text, ...times) => text.repeat(pick(times));
  const words = ["harbor", "ferry", "港口", "航線", "記憶", "保存"];
  while (texts.length < 64) {
    const query = [pick(words), pick(words), pick(words)].join(" ");
    const text = Array.from({ length: pick([4, 8, 12]) }, () => pick([many(boat, 3, 20, 45), many("船舶", 10, 90), many("🦉", 5, 60),
      many("09:15 | 0x7f3a | north/7?x=31\n", 2, 15), " ".repeat(pick([1, 150])), many("我們去看船，回來再說。", 4, 20), many("international ", 10, 80)]) +
      " " + many(pick(words) + " ", 1, 2, 3, 25)).join("");
    if (exact(query, text).starts > 32) texts.push([query, text]);
  }
  let share = 0;
  for (const [query, text] of texts) {
    const best = exact(query, text), [item] = (await read(query, [text])).items, { words, matches } = found(query, item.body);
    assert.ok(text.includes(item.body) && tokens(item.body) <= 200);
    assert.equal(words, best.words, query + ": " + text);
    assert.ok(matches >= 0.6 * best.matches, `${matches} of ${best.matches}, ${query}: ${text}`);
    share += matches / best.matches / texts.length;
  }
  assert.ok(share > 0.998, String(share));
});

test("matches at the end of a long message do not make Cairn count all of it", async () => {
  const text = "international ".repeat(1400) + "ferry ".repeat(20);
  const { items, counted } = await read("ferry", [text]);
  assert.match(items[0].body, /ferry $/u);
  assert.ok(counted < text.length / 2, String(counted));
  // That search sees a Chinese word behind a Latin one as one word, so it finds few places here.
  const mixed = "international ".repeat(120) + "Cairn的記憶會保存在本機。".repeat(1200) + "international ".repeat(14) + "記憶。 ".repeat(16);
  assert.ok((await read("記憶", [mixed])).counted < mixed.length / 2);
});

test("where every place is as good as the next, Cairn measures one", async () => {
  const text = "天".repeat(3000);
  const { items, counted } = await read("天天", [text]);
  assert.match(items[0].body, /^天{200}$/u);
  // Its steps are 3,000 characters. The rest is one window, and the excerpt when the answer is put together.
  assert.ok(counted < 8000, String(counted));
});

test("Chinese that follows other letters directly is one word for the slow search, so no excerpt starts in there", async () => {
  const text = "international ".repeat(120) + "天天 ".repeat(20) + "international ".repeat(120) + "Cairn" + "天".repeat(5000);
  assert.deepEqual((await read("天天", [text])).items.map(item => item.body), [exact("天天", text).body]);
});

test("no message costs more than with the slow search", async () => {
  const pick = picker(20411), rows = [];
  while (rows.length < 40) {
    const word = pick(["stone ", "of ", "international ", "船"]), gaps = [pick([2, 9, 12, 20]), pick([3, 11, 14, 23])];
    const text = word.repeat(pick([1, 11, 30])) + Array.from({ length: pick([17, 18, 20, 40]) }, () =>
      pick(["harbor ", "ferry ", "ferry "]) + word.repeat(pick(gaps))).join("") + word.repeat(pick([3, 15, 60]));
    const { starts, reads } = exact("harbor ferry", text);
    // The excerpt is counted a few more times when the answer is put together.
    if (starts > 32 && reads > 2 * text.length + 1600 * 13) rows.push([reads, (await read("harbor ferry", [text])).counted, text]);
  }
  for (const [reads, counted, text] of rows) assert.ok(counted <= reads + 2000, `${counted} of ${reads}: ${text}`);
});

test("a message with few matches, or few for its length, is cut as before: the exact best of all windows", async () => {
  const pick = picker(73195), terms = ["harbor", "ferry", "cedar"];
  const texts = Array.from({ length: 24 }, () =>
    Array.from({ length: 500 }, (_, at) => at % 40 === 7 ? pick(terms) : pick(["a", "north", "of", "stone"])).join(" "));
  // Also where that search counts a word that the end of its excerpt, after 1,600 characters, cuts out of a longer one.
  texts.push("ferry ".repeat(3) + "international ".repeat(112) + "morning harboring " + "international ".repeat(100) + "ferry ".repeat(4));
  // The same with more matches, in a text so long that this search has less to read than a look at the whole text.
  texts.push("ferry ".repeat(10) + "international ".repeat(109) + "morning harboring " + "international ".repeat(3000) + "ferry ".repeat(12));
  for (const text of texts) {
    const { starts, reads, body } = exact("harbor ferry cedar", text);
    assert.ok(starts <= 32 || reads < text.length);
    assert.deepEqual((await read("harbor ferry cedar", [text])).items.map(item => item.body), [body]);
  }
});
