import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const request = { query: "sextant", types: ["memory"], intent: "current", semantic: false,
  representation: "memory-compact-v1", raw: false };
const page = { cursor: null, limit: 5 };
const title = "Navigation logs";
const memoryCount = 4;

async function seed({ uow, raw, memories, placement }) {
  return uow.run(scope.owner, { pauseLock: true }, async tx => {
    const rows = [];
    for (let i = 0; i < memoryCount; i++) {
      const text = `The sextant log records heading ${i}.`;
      const session = { client: "fixture", sessionId: `log-${i}` };
      const turn = { id: "reading", role: "user", content: text, occurredAtMs: 10 };
      await raw.importArchive(tx, scope, session, [turn]);
      rows.push(await memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
      }, [{ ...session, messageId: turn.id, role: turn.role, occurredAtMs: turn.occurredAtMs, excerpt: text }], i + 1));
    }
    const { id: memoryId, revision } = rows[0];
    await placement.applyPlacement(tx, scope, {
      indexRevision: await memories.indexRevision(tx), memoryRevisions: [{ memoryId, revision }],
    }, { items: [{ memoryId, parentIds: [], newL1: { title, parentL2Ids: [] } }] });
    return memoryId;
  });
}

for (const [name, readTopics] of [
  ["placement.list", async ({ placement }, tx) => (await placement.list(tx, scope, page)).items],
  ["placement.catalog", async ({ placement }, tx) => (await placement.catalog(tx, scope, page)).items],
  ["inspect.item", async ({ inspect }, tx, id) =>
    (await inspect.item(tx, scope, id, { limit: 5, includeQualification: false })).item.placements],
]) {
  test(`${name} preserves the warm Context Read statement cache`, async t => {
    const file = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { file.remove(); }
    });
    storage = await openSqliteAdapter(file.path, {
      capabilities: { contextRead: true, contextRawRead: true, placement: true }, legacyInspectPlacements: true,
    });
    const memoryId = await seed(storage);
    const service = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });

    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    async function contextPrepares() {
      const before = prepare.mock.callCount();
      const { assembly } = await service.readContext(readSet, request);
      assert.equal(assembly.items.length, memoryCount);
      return prepare.mock.callCount() - before;
    }
    await contextPrepares();
    await contextPrepares();
    const warm = await contextPrepares();
    const topics = await storage.uow.run(scope.owner, { readOnly: true }, tx => readTopics(storage, tx, memoryId));
    assert.deepEqual(topics.map(topic => topic.title), [title]);
    const after = await contextPrepares();
    t.diagnostic(JSON.stringify({ name, warm, after }));
    assert.ok(warm < 10, `warm Context Read prepared ${warm} statements`);
    assert.equal(after, warm);
  });
}
