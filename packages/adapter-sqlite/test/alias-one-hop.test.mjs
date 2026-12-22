import test from "node:test";
import { ALIAS_ONE_HOP_CASES } from "@cairn-ink/conformance/alias-one-hop";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const candidate of ALIAS_ONE_HOP_CASES) {
  test(candidate.title, async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true } });
    t.after(() => storage.close());
    await candidate.run(storage, crypto.randomUUID());
  });
}
