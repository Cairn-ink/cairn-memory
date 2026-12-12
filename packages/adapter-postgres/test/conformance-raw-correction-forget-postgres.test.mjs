import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { RAW_CORRECTION_FORGET_CASES } from "@cairn-ink/conformance/raw-correction-forget";
import { capabilities } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresDocumentCardStore, createPostgresImportStore,
  createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresRawReads,
  createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres Raw correction forget conformance", { ...migrationDbTest, timeout: 75000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");
  const options = { lineageSecret: randomUUID(), hashSessionKey, sessionKey: hashSessionKey };
  const documentCards = createPostgresDocumentCardStore(options);
  const writes = { ...options, purgeCards: documentCards.purgeCards };
  const { raw, sessionLineage } = createPostgresRawPorts(writes);
  const storage = {
    name: "postgres", capabilities: capabilities({ rawArchive: true, rawCorrections: true, rawSpans: true,
      sessionLineage: true, documentCards: true }),
    uow: createPostgresUnitOfWork(source), capture: createPostgresCapturePorts(options),
    memories: createPostgresMemoryStore(writes), imports: createPostgresImportStore(), sessionLineage,
    suppressions: createPostgresSuppressionStore(options), pause: createPostgresPauseStore(),
    keys: { async userKey() { return null; } }, documentCards,
    ...createPostgresMemoryCandidates(options), ...createPostgresMemoryReads(options),
    raw: { ...raw, ...createPostgresRawReads(options) }, rawCorrections: createPostgresRawCorrectionStore(options),
  };
  for (const { title, adapter, run } of RAW_CORRECTION_FORGET_CASES) {
    if (adapter && adapter !== "postgres") continue;
    await t.test(title, async () => {
      const scope = { owner: randomUUID(), namespace: null };
      const other = { owner: randomUUID(), namespace: null };
      await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, other.owner]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true), ($2, true)",
        [scope.owner, other.owner]);
      await run({ storage, scope, other, sessionHash: at => hashSessionKey(at.client, at.sessionId),
        async eraseSession(tx, at) {
          return raw.eraseSessions(tx, scope, await sessionLineage.provenClosure(tx, scope, [at]));
        },
        async checkPurgedCard(id) {
          const { rows } = await pool.query("SELECT tombstoned, title, body FROM document_cards WHERE user_id = $1 AND id = $2",
            [scope.owner, id]);
          assert.deepEqual(rows, [{ tombstoned: true, title: "", body: "" }]);
        },
      });
    });
  }
});
