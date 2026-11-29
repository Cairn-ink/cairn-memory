import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "@cairn-ink/core";
import { forgottenSourceTests } from "@cairn-ink/conformance/forgotten-source-memories";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const overLimitEditCase = "service Raw import keeps citing memories visible when an edit withholds an over-limit turn";
const skipReason = "Postgres withholds over-cap turns when any forget fact exists, so citing memories are hidden (Rule A); covered by a Postgres-specific test.";
const sharedCases = [];

forgottenSourceTests((name, fn) => sharedCases.push({ name, fn }), async t => {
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
  // The blocker cases access ports directly. Their snapshot wrapper is SQLite-specific.
  return {
    ...storage,
    hashSessionKey: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    storage,
    dimensions: 1536,
  };
});

assert.equal(sharedCases.filter(({ name }) => name === overLimitEditCase).length, 1,
  `Expected exactly one shared case named "${overLimitEditCase}"`);
for (const { name, fn } of sharedCases) {
  const options = name === overLimitEditCase ? { ...migrationDbTest, skip: skipReason } : migrationDbTest;
  test(name, options, fn);
}
