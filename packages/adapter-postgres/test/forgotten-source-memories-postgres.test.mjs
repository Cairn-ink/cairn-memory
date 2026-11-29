import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { forgottenImportRefusalTests, forgottenSourceTests } from "./forgotten-source-cases.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const overLimitEditCase = "service Raw import keeps citing memories visible when an edit withholds an over-limit turn";
// Not registered for Postgres: it withholds over-cap turns when any forget fact exists, so citing memories
// are hidden (Rule A). forgotten-source-denials-postgres.test.mjs asserts that hide instead.
const sharedCases = [];

async function openPostgres(t) {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  const seededOwners = new Set();
  const secret = randomBytes(32);
  const hashSessionKey = (client, sessionId) => createHmac("sha256", secret).update(JSON.stringify([client, sessionId])).digest("hex");
  const readOptions = { hashSessionKey };
  const rawOptions = { ...readOptions, lineageSecret: randomUUID(), fingerprintKeys: async () => [] };
  const { raw } = createPostgresRawPorts(rawOptions);
  const storage = {
    name: "postgres",
    capabilities: capabilities({
      embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
      rawArchive: true, rawWindowHide: true, rawSpans: true,
    }),
    uow: {
      async run(owner, options, work) {
        if (!seededOwners.has(owner)) {
          await pool.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING", [owner]);
          await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
            VALUES ($1, true, true) ON CONFLICT DO NOTHING`, [owner]);
          seededOwners.add(owner);
        }
        return uow.run(owner, options, work);
      },
    },
    suppressions: createPostgresSuppressionStore({ ...rawOptions, sessionRefs: "plain", vectorSuppression: true }),
    keys: { userKey: async () => null },
    ...createPostgresMemoryCandidates(readOptions),
    ...createPostgresMemoryReads(rawOptions),
    capture: createPostgresCapturePorts({ ...rawOptions, nearDuplicate: false }),
    memories: createPostgresMemoryStore({ ...readOptions, nearDuplicate: false }),
    pause: createPostgresPauseStore(),
    placement: createPostgresTopicStore(readOptions),
    raw: { ...raw, ...createPostgresRawReads(rawOptions) },
  };
  const state = async ({ owner }) => {
    const { rows: [row] } = await pool.query(`SELECT index_revision::text AS revision,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM raw_messages r WHERE r.user_id = $1) AS archive
      FROM core_owner_state WHERE user_id = $1`, [owner]);
    // The Postgres index revision invalidates both index and Raw reads.
    return { archive: row.archive, epoch: Number(row.revision), revision: Number(row.revision) };
  };
  return {
    ...storage,
    hashSessionKey: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    storage,
    state,
    dimensions: 1536,
  };
}

async function openImportRefusalPostgres(t) {
  const { storage, dimensions, state, hashSessionKey } = await openPostgres(t);
  // The shared refusal cases pass a bare storage object to their capture
  // fixture, which uses short vectors. Pad both writes and queries for pgvector.
  function hostedVector(vector) {
    const padded = new Float32Array(dimensions);
    padded.set(vector);
    return padded;
  }
  return {
    state,
    storage: {
      ...storage,
      hashSessionKey,
      capture: {
        ...storage.capture,
        finish(tx, token, items) {
          return storage.capture.finish(tx, token, items.map(item => ({
            ...item,
            embedding: { ...item.embedding, vector: hostedVector(item.embedding.vector) },
          })));
        },
      },
      vector: {
        vector(tx, scope, query, model, depth) {
          return storage.vector.vector(tx, scope, hostedVector(query), model, depth);
        },
      },
    },
  };
}

forgottenSourceTests((name, fn) => sharedCases.push({ name, fn }), openPostgres);

assert.equal(sharedCases.filter(({ name }) => name === overLimitEditCase).length, 1,
  `Expected exactly one shared case named "${overLimitEditCase}"`);
for (const { name, fn } of sharedCases) {
  if (name !== overLimitEditCase) test(name, migrationDbTest, fn);
}

// Postgres has no managed namespace capture binding and its snapshot does not
// refuse spans. The shared span cases inject the refusal at the service boundary.
forgottenImportRefusalTests((name, fn) => test(name, migrationDbTest, fn), openImportRefusalPostgres,
  { captureControl: false, spanSnapshotRefuses: false });
