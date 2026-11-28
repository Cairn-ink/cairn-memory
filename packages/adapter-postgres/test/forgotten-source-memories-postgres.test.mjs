import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "@cairn-ink/core";
import { forgottenSourceTests } from "../../conformance/test/forgotten-source-memories.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

forgottenSourceTests(test, async (t, owner) => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const secret = randomBytes(32);
  const hashSessionKey = (client, sessionId) => createHmac("sha256", secret).update(JSON.stringify([client, sessionId])).digest("hex");
  const readOptions = { hashSessionKey };
  const rawOptions = { ...readOptions, lineageSecret: randomUUID(), fingerprintKeys: async () => [] };
  const { raw } = createPostgresRawPorts(rawOptions);
  return {
    dimensions: 1536,
    storage: {
      name: "postgres",
      capabilities: capabilities({
        embeddingRequiredOnInsert: true, nearDuplicate: false, vectorSuppression: true, semanticRetrieval: true,
        rawArchive: true, rawWindowHide: true, rawSpans: true,
      }),
      uow: createPostgresUnitOfWork(source),
      suppressions: createPostgresSuppressionStore({ ...readOptions, sessionRefs: "plain", vectorSuppression: true }),
      keys: { userKey: async () => null },
      ...createPostgresMemoryCandidates(readOptions),
      ...createPostgresMemoryReads(rawOptions),
      capture: createPostgresCapturePorts({ ...rawOptions, nearDuplicate: false }),
      memories: createPostgresMemoryStore({ ...readOptions, nearDuplicate: false }),
      pause: createPostgresPauseStore(),
      raw: { ...raw, ...createPostgresRawReads(rawOptions) },
    },
  };
}, migrationDbTest);
