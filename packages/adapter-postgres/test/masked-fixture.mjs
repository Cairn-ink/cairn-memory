import { randomBytes, randomUUID } from "node:crypto";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import * as pg from "../src/index.mjs";

export { migrationDbTest };

export async function fixture(t, mode) {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: mode, namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [mode]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [mode]);
  const keyed = mode === "keyMaskImport";
  const uow = pg.createPostgresUnitOfWork(source);
  const secret = keyed ? randomUUID() : null;
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const ring = [];
  let offline = false;
  if (keyed) {
    const key = await userFingerprintKey(secret, mode, pg.HOSTED_FINGERPRINT_LABELS);
    await keys.publish(mode, key.id);
    ring.push(key);
  }
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => offline ? [] : ring, allowNonNullNamespace: true, nearDuplicate: false,
    hashSessionKey: (client, session) => clock.sha256Hex(JSON.stringify([client, session])) };
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
  const ports = pg.createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards,
    fingerprintKeys: () => ring.map(key => ({ key, pipeline: "core" })) });
  const storage = {
    name: "postgres", keys, uow, documentCards, hashSessionKey: (_scope, client, session) => options.hashSessionKey(client, session), sessionLineage: ports.sessionLineage,
    supersession: pg.createPostgresSupersessionStore(options), conflicts: pg.createPostgresConflictEdgeStore(options),
    placement: pg.createPostgresTopicStore({ ...options, documentCards }),
    contextRead: pg.createPostgresContextReadStore({ ...options, storeId: randomUUID(), cursorKey: randomBytes(32) }),
    memories: pg.createPostgresMemoryStore(options), pause: pg.createPostgresPauseStore(),
    capture: pg.createPostgresCapturePorts({ ...options, now: clock.nowMs }),
    raw: { ...ports.raw, ...pg.createPostgresRawReads(options) },
    suppressions: pg.createPostgresSuppressionStore(options),
    ...pg.createPostgresMemoryCandidates(options), ...pg.createPostgresMemoryReads(options),
    capabilities: capabilities({ ...features, rawArchive: true, sessionLineage: true, embeddingRequiredOnInsert: true,
      fingerprintKey: keyed, shingleSuppression: keyed }),
  };
  const dump = async () => (await pool.query("SELECT id, text, revision FROM memories WHERE user_id = $1", [mode])).rows;
  return { storage, scope, dump, pool, options, ring, setOffline(value) { offline = value; } };
}
