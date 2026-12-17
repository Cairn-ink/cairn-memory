import test from "node:test";
import { ALIAS_SENTENCE_CASES } from "@cairn-ink/conformance/raw-correction-forget";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const { title, corrections, run } of ALIAS_SENTENCE_CASES) {
  test(title, async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true } });
    t.after(() => storage.close());
    if (corrections && !storage.capabilities.rawCorrections) return t.skip("SQLite lacks Raw corrections");
    const scope = { owner: "owner", namespace: null };
    await run({ storage, scope });
  });
}
