import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigrations } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Raw correction migration installs its constraints and a valid PGroonga index", migrationDbTest, async (t) => {
  const { pool, source, migrations } = await migrationDatabase(t, { migrate: false });
  await applyMigrations(source, migrations);
  const ledger = "SELECT id, applied_at FROM core_schema_migrations ORDER BY id";
  const before = (await pool.query(ledger)).rows;
  assert.ok(before.some(({ id }) => id === "0029_core_raw_corrections.sql"));
  await applyMigrations(source, migrations);
  assert.deepEqual((await pool.query(ledger)).rows, before);

  const tables = ["core_raw_applied_text", "core_raw_corrections"];
  const { rows: constraints } = await pool.query(`
    SELECT c.conname, c.contype FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND t.relname = ANY($1)
    ORDER BY c.conname`, [tables]);
  assert.deepEqual(Object.fromEntries(constraints.map(({ conname, contype }) => [conname, contype])), {
    core_raw_applied_text_pkey: "p",
    core_raw_applied_text_user_id_fkey: "f",
    core_raw_applied_text_version: "c",
    core_raw_corrections_pkey: "p",
    core_raw_corrections_positive_version: "c",
    core_raw_corrections_proof_pair: "c",
    core_raw_corrections_range: "c",
    core_raw_corrections_receipt_pair: "c",
    core_raw_corrections_state: "c",
    core_raw_corrections_user_id_fkey: "f",
  });

  const { rows: indexes } = await pool.query(`
    SELECT i.relname, x.indisvalid, x.indisunique, am.amname, pg_get_indexdef(i.oid) AS definition
    FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_am am ON am.oid = i.relam JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = ANY($1)`, [tables]);
  const key = (table, columns, predicate = "") => `ON public.${table} USING btree (${columns})${predicate}`;
  const indexDefs = {
    core_raw_applied_text_address_idx: key(tables[0], "user_id, client, session_id, message_id"),
    core_raw_applied_text_pkey: key(tables[0], "user_id, raw_id"),
    core_raw_applied_text_search_idx: "ON public.core_raw_applied_text USING pgroonga (applied_text)",
    core_raw_corrections_address_idx: key(tables[1], "user_id, client, session_id, message_id"),
    core_raw_corrections_lineage_idx: key(tables[1], "user_id, client, message_mac, content_mac", " WHERE (message_mac IS NOT NULL)"),
    core_raw_corrections_pkey: key(tables[1], "user_id, correction_id"),
    core_raw_corrections_raw_idx: key(tables[1], "user_id, raw_id"),
    core_raw_corrections_save_idx: key(tables[1], "user_id, save_id", " WHERE (save_id IS NOT NULL)"),
    core_raw_corrections_version_idx: key(tables[1], "user_id, raw_id, version"),
  };
  assert.deepEqual(indexes.map(({ relname }) => relname).sort(), Object.keys(indexDefs).sort());
  for (const { relname, indisvalid, indisunique, amname, definition } of indexes) {
    assert.equal(indisvalid, true, relname);
    assert.equal(indisunique, relname.endsWith("_pkey") || relname.endsWith("_save_idx") ||
      relname === "core_raw_corrections_version_idx", relname);
    assert.equal(amname, relname.endsWith("_search_idx") ? "pgroonga" : "btree", relname);
    assert.ok(definition.endsWith(indexDefs[relname]), definition);
  }
});

test("deleting an account cascades to its Raw correction history and applied text", migrationDbTest, async (t) => {
  const { pool } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ('owner-a'), ('owner-b')");
  const corrections = await pool.query(`
    INSERT INTO core_raw_corrections (user_id, correction_id, group_id, client, session_id, message_id,
      raw_id, raw_digest, start_utf16, end_utf16, after_text, created_at_ms, state, version)
    SELECT id, '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
      'client', 'session', 'message', 'raw', 'digest', 0, 1, 'replacement', 1, 'active', 1 FROM users
  `);
  const applied = await pool.query(`
    INSERT INTO core_raw_applied_text (user_id, raw_id, client, session_id, message_id, applied_text, applied_hash, version)
    SELECT id, 'raw', 'client', 'session', 'message', 'replacement', 'hash', 1 FROM users
  `);
  assert.equal(corrections.rowCount, 2);
  assert.equal(applied.rowCount, 2);
  assert.equal((await pool.query("DELETE FROM users WHERE id = 'owner-a'")).rowCount, 1);
  for (const table of ["core_raw_corrections", "core_raw_applied_text"]) {
    const { rows } = await pool.query(`SELECT user_id FROM ${table} ORDER BY user_id`);
    assert.deepEqual(rows, [{ user_id: "owner-b" }], table);
  }
});
