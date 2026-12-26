import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { clock, features, maskVersionCases } from "../../core/test/helpers/mask-version-cases.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "owner";

async function open(t, keyed) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const uow = pg.createPostgresUnitOfWork(source);
  const secret = keyed ? randomUUID() : null;
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const ring = [];
  if (keyed) {
    const key = await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
    await keys.publish(owner, key.id);
    ring.push(key);
  }
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => ring, nearDuplicate: false,
    hashSessionKey: (client, session) => clock.sha256Hex(JSON.stringify([client, session])) };
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
  const ports = pg.createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards,
    fingerprintKeys: () => ring.map(key => ({ key, pipeline: "core" })) });
  return { scope: { owner, namespace: null }, storage: {
    name: "postgres", keys, uow, documentCards, sessionLineage: ports.sessionLineage,
    supersession: pg.createPostgresSupersessionStore(options), conflicts: pg.createPostgresConflictEdgeStore(options),
    contextRead: pg.createPostgresContextReadStore({ ...options, storeId: randomUUID(), cursorKey: randomBytes(32) }),
    memories: pg.createPostgresMemoryStore(options), pause: pg.createPostgresPauseStore(),
    capture: pg.createPostgresCapturePorts({ ...options, now: clock.nowMs }),
    raw: { ...ports.raw, ...pg.createPostgresRawReads(options) },
    suppressions: pg.createPostgresSuppressionStore(options),
    ...pg.createPostgresMemoryCandidates(options), ...pg.createPostgresMemoryReads(options),
    capabilities: capabilities({ ...features, semanticRetrieval: true, sessionLineage: true, embeddingRequiredOnInsert: true,
      fingerprintKey: keyed, shingleSuppression: keyed }),
  } };
}

// With a key, this store also compares shingles.
for (const keyed of [false, true]) {
  maskVersionCases({ test: (name, ...rest) => test(`${name}, ${keyed ? "with" : "without"} a key`, ...rest),
    options: migrationDbTest, shingles: keyed, open: t => open(t, keyed) });
}
