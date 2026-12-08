import assert from "node:assert/strict";
import test from "node:test";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { fixture } from "./storage-fixtures.mjs";

test("SQLite reads original Raw by address and row id without the correction capability", async t => {
  const { adapter, close } = await fixture();
  t.after(close);
  const scope = { owner: "fixture-owner", namespace: null };
  const address = { client: "fixture-client", sessionId: "mcp-save:document", messageId: "message" };
  const content = "The stored paragraph.";
  await adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.raw.archive(tx,
    { scope, ...address, eventId: address.messageId, payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, role: "user", content, occurredAtMs: null }]));
  const service = contextReadTestService(adapter);
  const [item] = (await service.listRawMessages(scope, { cursor: null, limit: 20 })).items;
  const expected = { status: "visible", ref: item.ref.id, ...address,
    role: "user", occurredAtMs: null, text: content, correctable: false, version: 0, corrections: [] };
  assert.deepEqual(await service.readRawApplied(scope, { refs: [address, "missing", item.ref.id] }),
    [expected, { status: "not_found" }, expected]);
  assert.deepEqual(await service.countRawCorrections(scope, { sessions: [{ client: address.client, sessionId: address.sessionId }] }),
    [{ client: address.client, sessionId: address.sessionId, corrections: 0 }]);
  assert.deepEqual(await service.exportRawCorrections(scope, { cursor: null, limit: 20 }), { items: [], nextCursor: null });
});
