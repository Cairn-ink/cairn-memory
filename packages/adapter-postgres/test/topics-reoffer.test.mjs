import { test } from "node:test";
import {
  createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import { checkTopicReoffers } from "../../conformance/test/topic-reoffer-cases.mjs";

test("Postgres adapter topic re-offer conformance", migrationDbTest, t =>
  checkTopicReoffers(t, async (t, scope, options) => {
    const { pool, source } = await migrationDatabase(t);
    await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    const documentCards = createPostgresDocumentCardStore();
    return {
      uow: createPostgresUnitOfWork(source),
      memories: createPostgresMemoryStore(),
      documentCards,
      placement: createPostgresTopicStore({ ...options, documentCards }),
    };
  }));
