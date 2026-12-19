import assert from "node:assert/strict";
import { test } from "node:test";
import { scratch, sha256, seedFact } from "./storage-fixtures.mjs";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";

test("an ordinary receipt erasure still excludes a historical predecessor", async t => {
  const file = scratch();
  t.after(() => file.remove());
  const adapter = createSqliteAdapter(await openStorage(file.path), { capabilities: { supersession: true } });
  t.after(() => adapter.close());
  const scope = { owner: "owner", namespace: null };
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const receipt = { client: "fixture", sessionId: "s", messageId: "turn", role: "user", occurredAtMs: 1,
    excerpt: "Delivery at the west gate." };
  const insert = (text, receipts) => write(tx => adapter.memories.insert(tx, scope, {
    text, textHash: "sha256:" + sha256(text.toLowerCase()), kind: "fact", origin: "explicit", confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
  }, receipts, 2));
  const previous = await insert("Blue sign.", [receipt]);
  const replacement = await insert("Green sign.", []);
  await write(async tx => {
    await adapter.supersession.record(tx, scope, { previous, replacement }, [], 3);
    await adapter.supersession.markHistorical(tx, scope, previous.id, 3);
  });
  const read = () => write(tx => adapter.supersession.predecessorsForRestore(tx, scope, replacement.id));
  assert.deepEqual(await read(), [previous.id]);
  await seedFact(adapter, { ...scope, actionId: "erase", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest(receipt.excerpt)] } });
  assert.deepEqual(await read(), []);
});
