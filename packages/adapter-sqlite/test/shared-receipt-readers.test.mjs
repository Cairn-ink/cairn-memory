import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const capabilities = { rawArchive: true, documentCards: true, contextRead: true, contextRawRead: true, inspect: true };
const first = "The compass points east.";
const second = "The compass is mounted above the chart.";
const shared = { client: "client", sessionId: "first-session", messageId: "shared",
  role: "user", occurredAtMs: 42, excerpt: "The amber needle points toward the rising sun." };
const other = { ...shared, sessionId: "second-session", messageId: "other", occurredAtMs: 84,
  excerpt: "The bracket is attached above the navigation chart." };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const search = { query: "compass", types: ["memory"], intent: "current", raw: false, semantic: false };

const captureTurn = ({ messageId, role, occurredAtMs, excerpt }) =>
  ({ id: messageId, role, occurredAtMs, content: excerpt });

function service(storage) {
  const countTokens = () => 1;
  return createMemoryService({
    storage, clock: assemblyClock(), config: {},
    model: { model: "fixture", contextWindow: 16_384, countTokens,
      async call(stage, { input }) {
        assert.equal(stage, "extract");
        const texts = input.messages[0].content === shared.excerpt ? [first, second] : [second];
        return { items: texts.map(content => ({ content, kind: "fact", confidence: 0.9, sourceIndices: [0] })) };
      } },
    gate: { async assertOpen() {} }, tokens: { countTokens },
    embedder: { model: "fixture", dimensions: 1, async embed(inputs) { return inputs.map(() => Float32Array.of(1)); } },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
  });
}

async function sqlite(t) {
  const file = scratch();
  const adapter = await openSqliteAdapter(file.path, { capabilities });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  return adapter;
}

async function capture(api, receipt) {
  const { client, sessionId, messageId: eventId } = receipt;
  const event = { client, sessionId, eventId };
  assert.deepEqual(await api.enqueueCapture(scope, { ...event, messages: [captureTurn(receipt)] }), { status: "accepted" });
  const finished = await api.runCapture(scope, event);
  assert.equal(finished.status, "done", JSON.stringify(finished));
  return finished.result.memories;
}

const read = (storage, work, target = scope) => storage.uow.run(target.owner, { readOnly: true }, work);
const write = (storage, work, target = scope) => storage.uow.run(target.owner, { pauseLock: true }, work);
const selection = target => ({ owner: target.owner, namespaces: [target.namespace] });
const memoryRef = (id, target = scope) => ({ type: "memory", id, namespace: target.namespace });
const hydrate = (storage, id, intent, target = scope) =>
  read(storage, tx => storage.hydrate.hydrate(tx, selection(target), [memoryRef(id, target)], intent), target);
const messageIds = receipts => receipts.map(({ messageId }) => messageId);

test("forget succeeds twice for memories captured from the same archived turn", async t => {
  const storage = await sqlite(t);
  const api = service(storage);
  const [a, b] = await capture(api, shared);
  const card = {
    id: "routed-card", scope, origin: "router", title: "Compass source", body: shared.excerpt,
    contentHash: sha256(shared.excerpt), date: null, sourceMessage: shared,
    sourceMemories: [{ id: b.id, revision: b.revision }], sentences: [], stale: [],
  };
  await write(storage, tx => storage.documentCards.put(tx, scope, card));
  const loadCard = () => read(storage, tx => storage.documentCards.get(tx, scope, card.id));
  assert.equal((await loadCard()).body, shared.excerpt);
  assert.equal((await read(storage, tx => storage.spanLineage.resolveSpans(tx, scope, b.id))).length, 1);
  assert.equal((await api.forget(scope, a.id, source)).status, "forgotten");
  assert.equal(await loadCard(), null);
  assert.deepEqual(await read(storage, tx => storage.documentCards.visibilityInputs(tx, scope,
    [{ type: "card", id: card.id, namespace: scope.namespace }])), [null]);
  assert.equal((await api.forget(scope, b.id, source)).status, "forgotten");
  assert.equal((await api.read(scope, { type: "memory", id: b.id })).status, "not_found");
});

test("Raw conversation deletion preserves hydrated receipt addresses and dates", async t => {
  const results = [];
  for (const storage of [createMemoryAdapter({ capabilities }), await sqlite(t)]) {
    const [b] = await capture(service(storage), shared);
    const before = {};
    for (const intent of ["read", "recall", "export"]) before[intent] = (await hydrate(storage, b.id, intent))[0];
    assert.deepEqual(messageIds(before.read.receipts), [shared.messageId]);
    assert.deepEqual(await write(storage, tx => storage.raw.deleteConversation(tx, scope, shared)), { rawDeleted: 1 });
    for (const intent of ["read", "recall", "export"]) {
      const [after] = await hydrate(storage, b.id, intent);
      assert.deepEqual(after.receipts, before[intent].receipts);
      assert.deepEqual(after.sourceDates, before[intent].sourceDates);
      results.push({
        receipts: after.receipts.map(({ client, sessionId, messageId, role, occurredAtMs }) =>
          ({ client, sessionId, messageId, role, occurredAtMs })),
        sourceDates: after.sourceDates,
      });
    }
  }
  assert.deepEqual(results.slice(0, 3), results.slice(3));
});

test("every receipt reader withholds the shared turn and keeps independent evidence", async t => {
  const storage = await sqlite(t);
  const api = service(storage);
  const [a] = await capture(api, shared);

  const foreign = { ...scope, namespace: "separate" };
  const insert = (target, text, receipts) => write(storage, tx => storage.memories.insert(tx, target, {
    text, textHash: "sha256:" + sha256(text.toLowerCase()), source, confidence: 1,
    kind: "fact", origin: "explicit", embedding: null,
  }, receipts, 100), target);
  const b = await insert(scope, "The compass mount keeps the needle aligned.", [shared, other]);
  const control = await insert(foreign, "A separate compass observation.", [shared]);

  const ids = () => read(storage, tx => storage.capture.retainedReceiptIds(tx, scope, b.id, [shared, other]));
  const evidence = () => read(storage, async tx => {
    const [item] = await storage.contextRead.evidence(tx, readSet, [{ type: "memory", scope, id: b.id }], "current");
    return item.receipts.map(receipt => receipt.excerpt).sort();
  });
  const before = await api.readContext(readSet, search);
  assert.equal(before.assembly.items.find(item => item.ref.id === b.id).sources.length, 2);
  assert.deepEqual(await evidence(), [shared.excerpt, other.excerpt].sort());
  const beforeInspect = await api.inspect(scope, { memoryId: b.id });
  assert.equal(beforeInspect.memory.receiptCount, 2);
  const beforeIds = await ids();
  assert.ok(beforeIds.every(id => typeof id === "string"));

  assert.equal((await api.forget(scope, a.id, source)).status, "forgotten");
  const retained = await ids();
  assert.equal(retained[0], null);
  assert.equal(retained[1], beforeIds[1]);
  for (const intent of ["read", "recall", "export"]) {
    const [item] = await hydrate(storage, b.id, intent);
    assert.deepEqual(messageIds(item.receipts), [other.messageId]);
    assert.deepEqual(item.sourceDates, { firstMs: other.occurredAtMs, lastMs: other.occurredAtMs });
  }
  assert.deepEqual(messageIds((await api.read(scope, { type: "memory", id: b.id })).receipts), [other.messageId]);
  assert.ok((await api.recall(scope, "compass", { mode: "search", limit: 10 })).items.some(({ id }) => id === b.id));
  assert.ok((await api.exportMemories(scope, { cursor: null, limit: 10 })).items.some(({ id }) => id === b.id));
  assert.deepEqual((await api.inspect(scope, { memoryId: b.id })).receipts.map(({ excerpt }) => excerpt), [other.excerpt]);
  const context = await api.readContext(readSet, search);
  assert.deepEqual(context.assembly.items.find(item => item.ref.id === b.id).sources.map(row => row.excerpt), [other.excerpt]);
  assert.deepEqual(await evidence(), [other.excerpt]);
  const fetched = await api.fetchEvidence(readSet, { snapshot: context.snapshot });
  assert.equal(fetched.items.find(item => item.ref.id === b.id).provenance.coverage.included, 1);
  assert.equal(JSON.stringify([context, fetched]).includes(shared.excerpt), false);
  const [independent] = await hydrate(storage, control.id, "read", foreign);
  assert.deepEqual(messageIds(independent.receipts), [shared.messageId]);
});
