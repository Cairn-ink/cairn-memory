import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createMemoryService } from "../../src/service/index.mjs";

const start = Date.UTC(2026, 0, 1);
export const clock = {
  nowMs: () => start, monotonicMs: () => performance.now(),
  sha256Hex: text => createHash("sha256").update(text).digest("hex"),
  hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex"),
};
export const features = { rawArchive: true, contextRead: true, documentCards: true, supersession: true, conflictEdges: true };

const asked = { kind: "mcp", client: null, sessionId: null };
const page = { cursor: null, limit: 20 };

// What a person says, what version 1 of the mask rules stored for it, and what is stored now.
const sentences = [
  { name: "a date in brackets", said: "The rent is 19,500 a month (2026-12-24 update).", before: "The rent is 19,500 a month [REDACTED] update).",
    now: "The rent is 19,500 a month (2026-12-24 update).", changed: "The rent is 19,500 a month (2026-12-26 update).", mark: "2026-12-24", query: "rent" },
  { name: "a Chinese date in brackets", said: "下週三（2026-12-30）下午三點看牙醫。", before: "下週三[REDACTED]下午三點看牙醫。",
    now: "下週三(2026-12-30)下午三點看牙醫。", changed: "下週三(2027-01-06)下午三點看牙醫。", mark: "2026-12-30", query: "看牙醫" },
];

/**
 * A memory that was stored under version 1 of the mask rules, and the same sentence under version 2.
 * @param {{ test: Function, options?: object, shingles?: boolean, open: (t: object) => Promise<{ storage: object, scope: object }> }} suite
 *   `shingles`: the store can also withhold a sentence that is almost the forgotten one.
 */
export function maskVersionCases({ test, options = {}, shingles = false, open }) {
  async function fixture(t) {
    const { storage, scope } = await open(t);
    let now = clock.nowMs(), turns = 0, extracted = null;
    const service = createMemoryService({
      storage, clock: { ...clock, nowMs: () => now += 1000 }, config: { explicitWindowFence: { enabled: false } },
      gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
      contextReadCounter: { count: text => text.length }, contextReadFormat: ({ items }) => JSON.stringify(items),
      model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1, async call(method, { input }) {
        assert.equal(method, "extract");
        return { items: input.messages.map(({ index, content }) => ({ content: extracted ?? content, kind: "fact", confidence: 0.9, sourceIndices: [index] })) };
      } },
      // Every sentence is far from the others, so only the same words can match.
      embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(text => {
        const vector = new Float32Array(1536);
        vector[Number.parseInt(clock.sha256Hex(text).slice(0, 6), 16) % 1536] = 1;
        return vector;
      }) },
    });
    return {
      service, scope,
      ask: text => service.save(scope, text, asked, "fact"),
      async stored(text) {
        const result = await service.save(scope, text, asked, "fact");
        assert.equal(result.status, "saved");
        assert.equal(result.item.text, text);
        return result.item;
      },
      forget: async id => assert.equal((await service.forget(scope, id, asked)).status, "forgotten"),
      memories: async query => (await service.recall(scope, query, { ...page, mode: "search" })).items.map(({ text }) => text).sort(),
      context: async query => JSON.stringify(await service.readContext({ owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] },
        { query, types: ["memory"], intent: "current", semantic: false, representation: "representation-v2" })),
      hear: contents => service.importRawMessages(scope, [{ client: "client", sessionId: "earlier",
        messages: contents.map((content, index) => ({ id: `heard-${index}`, role: "user", content, occurredAtMs: clock.nowMs() })) }]),
      conversations: async () => (await service.listRawMessages(scope, page)).items.map(({ content }) => content),
      async talk(content, memory = null) {
        extracted = memory;
        const key = { client: "client", sessionId: "session", eventId: `event-${++turns}` };
        assert.deepEqual(await service.enqueueCapture(scope, { ...key, messages: [{ id: `message-${turns}`, role: "user", content, occurredAtMs: now }] }),
          { status: "accepted" });
        return service.runCapture(scope, key);
      },
    };
  }

  for (const { name, said, before, now, changed, mark, query } of sentences) {
    const check = (what, run) => test(`${name}: ${what}`, options, run);

    check("it is stored as it was said, from a request and from a conversation", async t => {
      const f = await fixture(t);
      assert.equal((await f.ask(said)).item.text, now);
      await f.talk(changed);
      assert.deepEqual(await f.memories(query), [now, changed].sort());
    });

    check("forgetting what version 1 stored hides the sentence in the conversations", async t => {
      const f = await fixture(t);
      await f.hear([said, "The kiln is warm."]);
      assert.equal((await f.conversations()).length, 2);
      const old = await f.stored(before);
      await f.forget(old.id);
      assert.deepEqual(await f.memories(query), []);
      assert.deepEqual(await f.conversations(), ["The kiln is warm."]);
    });

    check("after forgetting what version 1 stored, a request saves the sentence", async t => {
      const f = await fixture(t);
      const old = await f.stored(before);
      await f.forget(old.id);
      const again = await f.ask(said);
      assert.equal(again.status, "saved");
      assert.equal(again.item.text, now);
      assert.deepEqual(await f.memories(query), [now]);
      assert.ok((await f.context(query)).includes(now));
    });

    check("after forgetting what version 1 stored, a conversation does not bring it back", async t => {
      const f = await fixture(t);
      const old = await f.stored(before);
      await f.forget(old.id);
      await f.talk(said);
      await f.talk("The model puts this in its own words.", said);
      assert.deepEqual(await f.memories(query), []);
      await f.talk("It can still learn something else.", "The kiln is warm.");
      assert.deepEqual(await f.memories("kiln"), ["The kiln is warm."]);
    });

    check("forgotten as it is stored now, neither a request nor a conversation brings it back", async t => {
      const f = await fixture(t);
      await f.hear([said, changed]);
      const saved = await f.ask(said);
      await f.forget(saved.item.id);
      assert.ok((await f.conversations()).every(text => !text.includes(mark)));
      if (!shingles) assert.deepEqual(await f.conversations(), [changed]);
      assert.equal((await f.ask(said)).status, "suppressed");
      await f.talk(said);
      await f.talk("The model puts this in its own words.", said);
      assert.deepEqual(await f.memories(query), []);
      assert.ok((await f.conversations()).every(text => !text.includes(mark)));
    });

    check("what version 1 stored can be corrected to the whole sentence", async t => {
      const f = await fixture(t);
      const old = await f.stored(before);
      const corrected = await f.service.correct(f.scope, old.id, old.revision, said, asked);
      assert.equal(corrected.status, "saved");
      assert.deepEqual(await f.memories(query), [now]);
      assert.ok((await f.context(query)).includes(now));
    });

    check("after forgetting what version 1 stored, another memory can be corrected to the sentence", async t => {
      const f = await fixture(t);
      const old = await f.stored(before);
      await f.forget(old.id);
      const other = await f.stored("The kiln is warm.");
      assert.equal((await f.service.correct(f.scope, other.id, other.revision, said, asked)).status, "saved");
      assert.deepEqual(await f.memories(query), [now]);
    });
  }

  const phone = "診間電話是 (02) 2345-6789 (2026-12-24 更新)。";
  test("a phone number is masked and stays forgotten", options, async t => {
    const f = await fixture(t);
    await f.hear([phone, `早安。${phone}謝謝你。`, "The kiln is warm."]);
    const saved = await f.ask(phone);
    assert.equal(saved.item.text, "診間電話是 [REDACTED] (2026-12-24 更新)。");
    await f.forget(saved.item.id);
    assert.deepEqual(await f.conversations(), ["The kiln is warm."]);
    assert.equal((await f.ask(phone)).status, "suppressed");
    await f.talk("The model puts this in its own words.", phone);
    assert.deepEqual(await f.memories("診間電話"), []);
  });
}
