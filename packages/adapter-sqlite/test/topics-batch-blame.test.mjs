import { test } from "node:test";
import { topicBatchBlameCases, topicBatchBlameScope as scope } from "@cairn-ink/conformance/topics-batch-blame";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const [name, verify] of topicBatchBlameCases) {
  test(name, async t => {
    const { path, remove } = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { remove(); }
    });
    storage = await openStorage(path);
    const adapter = createSqliteAdapter(storage, { capabilities: { placement: true, documentCards: true } });
    await verify({
      ...adapter, scope,
      attempts(kind, id) {
        const sql = kind === "card"
          ? "SELECT attempts FROM cairn_document_card_failures WHERE owner_id = ? AND namespace_key = ? AND card_id = ?"
          : "SELECT attempts FROM cairn_topic_failures WHERE owner_id = ? AND namespace_key = ? AND memory_id = ?";
        return adapter.uow.run(scope.owner, { readOnly: true }, tx =>
          storage.port(tx, scope.owner, { write: false }, db => db.prepare(sql).get(...scopeKey(scope), id)?.attempts ?? 0));
      },
    });
  });
}
