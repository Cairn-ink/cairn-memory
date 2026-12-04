import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { memorySourceDenied } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("aliased memory source denials respect owner, namespace and active receipts", migrationDbTest, async t => {
  const { pool } = await migrationDatabase(t);
  const owner = "owner";
  const foreign = "foreign";
  const named = JSON.stringify("work");
  const session = "mcp-save:" + randomUUID();
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, foreign]);

  for (const [id, user, namespace, tombstoned] of [
    ["personal", owner, null, false],
    ["named", owner, named, false],
    ["other-owner", foreign, null, false],
    ["tombstone-only", owner, null, true],
  ]) {
    await pool.query(`INSERT INTO memories
      (id, user_id, core_namespace, text, text_hash, kind, embedding, embedding_model, source_kind)
      VALUES ($1, $2, $3, $1, $4, 'fact', $5, 'test', 'mcp')`,
    [id, user, namespace, createHash("sha256").update(id).digest("hex"), vector]);
    await pool.query(`INSERT INTO core_memory_receipts
      (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
      VALUES ($1, $2, 'desktop', $3, 'message', 'user', CASE WHEN $4 THEN now() END)`,
    [user, id, session, tombstoned]);
  }

  const denied = async id => (await pool.query(
    `SELECT ${memorySourceDenied("m")} AS denied FROM memories m WHERE m.id = $1`, [id])).rows[0].denied;
  const setDenial = namespace => pool.query(`INSERT INTO core_forgotten_sources
    (user_id, core_namespace, client, session_id, message_id) VALUES ($1, $2, 'mcp', $3, 'message')`,
  [owner, namespace, session]);

  await setDenial(null);
  await t.test("personal denial stays in the personal namespace", async () => {
    assert.equal(await denied("personal"), true);
    assert.equal(await denied("named"), false);
  });
  await t.test("another owner keeps the receipt", async () => {
    assert.equal(await denied("other-owner"), false);
  });
  await t.test("a tombstone alone cannot make a memory source denied", async () => {
    assert.equal(await denied("tombstone-only"), false);
  });
  await pool.query("DELETE FROM core_forgotten_sources WHERE user_id = $1", [owner]);
  await setDenial(named);
  await t.test("named denial stays in the named namespace", async () => {
    assert.equal(await denied("named"), true);
    assert.equal(await denied("personal"), false);
  });
});
