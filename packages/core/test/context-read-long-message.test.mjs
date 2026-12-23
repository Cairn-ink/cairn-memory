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
    contextReadCounter: { count(text) { counted += text.length; time += text.length / unitsPerMs; return tokens(text); } }, contextReadFormat: format });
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

test("the excerpt of a long message is where most words of the question are", async () => {
  const common = "天氣很好。".repeat(400), fact = "天氣預報說颱風星期三登陸花蓮。";
  for (const text of [common + fact, fact + common, common + fact + common]) {
    const { items } = await read("天氣預報說颱風哪一天登陸花蓮？", [text]);
    assert.equal(items.length, 1);
    assert.ok(items[0].body.includes(fact), String(text.indexOf(fact)));
    assert.ok(text.includes(items[0].body));
    assert.ok(tokens(items[0].body) <= 200);
  }
});

test("with one word to find, the excerpt is where it comes most often", async () => {
  const apart = ("The ferry left. " + "The harbor was quiet that day. ".repeat(12)).repeat(40), row = "ferry times: " + "ferry, ".repeat(30);
  for (const text of [apart + row, row + apart, apart + row + apart]) {
    const [item] = (await read("ferry", [text])).items;
    assert.ok(item.body.split("ferry").length > 30, item.body);
  }
});

test("a word is not lost where plain text meets a table, or behind a row of emoji", async () => {
  // Both words fit in one excerpt only from the first character on.
  const [table] = (await read("harbor ferry", ["Harbor. " + "The boat was late. ".repeat(39) + "Ferry 1: 09:15\n".repeat(30)])).items;
  assert.match(table.body, /^Harbor.*Ferry 1/su);
  assert.ok(tokens(table.body) <= 200);
  // Every excerpt that starts before the first match ends before it too.
  const [emoji] = (await read("ferry", [" ".repeat(45) + "🦉".repeat(90) + "ferry ".repeat(20) + "north ".repeat(150)])).items;
  assert.match(emoji.body, /^ferry ferry/u);
});

test("matches at the end of a long message do not make Cairn count all of it", async () => {
  const { items, counted } = await read("ferry", ["international ".repeat(1400) + "ferry ".repeat(20)]);
  assert.match(items[0].body, /ferry $/u);
  assert.ok(counted < 5000, String(counted));
});

test("a message with few matches is cut as before: the exact best of all windows", async () => {
  let state = 73195;
  const pick = list => list[((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % list.length];
  const terms = new Set(["harbor", "ferry", "cedar"]);
  for (let i = 0; i < 24; i++) {
    const text = Array.from({ length: 500 }, (_, at) => at % 40 === 7 ? pick([...terms]) : pick(["a", "north", "of", "stone"])).join(" ");
    const starts = new Set([0]);
    for (const { 0: word, index } of text.matchAll(/[a-z]+/gu)) {
      if (terms.has(word)) for (const start of [Math.max(0, index - 160), index]) starts.add(start);
    }
    assert.ok(starts.size <= 32);
    let best;
    for (const start of starts) {
      let end = Math.min(text.length, start + 1600);
      while (tokens(text.slice(start, end)) > 200) end--;
      const found = tokenizeT1(text.slice(start, end)).filter(term => terms.has(term));
      const score = new Set(found).size * 10000 + found.length;
      if (!best || score > best.score || (score === best.score && start < best.start)) best = { start, end, score };
    }
    const { items } = await read("harbor ferry cedar", [text]);
    assert.deepEqual(items.map(item => item.body), [text.slice(best.start, best.end)]);
  }
});
