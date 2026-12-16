import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";
import { test } from "node:test";
import { flags, verifyScopes } from "@cairn-ink/conformance/scope-switch-forget";
test("SQLite scope switches", t => verifyScopes(t, { name: "sqlite", async open() {
  const file = scratch();
  const open = () => openSqliteAdapter(file.path, { capabilities: flags });
  let storage = await open();
  return { storage, async reopen() {
    await storage.close();
    return storage = await open();
  }, async close() {
    try { await storage.close(); } finally { file.remove(); }
  } };
} }));
