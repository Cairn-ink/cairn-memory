import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { allDigests, capabilities } from "@cairn-ink/core";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import { test } from "node:test";
import { flags, verifyScopes } from "@cairn-ink/conformance/scope-switch-forget";

for (const textMarks of [false, true]) {
  test("Postgres scope switches textMarks=" + textMarks, { ...migrationDbTest, timeout: 120_000 }, async t => {
    const database = await migrationDatabase(t);
    await verifyScopes(t, { name: "postgres", mode: textMarks, async open({ A, B }) {
      const options = { sessionKey: (_client, sessionId) => sessionId, allowNonNullNamespace: true, textMarks, lineageSecret: randomUUID(),
        storeId: randomUUID(), cursorKey: randomBytes(32) };
      let pool, storage;
      function open() {
        pool = new Pool({ connectionString: database.pool.options.connectionString });
        const documentCards = pg.createPostgresDocumentCardStore(options);
        const archive = pg.createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards });
        return storage = {
          name: "postgres", capabilities: capabilities({ ...flags, inspect: false, contextRawRead: false,
            embeddingRequiredOnInsert: true, sessionLineage: true }),
          uow: pg.createPostgresUnitOfWork(pool), documentCards,
          keys: { async userKey() { return null; } },
          memories: pg.createPostgresMemoryStore(options), pause: pg.createPostgresPauseStore(),
          capture: pg.createPostgresCapturePorts(options), suppressions: pg.createPostgresSuppressionStore(options),
          ...pg.createPostgresMemoryCandidates(options), ...pg.createPostgresMemoryReads(options),
          ...archive, raw: { ...archive.raw, ...pg.createPostgresRawReads(options) },
          contextRead: pg.createPostgresContextReadStore(options),
        };
      }
      await database.pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [A, B]);
      await database.pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1,true), ($2,true)", [A, B]);
      return { storage: open(), async verify(items) {
        const { rows } = await pool.query("SELECT id, text_hash, core_text_marks FROM memories WHERE user_id = ANY($1)",
          [[A, B]]);
        const [left, right] = items.filter(x => x.personal).map(x => rows.find(row => row.id === x.memory.id));
        assert.equal(left.text_hash, right.text_hash);
        if (textMarks) {
          assert.deepEqual(left.core_text_marks.sha, right.core_text_marks.sha);
          const aliases = await allDigests(items[0].text);
          assert.deepEqual(left.core_text_marks.sha, aliases.map(({ pipeline, value }) => ({ pipeline, value })));
        }
        for (const row of rows) assert.equal(row.core_text_marks != null, textMarks);
      }, project() {
        return { ...storage, raw: undefined, sessionLineage: undefined, documentCards: undefined,
          capabilities: capabilities({ ...storage.capabilities, rawArchive: false, sessionLineage: false, documentCards: false }) };
      }, async reopen() {
        const previous = pool;
        const backend = async () => (await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const pid = await backend();
        await previous.end();
        const reopened = open();
        assert.notEqual(pool, previous);
        assert.notEqual(await backend(), pid);
        return reopened;
      }, close: () => pool.end() };
    } });
  });
}
