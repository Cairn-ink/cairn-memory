import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { forgetMethod } from "../../core/src/service/forget.mjs";
import { join } from "node:path";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./legacy/fixtures.mjs";

test("hydrate ignores the receipt hint after forgetting a shared source", async t => {
  const storage = await openSqliteAdapter(join(scratch(t), "hint.sqlite"));
  t.after(() => storage.close());
  const scope = { owner: "synthetic-owner", namespace: null };
  const source = { kind: "mcp", client: null, sessionId: null };
  const digest = text => createHash("sha256").update(text).digest("hex");
  const clock = { nowMs: () => 200, monotonicMs: () => 0, sha256Hex: async text => digest(text),
    hmacHex: () => assert.fail("This test uses keyless storage") };
  const insert = (text, sessionId) => storage.uow.run(scope.owner, { pauseLock: true }, tx =>
    storage.memories.insert(tx, scope, { text, textHash: "sha256:" + digest(text), source,
      confidence: 1, kind: "fact", origin: "explicit", embedding: null },
    [{ client: "manual", sessionId, messageId: "turn", role: "user", occurredAtMs: 42, excerpt: "Evidence" }], 100));
  const forgotten = await insert("first memory", "shared");
  const survivor = await insert("second memory", "shared");
  const control = await insert("third memory", "independent");
  const forget = forgetMethod({ storage, clock });
  assert.equal((await forget(scope, forgotten.id, source)).status, "forgotten");

  const selection = { owner: scope.owner, namespaces: [scope.namespace] };
  const refs = [survivor, control].map(({ id }) => ({ type: "memory", namespace: scope.namespace, id }));
  for (const intent of ["recall", "read", "export"]) await t.test(intent, async () => {
    await storage.uow.run(scope.owner, { readOnly: true }, async tx => {
      const expected = await storage.hydrate.hydrate(tx, selection, refs, intent);
      assert.deepEqual(expected.map(row => row.memory.id), [survivor.id, control.id]);
      assert.deepEqual(expected.map(row => row.receipts.map(r => r.sessionId)), [[], ["independent"]]);
      assert.deepEqual(await storage.hydrate.hydrate(tx, selection, refs, intent, { receipts: false }), expected);
    });
  });
});
