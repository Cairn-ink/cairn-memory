import { test } from "node:test";
import { maskedCardBatchBlameCases, topicBatchBlameScope as scope } from "@cairn-ink/conformance/topics-batch-blame";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

for (const [name, verify] of maskedCardBatchBlameCases) {
  test(name, async t => {
    const file = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { file.remove(); }
    });
    storage = await openStorage(file.path);
    const adapter = createSqliteAdapter(storage, { capabilities: { placement: true, documentCards: true } });
    await verify({ ...adapter, scope, seedFact: fact => seedFact(adapter, fact) });
  });
}
