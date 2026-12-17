import test from "node:test";
import { checkWindow, windowCases } from "@cairn-ink/conformance/capture-window";
import { openStorage } from "../src/schema/open.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const name of windowCases.filter(id => id !== "a11")) test("sqlite " + name, async t => {
  const file = scratch();
  t.after(() => file.remove());
  const storage = createSqliteAdapter(await openStorage(file.path), { capabilities: {
    documentCards: true, contextRead: true, placement: true, semanticRetrieval: true,
  } });
  t.after(() => storage.close());
  // e5 checks the native store. Other explicit cases inject the policy above the SQLite ledger.
  await checkWindow(name, { storage, owner: "owner", sessionKey: (client, id) => storage.hashSessionKey({ owner: "owner", namespace: null }, client, id) });
});
