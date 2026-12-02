import { test } from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";
import { checkTopicReoffers } from "../../conformance/test/topic-reoffer-cases.mjs";

test("SQLite adapter topic re-offer conformance", t => checkTopicReoffers(t, async (t, _scope, options) => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openStorage(path);
  return createSqliteAdapter(storage, { ...options, capabilities: { placement: true, documentCards: true } });
}));
