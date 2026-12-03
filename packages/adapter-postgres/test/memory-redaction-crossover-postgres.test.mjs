import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities } from "@cairn-ink/core";
import { checkCrossover, crossoverPaths, scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import {
  createPostgresCapturePorts, createPostgresFingerprintKeyProvider, createPostgresMemoryCandidates,
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresSuppressionStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

for (const path of crossoverPaths) {
  for (const legacy of [true, false]) {
    test(`${path} suppresses replay of ${legacy ? "legacy" : "masked"} text`, migrationDbTest, async t => {
      const { pool, source } = await migrationDatabase(t);
      await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
      const uow = createPostgresUnitOfWork(source);
      const flags = { nearDuplicate: false };
      const rawOptions = { lineageSecret: randomUUID() };
      const storage = {
        name: "postgres", uow, keys: createPostgresFingerprintKeyProvider(null, { uow }),
        memories: createPostgresMemoryStore(flags), ...createPostgresMemoryReads(rawOptions),
        pause: createPostgresPauseStore(), suppressions: createPostgresSuppressionStore(rawOptions),
        capture: createPostgresCapturePorts({ ...rawOptions, ...flags }), ...createPostgresMemoryCandidates(),
        capabilities: capabilities({ ...flags, embeddingRequiredOnInsert: true }),
      };
      await checkCrossover(storage, path, legacy, 1536);
    });
  }
}
