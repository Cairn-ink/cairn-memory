import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresUnitOfWork } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "timeout-owner";
const empty = async () => {};

test("local timeout preserves the default lock sequence", async () => {
  for (const batch of [false, true]) {
    const statements = [];
    const uow = createPostgresUnitOfWork({ async connect() {
      return {
        async query(sql, args) { statements.push([sql, args]); return { command: sql.split(" ")[0] }; },
        queryBatch: batch ? async sql => {
          statements.push([sql]);
          return ["BEGIN", "SET", "SET"].map(command => ({ command }));
        } : undefined,
        release: empty,
      };
    } });
    for (const pauseLock of [true, false]) {
      await uow.run(owner, { pauseLock }, empty);
      const expected = statements.splice(0);
      const firstLock = expected.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock"));
      assert.ok(firstLock > 0);
      for (const lockTimeoutMs of [1, 5000]) {
        await uow.run(owner, { pauseLock, lockTimeoutMs }, empty);
        assert.deepEqual(statements.splice(firstLock, 1), [[`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`, undefined]]);
        assert.deepEqual(statements.splice(0), expected);
      }
    }
  }
});

test("invalid local lock budgets are rejected before connection", async () => {
  const uow = createPostgresUnitOfWork({ async connect() { assert.fail(); } });
  for (const lockTimeoutMs of [0, -1, 5001, 1.1, NaN, Infinity, "1", null]) {
    await assert.rejects(uow.run(owner, { lockTimeoutMs }, empty), { code: "invalid_input" });
  }
});

test("contended owner lock observes the requested timeout", migrationDbTest, async t => {
  const { source, pool } = await migrationDatabase(t);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('w3:' || $1))", [owner]);
    const uow = createPostgresUnitOfWork(source);
    const start = performance.now();
    await assert.rejects(uow.run(owner, { pauseLock: true, lockTimeoutMs: 200 }, empty), { code: "lock_timeout" });
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 180 && elapsed < 1500, String(elapsed));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
