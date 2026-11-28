import test from "node:test";
import { forgottenSourceTests } from "../../conformance/test/forgotten-source-memories.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

forgottenSourceTests(test, async t => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openSqliteAdapter(path, { capabilities: { contextRead: true, semanticRetrieval: true } });
  return { storage };
});
