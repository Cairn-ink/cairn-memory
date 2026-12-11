import { test } from "node:test";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";
import { checkTopicTimeoutRetries } from "../../conformance/test/topic-timeout-retry-cases.mjs";

test("SQLite adapter topic timeout retry conformance", t => checkTopicTimeoutRetries(t, async (t, _scope, options) => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openStorage(path);
  return createSqliteAdapter(storage, { ...options, capabilities: { placement: true, documentCards: true } });
}));
