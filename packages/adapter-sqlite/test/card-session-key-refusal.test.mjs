import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { plan } from "@cairn-ink/conformance/capture-documents-support";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function registration(t) {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openSqliteAdapter(path, { capabilities: { documentCards: true } });
  const countTokens = () => 1;
  return {
    storage,
    config: { documentCards: { enabled: true } },
    clock: assemblyClock(),
    gate: { assertOpen() {} },
    tokens: { countTokens },
    model: { model: "test", contextWindow: 32_768, countTokens, async call() { return { items: [] }; } },
    embedder: { model: "test", dimensions: 1, async embed(texts) { return texts.map(() => new Float32Array([1])); } },
  };
}

test("SQLite refuses to register enabled card capture without the session key resolver", async t => {
  const deps = await registration(t);
  assert.throws(() => createMemoryService(deps), {
    code: "invalid_input", message: "invalid_input: documentCardSessionKey is required",
  });
});

test("SQLite delivers a captured card with the local host resolver", async t => {
  const deps = await registration(t);
  const localAuthority = { scope: { owner: "fixture-owner", namespace: null } };
  const { scope } = localAuthority;
  const { storage } = deps;
  const service = createMemoryService({
    ...deps,
    documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey(localAuthority.scope, client, sessionId),
  });
  const capture = { client: "fixture", sessionId: "fixture-session", eventId: "fixture-event" };
  assert.equal((await service.enqueueCapture(scope, { ...capture, messages: [plan] })).status, "accepted");
  const done = await service.runCapture(scope, capture, { document: true });
  assert.equal(done.status, "done");
  assert.equal(done.result.cards.length, 1);
  const [{ id, status }] = done.result.cards;
  assert.equal(status, "inserted");
  const delivered = await service.readCard(scope, id);
  assert.equal(delivered.status, "found");
  assert.equal(delivered.card.id, id);
  assert.equal(delivered.card.body, plan.content);
});
