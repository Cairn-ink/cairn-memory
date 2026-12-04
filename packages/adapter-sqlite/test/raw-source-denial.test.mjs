import assert from "node:assert/strict";
import test from "node:test";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { listRawMessagesMethod } from "../../core/src/service/reads.mjs";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { forgottenReceiptAddressDenial } from "../src/receipt-identity.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

test("SQLite excludes retained sources by durable Raw address", async t => {
  const { path, remove } = scratch();
  const storage = await openStorage(path);
  const monotonicMs = () => 0;
  const adapter = createSqliteAdapter(storage, { monotonicMs,
    capabilities: { contextRead: true, contextRawRead: true, documentCards: true } });
  t.after(async () => {
    try { await adapter.close(); } finally { remove(); }
  });
  const api = createMemoryService({ profile: "keyless-local", storage: adapter, clock: assemblyClock(monotonicMs),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const listRawMessages = listRawMessagesMethod(adapter);
  const scope = { owner: "owner", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const contextSelection = { ...selection, accessGenerations: [1] };
  const sourceMessage = { client: "client", sessionId: "session", messageId: "message" };
  const message = { id: sourceMessage.messageId, role: "user", content: "Petrel nesting notes", occurredAtMs: 1000 };
  const page = { cursor: null, limit: 10 };
  const term = "petrel";
  const find = { types: ["card"], intent: "current", query: term };
  const read = work => adapter.uow.run(scope.owner, { readOnly: true }, work);
  await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const key = { scope, client: sourceMessage.client, sessionId: sourceMessage.sessionId,
      eventId: message.id, payloadDigest: sha256(message.content) };
    assert.equal((await adapter.raw.archive(tx, key, [message])).archived, 1);
  });
  const { card } = await buildDocumentCard(message, { scope, client: sourceMessage.client,
    canonicalSessionKey: adapter.hashSessionKey(scope, sourceMessage.client, sourceMessage.sessionId) });
  const record = { id: card.id, scope, title: card.title, body: card.body, date: card.date,
    contentHash: sha256(card.body), origin: "router", sourceMessage, sourceMemories: [],
    sentences: card.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })), stale: [] };
  assert.equal((await adapter.uow.run(scope.owner, { pauseLock: true },
    tx => adapter.documentCards.put(tx, scope, record))).status, "inserted");

  const rawList = () => read(tx => adapter.raw.listRaw(tx, selection, page));
  const { items: [{ ref: rawRef }] } = await rawList();
  const cardRef = { type: "card", namespace: null, id: card.id };
  const rawContext = () => read(tx => adapter.contextRead.raw.search(tx, contextSelection, term, page));
  const { turns } = await rawContext();
  const checks = {
    "Raw list": { expected: [rawRef.id], read: async () => (await rawList()).items.map(({ ref }) => ref.id) },
    "Raw search": { expected: [rawRef.id], read: async () =>
      (await read(tx => adapter.raw.raw(tx, selection, term, "search", page))).segments.map(({ ref }) => ref.id) },
    "listRawMessages": { expected: [rawRef.id], read: async () => (await listRawMessages(scope, page)).items.map(({ ref }) => ref.id) },
    "Raw fetch by ref": { expected: [rawRef.id], read: async () =>
      (await read(tx => adapter.fence.readVisibleRaw(tx, selection, [rawRef], () => true))).map(({ ref }) => ref.id) },
    "Context Read Raw": { expected: [message.id], read: async () => (await rawContext()).turns.map(({ messageId }) => messageId) },
    "Context Read Raw revalidation": { expected: true, denied: false, read: () =>
      read(tx => adapter.contextRead.raw.revalidate(tx, contextSelection, turns)) },
    "router card source verdict": { expected: [card.id], read: async () => {
      const [input] = await read(tx => adapter.documentCards.visibilityInputs(tx, scope, [cardRef]));
      if (!input) return [];
      const verdict = await documentCardVisible(input);
      if (!verdict.visible) {
        assert.ok(["source_withheld", "uncertain"].includes(verdict.reason), verdict.reason);
        return [];
      }
      return [card.id];
    } },
    "find card candidates": { expected: [card.id], read: async () =>
      (await api.findCandidates(contextSelection, find)).items.map(({ ref }) => ref.id) },
  };
  async function checkVisible() {
    for (const [name, check] of Object.entries(checks)) assert.deepEqual(await check.read(), check.expected, name);
  }
  const deny = target => adapter.uow.run(target.owner, {}, tx => storage.port(tx, target.owner, { write: true }, db => {
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...scopeKey(target), forgottenReceiptAddressDenial(sourceMessage));
  }));

  await checkVisible();
  await deny({ ...scope, namespace: "project" });
  await checkVisible();
  await deny({ ...scope, owner: "other" });
  await checkVisible();
  await deny(scope);
  await read(tx => storage.port(tx, scope.owner, {}, db => {
    assert.equal(JSON.parse(db.prepare("SELECT content FROM cairn_raw_messages").get().content), message.content);
    assert.equal(db.prepare("SELECT count(*) AS count FROM cairn_suppression_facts").get().count, 0);
  }));
  for (const [name, check] of Object.entries(checks)) {
    await t.test(name, async () => assert.deepEqual(await check.read(), check.denied ?? []));
  }
});
