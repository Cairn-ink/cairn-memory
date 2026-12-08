import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { RAW_CORRECTION_VERSION_CASES } from "@cairn-ink/conformance/raw-correction-versions";
import { createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres Raw correction versions", migrationDbTest, async (t) => {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
  const store = createPostgresRawCorrectionStore();
  for (const { title, run } of RAW_CORRECTION_VERSION_CASES) {
    await t.test(title, async () => {
      await pool.query("DELETE FROM raw_messages");
      await pool.query("DELETE FROM users");
      await pool.query("INSERT INTO users (id) VALUES ('owner-a')");
      await run({
        store, uow,
        async seed(scope, { client, sessionId, messageId }, content) {
          const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
          await uow.run(scope.owner, { pauseLock: true }, async (tx) => {
            assert.deepEqual(await raw.archive(tx, key, [{ id: messageId, role: "user", content, occurredAtMs: 1 }]),
              { archived: 1 });
          });
        },
      });
    });
  }
});
