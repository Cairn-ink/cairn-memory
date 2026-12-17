import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { matrix, now, sha } from "../../adapter-memory/test/raw-correction-denial.test.mjs?shared";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

export async function open({ pool, source }, { owner }, mode) {
  await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO core_owner_state(user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [owner]);
  const uow = pg.createPostgresUnitOfWork(source);
  const secret = mode === "exact" ? null : randomUUID();
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const current = secret && await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
  if (current) await keys.publish(owner, current.id);
  const options = {
    lineageSecret: randomUUID(), nearDuplicate: false,
    fingerprintKeys: requested => requested === owner && current ? [current] : [],
    hashSessionKey: (client, session) => sha(JSON.stringify([client, session])),
  };
  const archive = { ...options, fingerprintKeys: id => options.fingerprintKeys(id).map(key => ({ key, pipeline: "core" })) };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(archive);
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
  const identity = { storeId: randomUUID(), cursorKey: randomBytes(32) };
  const storage = {
    name: "postgres", uow, keys, sessionLineage, documentCards,
    capabilities: capabilities({ embeddingRequiredOnInsert: true, rawArchive: true, rawCorrections: true,
      sessionLineage: true, placement: true, documentCards: true, inspect: true,
      fingerprintKey: !!current, shingleSuppression: !!current }),
    inspect: { async identity() { return identity; }, list: assert.fail, item: assert.fail },
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    rawCorrections: pg.createPostgresRawCorrectionStore(options),
    capture: pg.createPostgresCapturePorts({ ...archive, now: () => now }),
    suppressions: pg.createPostgresSuppressionStore(options),
    placement: pg.createPostgresTopicStore({ ...options, documentCards }),
    memories: pg.createPostgresMemoryStore(options),
    pause: pg.createPostgresPauseStore(),
    ...pg.createPostgresMemoryCandidates(options),
    ...pg.createPostgresMemoryReads(options),
  };
  return { storage,
    denied: async (tx, at) => (await pg.query(tx, `SELECT 1 FROM core_forgotten_sources
      WHERE user_id = $1 AND core_namespace IS NULL AND client = $2 AND session_id = $3 AND message_id = $4`,
    [owner, at.client, at.sessionId, at.messageId])).rowCount,
    async clearDenial(at) {
      assert.equal((await pool.query(`DELETE FROM core_forgotten_sources WHERE user_id = $1 AND core_namespace IS NULL
        AND client = $2 AND session_id = $3 AND message_id = $4`, [owner, at.client, at.sessionId, at.messageId])).rowCount, 1);
    },
    corrupt: root => pool.query("UPDATE core_raw_applied_text SET applied_hash = $3 WHERE user_id = $1 AND raw_id = $2",
      [owner, root.rawId, "0".repeat(64)]),
    outage() {
      const { write } = storage.rawCorrections;
      storage.rawCorrections.write = pg.createPostgresRawCorrectionStore().write;
      return () => { storage.rawCorrections.write = write; };
    },
  };
}

if (!import.meta.url.includes("?shared")) {
  test("postgres correction denial", { ...migrationDbTest, timeout: 120_000 }, async t => {
    const db = await migrationDatabase(t);
    await matrix(t, (scope, mode) => open(db, scope, mode), ["exact", "full"], true);
  });
}
