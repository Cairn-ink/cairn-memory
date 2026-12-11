import { test } from "node:test";
import { checkCardPurge } from "../../core/test/helpers/dispatch-card-visibility.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

test("SQLite classification withholds a card purged during dispatch", async t => {
  await checkCardPurge(async () => {
    const { path, remove } = scratch();
    const storage = await openStorage(path);
    const adapter = createSqliteAdapter(storage, { capabilities: { documentCards: true, placement: true } });
    t.after(async () => {
      try { await adapter.close(); }
      finally { remove(); }
    });
    return adapter;
  });
});
