import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import test from "node:test";
import { TOPIC_REGROUP_CASES, topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "../../core/src/index.mjs";
import { createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

for (const { title, run } of TOPIC_REGROUP_CASES) {
  test(title, migrationDbTest, async t => {
    const { pool, source } = await migrationDatabase(t);
    const owner = "owner";
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    const documentCards = createPostgresDocumentCardStore();
    await run(topicRegroupFixture({
      uow: createPostgresUnitOfWork(source), scope: { owner, namespace: null }, memories: createPostgresMemoryStore(),
      tokenizer: () => tokenizer.get_encoding("o200k_base"),
      documentCards, placement: createPostgresTopicStore({ documentCards }), regroup: regroupTopics, embeddingDimensions: 1536,
    }));
  });
}
