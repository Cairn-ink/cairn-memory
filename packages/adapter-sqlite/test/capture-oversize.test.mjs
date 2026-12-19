import { createMemoryService } from "@cairn-ink/core/service";
import { test } from "node:test";
import { captureBatch, checkAbsent, scope } from "../../core/test/helpers/oversize-batch.mjs";
import { captureFixture } from "./capture-fixtures.mjs";
import { testAccess } from "./storage-fixtures.mjs";

test("SQLite admits and processes only the three in-limit messages", async t => {
  const opened = await captureFixture();
  t.after(opened.close);
  await captureBatch(opened.adapter, { createService: createMemoryService, inspect: () => testAccess(opened, scope, {}, db => {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
      checkAbsent(db.prepare(`SELECT * FROM "${name}"`).all());
    }
  }) });
});
