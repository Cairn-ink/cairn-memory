import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { allDigests, factIncarnationBody } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";

const sentence = "The original documents are kept in a wooden cabinet.";
const messages = [
  { id: "target", role: "user", occurredAtMs: 10, content: sentence + "\nInventory includes spare workshop supplies." },
  { id: "control", role: "user", occurredAtMs: 1000, content: "A red lantern hangs above the cellar stairs." },
];
const items = [
  { content: "Archive records sit in a timber cupboard.", sourceIndices: [0] },
  { content: "Archive inventory tracks workshop stock.", sourceIndices: [0] },
  { content: "Archive stairway lighting comes from a crimson lantern.", sourceIndices: [1] },
  { content: "Archive storage and cellar lighting were recorded together.", sourceIndices: [0, 1] },
];
const event = { client: "capture", sessionId: "session", eventId: "event" };
const page = { cursor: null, limit: 20 };
const clock = {
  nowMs: Date.now,
  monotonicMs: () => performance.now(),
  sha256Hex: text => createHash("sha256").update(text).digest("hex"),
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex"),
};
const tokens = { countTokens: text => Math.ceil(text.length / 4) };

async function capture(open, t) {
  const scope = { owner: randomUUID(), namespace: null };
  const { storage, dimensions = 4 } = await open(t, scope.owner);
  const readSet = { owner: scope.owner, namespaces: [null] };
  const contextSet = { ...readSet, accessGenerations: [0] };
  const query = "archive";
  const search = { query, types: ["memory"], intent: "current" };
  const direction = new Float32Array(dimensions);
  direction[0] = 1;
  let extractions = 0;
  const service = createMemoryService({
    storage, clock, tokens, config: {}, gate: { async assertOpen() {} },
    contextReadCounter: { count: tokens.countTokens },
    contextReadFormat: value => JSON.stringify(value),
    model: {
      model: "fixture", contextWindow: 32_768, ...tokens,
      async call(method, { input }) {
        assert.equal(method, "extract");
        assert.deepEqual(input.messages.map(({ content }) => content), messages.map(({ content }) => content));
        extractions++;
        return { items: items.map(item => ({ ...item, kind: "fact", confidence: 0.9 })) };
      },
    },
    embedder: {
      model: "fixture", dimensions,
      async embed(texts) {
        return texts.map(() => direction.slice());
      },
    },
  });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const exported = async () => (await service.exportMemories(scope, page)).items;
  const rawIds = async () => (await read(tx => storage.raw.listRaw(tx, readSet, page))).items.map(row => row.messageId);
  const removeRaw = () => write(tx => storage.raw.deleteConversation(tx, scope, event));

  assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.equal(extractions, 1);
  assert.deepEqual((await rawIds()).sort(), ["control", "target"]);

  const rows = await exported();
  assert.equal(rows.length, items.length);
  const ids = await Promise.all(items.map(async ({ content, sourceIndices }) => {
    const id = rows.find(({ text }) => text === content)?.id;
    assert.ok(id, "missing memory from extraction");
    const result = await service.read(scope, { type: "memory", id });
    assert.equal(result.status, "found");
    assert.deepEqual(result.receipts.map(({ client, sessionId, messageId }) => [client, sessionId, messageId]).sort(),
      sourceIndices.map(index => [event.client, event.sessionId, messages[index].id]).sort());
    return id;
  }));

  async function visibility(expected) {
    const assertIds = (actual, path) => assert.deepEqual(actual.sort(), [...expected].sort(), path);
    assertIds((await exported()).map(({ id }) => id), "export");
    assertIds((await service.recall(scope, query, { ...page, mode: "search" })).items.map(({ id }) => id), "recall");
    assertIds((await service.find(scope, query, { kinds: ["memory"], limit: page.limit })).memories.map(({ id }) => id), "find");
    for (const id of ids) {
      assert.equal((await service.read(scope, { type: "memory", id })).status,
        expected.includes(id) ? "found" : "not_found", "read by ID");
    }
    const candidates = await read(tx => storage.lexical.lexical(tx, readSet, query, page.limit, {}));
    assertIds(candidates.rows.map(({ ref }) => ref.id), "lexical candidates");
    if (storage.capabilities.semanticRetrieval) {
      const result = await read(tx => storage.vector.vector(tx, readSet, direction, "fixture", page.limit));
      assertIds(result.rows.map(({ ref }) => ref.id), "vector candidates");
    }
    if (storage.capabilities.contextRead) {
      const result = await service.readContext(contextSet, search);
      assertIds(result.assembly.items.map(({ ref }) => ref.id), "Context Read");
    }
    if (storage.capabilities.inspect) {
      const result = await service.inspect(scope, {});
      assertIds(result.memories.map(({ id }) => id), "Inspect list");
      for (const id of ids.filter(id => !expected.includes(id))) {
        await assert.rejects(service.inspect(scope, { memoryId: id }), { code: "memory_not_found" });
      }
    }
  }

  async function record(fact, purge = false) {
    fact = { ...scope, actionId: "fixture-forget", ...fact };
    const incarnation = clock.sha256Hex(factIncarnationBody(fact));
    return write(async tx => {
      const stored = await storage.suppressions.writeFact(tx, fact, incarnation, { rawPurgeFollows: purge });
      if (purge) return storage.raw.purgeWithheld(tx, scope, [{ fact, incarnation, ...stored }]);
    });
  }

  const recordText = async (content, origin, purge) => record({
    kind: "text", origin, mode: "exact", text: { digests: await allDigests(content), keyId: null },
  }, purge);

  await visibility(ids);
  return { ids, control: [ids[2]], scope, service, visibility, rawIds, removeRaw, record, recordText };
}

export function forgottenSourceTests(test, open, options = {}) {
  test("an exact Raw purge hides every memory citing the purged message", options, async t => {
    const f = await capture(open, t);
    const counts = await f.recordText(messages[0].content, "forget", true);
    assert.equal(counts.rawDeleted, 1);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  test("service forget hides sibling memories from the same message", options, async t => {
    const f = await capture(open, t);
    assert.equal((await f.service.forget(f.scope, f.ids[0], { kind: "mcp", client: null, sessionId: null })).status, "forgotten");
    await f.visibility(f.control);
  });

  test("Raw-only deletion preserves memories and mixed receipts", options, async t => {
    const f = await capture(open, t);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    assert.deepEqual(await f.rawIds(), []);
    await f.visibility(f.ids);
  });

  test("memory forget denies its receipt addresses after Raw-only deletion", options, async t => {
    const f = await capture(open, t);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    await f.visibility(f.ids);
    assert.equal((await f.service.forget(f.scope, f.ids[0], { kind: "mcp", client: null, sessionId: null })).status, "forgotten");
    await f.visibility(f.control);
  });

  test("an edit-origin text fact leaves cited memories visible", options, async t => {
    const f = await capture(open, t);
    await f.recordText(messages[0].content, "edit");
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.ids);
  });

  test("forgetting a sentence hides the cited turn and memories without purging the turn", options, async t => {
    const f = await capture(open, t);
    const counts = await f.recordText(sentence, "forget", true);
    assert.equal(counts.rawDeleted, 0);
    assert.equal(counts.ledgerBlanked, 0);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    await f.visibility(f.control);
  });

  test("writing a sentence forget without a purge immediately hides its cited memories", options, async t => {
    const f = await capture(open, t);
    await f.recordText(sentence, "forget");
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
  });

  test("a forget window hides the memories citing a withheld Raw turn", options, async t => {
    const f = await capture(open, t);
    await f.record({ kind: "window", origin: "forget", client: event.client, window: { startMs: 5, endMs: 20 } });
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    await f.visibility(f.control);
  });
}
