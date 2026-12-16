import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { cases, checkCase, now, sha } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { capabilities, coreDigest, userFingerprintKey } from "../../core/src/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

async function fixture({ pool, source }, owner, name) {
  await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO core_owner_state(user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [owner]);

  const uow = pg.createPostgresUnitOfWork(source);
  const secret = name === "keyTransition" ? randomUUID() : null;
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const active = [];
  const options = {
    lineageSecret: randomUUID(), nearDuplicate: false, fingerprintKeys: () => active,
    hashSessionKey: (client, session) => sha(JSON.stringify([client, session])),
  };
  const { raw, sessionLineage } = pg.createPostgresRawPorts({
    ...options, fingerprintKeys: () => active.map(key => ({ key, pipeline: "core" })),
  });
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
  const identity = { storeId: randomUUID(), cursorKey: randomBytes(32) };
  const storage = {
    name: "postgres", uow, keys, sessionLineage, documentCards,
    capabilities: capabilities({
      embeddingRequiredOnInsert: true, rawArchive: true, sessionLineage: true,
      placement: true, documentCards: true, semanticRetrieval: true, inspect: true,
    }),
    // The same paging identity contract as find-layer-cursors.test.mjs.
    inspect: {
      async identity() { return identity; },
      async list() { throw new Error("unexpected inspect list"); },
      async item() { throw new Error("unexpected inspect item"); },
    },
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    capture: pg.createPostgresCapturePorts({ ...options, now: () => now }),
    suppressions: pg.createPostgresSuppressionStore(options),
    placement: pg.createPostgresTopicStore({ ...options, documentCards }),
    memories: pg.createPostgresMemoryStore(options),
    pause: pg.createPostgresPauseStore(),
    ...pg.createPostgresMemoryCandidates(options),
    ...pg.createPostgresMemoryReads(options),
  };
  if (!secret) return { storage };
  return {
    storage,
    async publish() {
      const key = await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
      // Only the twin still has a live F1. Stage coverage for every live row
      // before first publication, leaving the earlier forget fact untouched.
      const { rows } = await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner]);
      for (const row of rows) {
        await pool.query("UPDATE memories SET core_digests = core_digests || $3::jsonb WHERE user_id = $1 AND id = $2",
          [owner, row.id, JSON.stringify([await coreDigest(row.text, key)])]);
      }
      await keys.publish(owner, key.id);
      active.push(key);
      storage.capabilities = capabilities({ ...storage.capabilities, fingerprintKey: true, shingleSuppression: true });
    },
  };
}

for (const name of [...cases, "keyTransition", "exact", "conflict"]) {
  test("postgres " + name, migrationDbTest, async t => {
    const db = await migrationDatabase(t);
    await checkCase(t, name, owner => fixture(db, owner, name));
  });
}
