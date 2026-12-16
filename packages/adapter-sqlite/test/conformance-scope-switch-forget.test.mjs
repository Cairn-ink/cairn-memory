import assert from "node:assert/strict";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";
import { test } from "node:test";
import { flags, verifyScopes } from "@cairn-ink/conformance/scope-switch-forget";
test("SQLite scope switches", t => verifyScopes(t, { name: "sqlite", async open() {
  const file = scratch();
  const open = () => openSqliteAdapter(file.path, { capabilities: flags });
  let storage = await open();
  return { storage, async checkIndex(db, { set, cards }, prepare) {
    const selection = { types: ["card"], intent: "current" };
    if (prepare) await db.contextRead.prepareLexical(set, selection, {});
    const { rows } = await db.uow.run(set.owner, { readOnly: true }, tx =>
      db.contextRead.lexical(tx, set, selection, "Quartzfinch", 20, {}));
    assert.deepEqual(rows.filter(r => r.ref.type === "card").map(r => r.ref.id).sort(), cards.map(c => c.id).sort());
  }, async reopen() {
    await storage.close();
    return storage = await open();
  }, async close() {
    try { await storage.close(); } finally { file.remove(); }
  } };
} }));
