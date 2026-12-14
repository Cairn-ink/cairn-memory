import { test } from "node:test";
import { topicBatchBlameCases, topicBatchBlameScope as scope } from "@cairn-ink/conformance/topics-batch-blame";
import {
  createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

for (const [name, verify] of topicBatchBlameCases) {
  test(name, migrationDbTest, async t => {
    const { pool, source } = await migrationDatabase(t);
    await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    const documentCards = createPostgresDocumentCardStore();
    await verify({
      scope, documentCards,
      uow: createPostgresUnitOfWork(source),
      memories: createPostgresMemoryStore(),
      placement: createPostgresTopicStore({ documentCards }),
      async attempts(kind, id) {
        const sql = kind === "card"
          ? "SELECT attempts FROM card_placements WHERE user_id = $1 AND card_id = $2"
          : "SELECT attempts FROM memory_placements WHERE user_id = $1 AND memory_id = $2";
        const { rows: [row] } = await pool.query(sql, [scope.owner, id]);
        return row?.attempts ?? 0;
      },
    });
  });
}
