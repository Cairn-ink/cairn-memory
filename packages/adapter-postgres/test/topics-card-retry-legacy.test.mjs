import assert from "node:assert/strict";
import test from "node:test";
import {
  createPostgresDocumentCardStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("legacy unfiled card outcomes with zero attempts are eligible", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "owner", namespace: null };
  const { run } = createPostgresUnitOfWork(source);
  const documentCards = createPostgresDocumentCardStore();
  let now = 1;
  const placement = createPostgresTopicStore({ documentCards, now: () => now });
  const card = {
    id: "guide", scope, origin: "import", title: "Guide", body: "Guide body", contentHash: "fixture-hash",
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await run(scope.owner, {}, tx => documentCards.put(tx, scope, card));
  await pool.query(`INSERT INTO card_placements (user_id, card_id, content_hash, status, attempts, placed_at)
    VALUES ($1, $2, $3, 'unfiled', 0, $4)`, [scope.owner, card.id, card.contentHash, new Date(now)]);
  const pending = () => run(scope.owner, { readOnly: true }, tx => placement.pendingCards(tx, scope, { limit: 5 }));
  assert.deepEqual(await pending(), []);
  now += 3_600_000;
  assert.deepEqual(await pending(), [{ cardId: card.id, contentHash: card.contentHash }]);
});
