import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigrations } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const columns = `user_id, correction_id, group_id, client, session_id, message_id,
  raw_id, raw_digest, start_utf16, end_utf16, after_text, created_at_ms, state`;
const values = `'owner', $1, '00000000-0000-4000-8000-000000000010', 'client', 'session', 'message',
  'raw', 'digest', 0, 1, 'replacement', 1, 'active'`;
const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const insertVersion = `INSERT INTO core_raw_corrections (${columns}, version) VALUES (${values}, $2)`;
const readVersionColumn = `SELECT data_type, is_nullable, column_default FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'core_raw_corrections' AND column_name = 'version'`;

test("adds the required version with no default on an empty correction table", migrationDbTest, async (t) => {
  const { pool } = await migrationDatabase(t);
  assert.deepEqual((await pool.query(readVersionColumn)).rows,
    [{ data_type: "integer", is_nullable: "NO", column_default: null }]);
});

test("rejects a populated correction table without inferring versions", migrationDbTest, async (t) => {
  const { pool, source, migrations } = await migrationDatabase(t, { migrate: false });
  const history = migrations.findIndex(({ id }) => id.endsWith("_core_raw_corrections.sql"));
  assert.notEqual(history, -1);
  await applyMigrations(source, migrations.slice(0, history + 1));
  await pool.query("INSERT INTO users (id) VALUES ('owner')");
  await pool.query(`INSERT INTO core_raw_corrections (${columns}) VALUES (${values})`, [first]);
  await assert.rejects(applyMigrations(source, migrations),
    (error) => error.migrationId?.endsWith("_core_raw_correction_versions.sql"));
  assert.deepEqual((await pool.query(readVersionColumn)).rows, []);
  assert.deepEqual((await pool.query("SELECT correction_id FROM core_raw_corrections")).rows, [{ correction_id: first }]);
});

test("rejects duplicate versions and nonpositive versions in SQL", migrationDbTest, async (t) => {
  const { pool } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ('owner')");
  assert.equal((await pool.query(insertVersion, [first, 1])).rowCount, 1);
  await assert.rejects(pool.query(insertVersion, [second, 1]),
    { code: "23505", constraint: "core_raw_corrections_version_idx" });
  await assert.rejects(pool.query(insertVersion, [second, 0]),
    { code: "23514", constraint: "core_raw_corrections_positive_version" });
  assert.equal((await pool.query(insertVersion, [second, 2])).rowCount, 1);
});
