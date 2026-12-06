import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { RAW_CORRECTION_STORE_CASES } from "@cairn-ink/conformance/raw-correction-store";
import { capabilities } from "../../core/src/capabilities.mjs";
import { createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres Raw correction store conformance", { ...migrationDbTest, timeout: 75_000 }, async (t) => {
  const { pool, source } = await migrationDatabase(t);
  const lineageSecret = randomUUID();
  const adapter = {
    capabilities: capabilities({ rawArchive: true, rawCorrections: true }),
    uow: createPostgresUnitOfWork(source),
    raw: createPostgresRawPorts({ lineageSecret }).raw,
    rawCorrections: createPostgresRawCorrectionStore({ lineageSecret }),
  };
  const withoutLineageKey = createPostgresRawCorrectionStore();
  const { rawCorrections: store, uow } = adapter;

  for (const { id, title, needs, run } of RAW_CORRECTION_STORE_CASES) {
    await t.test(`${id} ${title}`, async (scenario) => {
      for (const flag of needs) assert.equal(adapter.capabilities[flag], true);
      await pool.query("DELETE FROM core_raw_applied_text");
      await pool.query("DELETE FROM core_raw_corrections");
      await pool.query("DELETE FROM users");
      await pool.query("INSERT INTO users (id) VALUES ('owner-a'), ('owner-b')");
      await run({
        store, uow, withoutLineageKey, namespaceSupported: false,
        async seed(scope, { client, sessionId, messageId }, content, lineageContent = content) {
          const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
          const message = { id: messageId, role: "user", content, occurredAtMs: 1 };
          await uow.run(scope.owner, { pauseLock: true }, async (tx) => {
            assert.deepEqual(await adapter.raw.archive(tx, key, [message]), { archived: 1 });
            await adapter.raw.recordLineage(tx, key, [{ ...message, content: lineageContent }]);
          });
        },
        async subcase(title, run, reason) {
          await scenario.test(title, { skip: run === null && reason }, run ?? (() => {}));
        },
      });
    });
  }
});
