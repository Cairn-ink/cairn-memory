import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities } from "@cairn-ink/core";
import { hiddenRowTests } from "../../core/test/helpers/memory-redaction-hidden-row-scenarios.mjs";
import { scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import {
  createPostgresCapturePorts, createPostgresFingerprintKeyProvider, createPostgresMemoryCandidates,
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts,
  createPostgresRawReads, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

hiddenRowTests((name, run) => test(name, migrationDbTest, run), async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [scope.owner]);
  const uow = createPostgresUnitOfWork(source);
  const flags = { nearDuplicate: false, embeddingRequiredOnInsert: true, rawArchive: true };
  const rawOptions = { lineageSecret: randomUUID() };
  const { raw } = createPostgresRawPorts(rawOptions);
  return {
    storage: {
      name: "postgres", uow, keys: createPostgresFingerprintKeyProvider(null, { uow }),
      memories: createPostgresMemoryStore(flags), ...createPostgresMemoryReads(rawOptions),
      pause: createPostgresPauseStore(), suppressions: createPostgresSuppressionStore(rawOptions),
      capture: createPostgresCapturePorts({ ...rawOptions, ...flags }), ...createPostgresMemoryCandidates(),
      capabilities: capabilities(flags), raw: { ...raw, ...createPostgresRawReads(rawOptions) },
    },
    sessionRef: ({ client, sessionId }) => ({ client, sessionId }),
    dimensions: 1536,
  };
});
