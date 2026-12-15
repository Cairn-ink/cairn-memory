import { test } from "node:test";
import { maskedCardBatchBlameCases, topicBatchBlameScope as scope } from "@cairn-ink/conformance/topics-batch-blame";
import { factIncarnationBody } from "@cairn-ink/core";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

for (const [name, verify] of maskedCardBatchBlameCases) {
  test(name, migrationDbTest, async t => {
    const { pool, source } = await migrationDatabase(t);
    await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
    const uow = pg.createPostgresUnitOfWork(source);
    const documentCards = pg.createPostgresDocumentCardStore();
    const suppressions = pg.createPostgresSuppressionStore();
    await verify({
      uow, scope, documentCards,
      memories: pg.createPostgresMemoryStore(),
      placement: pg.createPostgresTopicStore({ documentCards }),
      fence: { async assertVisible(_tx, _scope, refs) { return refs; } },
      async seedFact(fact) {
        const incarnation = await sha256Hex(factIncarnationBody(fact));
        return uow.run(scope.owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, incarnation));
      },
    });
  });
}
