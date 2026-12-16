import test from "node:test";
import { cases, checkCase, now } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { openSqliteAdapter } from "../src/adapter.mjs";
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
    storage = await openSqliteAdapter(file.path, {
      now: () => now,
      capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
    });
    await checkCase(t, name, () => ({ storage }));
  });
}
