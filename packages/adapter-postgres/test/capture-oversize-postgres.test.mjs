import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities } from "../../core/src/index.mjs";
import { captureBatch, checkAbsent, scope } from "../../core/test/helpers/oversize-batch.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres admits and processes only the three in-limit messages", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const options = { lineageSecret: randomUUID(), nearDuplicate: false };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(options);
  const storage = {
    name: "postgres", capabilities: capabilities({ rawArchive: true, sessionLineage: true, embeddingRequiredOnInsert: true }),
    uow: pg.createPostgresUnitOfWork(source), keys: { async userKey() { return null; } },
    pause: pg.createPostgresPauseStore(), suppressions: pg.createPostgresSuppressionStore(options),
    ...pg.createPostgresMemoryReads(options), memories: pg.createPostgresMemoryStore(options),
    raw, sessionLineage, capture: pg.createPostgresCapturePorts(options),
  };
  await captureBatch(storage, { async inspect() {
    for (const table of ["capture_events", "raw_messages", "memories"]) {
      checkAbsent((await pool.query(`SELECT * FROM ${table}`)).rows);
    }
  } });
});
