import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { forgottenReceiptAddressDenial } from "../src/receipt-identity.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

test("a source-denied memory on an older model leaves semantic find ready", async t => {
  const file = scratch();
  let backend;
  let storage;
  t.after(async () => {
    try { await (storage ?? backend)?.close(); }
    finally { file.remove(); }
  });
  backend = await openStorage(file.path);
  const monotonicMs = () => 0;
  storage = createSqliteAdapter(backend, { monotonicMs,
    capabilities: { contextRead: true, semanticRetrieval: true } });
  const scope = { owner: "owner", namespace: null };
  const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
  const receipt = { client: "archive", sessionId: "session", messageId: "withdrawn", role: "user", occurredAtMs: 1 };
  const model = "fixture";
  const vector = new Float32Array(1536);
  vector[0] = 1;
  const insert = (tx, text, embeddingModel, receipts) => storage.memories.insert(tx, scope, {
    text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null },
    embedding: { model: embeddingModel, vector },
  }, receipts, 1);
  const visible = await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const visible = await insert(tx, "Albatross migration", model, []);
    await insert(tx, "Petrel nesting", "older-model", [receipt]);
    await backend.port(tx, scope.owner, { write: true }, db => {
      db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)")
        .run(...scopeKey(scope), forgottenReceiptAddressDenial(receipt));
    });
    return visible;
  });

  const service = createMemoryService({
    storage, clock: assemblyClock(monotonicMs), config: {}, model: null, embedder: null,
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    embedQuery: { async embedQuery() { return { model, vector }; } },
  });
  const result = await service.findCandidates(readSet, { types: ["memory"], intent: "current", query: "petrel", semantic: true });
  assert.equal(result.channels.semantic.state, "ready");
  assert.deepEqual(result.items.map(({ ref }) => ref.id), [visible.id]);
  assert.equal(result.items[0].channels.lexical, null);
  assert.equal(result.items[0].channels.semantic.rank, 1);
});
