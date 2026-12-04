import assert from "node:assert/strict";
import test from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { receiptSourceDenier } from "../src/raw-purge.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

test("SQLite Raw delivery matches explicit-save client aliases", async t => {
  const { path, remove } = scratch();
  const storage = await openStorage(path);
  const adapter = createSqliteAdapter(storage, { monotonicMs: () => 0 });
  t.after(async () => {
    try { await adapter.close(); } finally { remove(); }
  });
  const scope = { owner: "owner", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const cases = [
    ["logical denial", "mcp", "desktop", "mcp-save:forward", scope, false],
    ["physical denial", "desktop", "mcp", "mcp-save:reverse", scope, false],
    ["ordinary session", "mcp", "desktop", "ordinary", scope, true],
    ["ordinary session reverse", "desktop", "mcp", "ordinary-reverse", scope, true],
    ["different logical client", "desktop", "mobile", "mcp-save:logical", scope, true],
    ["another owner", "mcp", "desktop", "mcp-save:owner", { ...scope, owner: "other" }, true],
    ["another namespace", "mcp", "desktop", "mcp-save:namespace", { ...scope, namespace: "project" }, true],
  ];
  for (const [name, client, deniedClient, sessionId, target, visible] of cases) {
    await t.test(name, async () => {
      const message = { id: name, role: "user", content: "Petrel nesting notes", occurredAtMs: 1000 };
      const key = { scope, client, sessionId, eventId: name, payloadDigest: sha256(message.content) };
      assert.equal((await adapter.uow.run(scope.owner, { pauseLock: true },
        tx => adapter.raw.archive(tx, key, [message]))).archived, 1);
      const read = () => adapter.uow.run(scope.owner, { readOnly: true }, async tx => {
        const page = { cursor: null, limit: 20 };
        const { items } = await adapter.raw.listRaw(tx, selection, page);
        const { segments } = await adapter.raw.raw(tx, selection, "petrel", "search", page);
        return [items, segments].map(rows => rows.some(({ messageId }) => messageId === name));
      });
      assert.deepEqual(await read(), [true, true], "before denial");
      await adapter.uow.run(target.owner, {}, tx => storage.port(tx, target.owner, { write: true }, db => {
        assert.equal(receiptSourceDenier(db, target, true)({ client: deniedClient, sessionId }, name), true);
      }));
      assert.deepEqual(await read(), [visible, visible], "after denial");
    });
  }
});
