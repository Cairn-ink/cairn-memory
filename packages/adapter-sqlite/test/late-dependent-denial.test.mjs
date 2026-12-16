import test from "node:test";
import { cases, checkCase, now } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const name of [...cases, "conflict"]) {
  test("sqlite " + name, async t => {
    // Same scratch store as captureFixture, with the optional readers enabled.
    const file = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { file.remove(); }
    });
    const db = await openStorage(file.path);
    storage = createSqliteAdapter(db, {
      now: () => now,
      capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
    });
    await checkCase(t, name, owner => ({
      storage,
      storedContent: turn => storage.uow.run(owner, { readOnly: true }, tx => db.port(tx, owner, {}, connection =>
        readRawRow(connection, { owner, namespace: null }, turn, turn.messageId)?.message.content)),
    }));
  });
}
