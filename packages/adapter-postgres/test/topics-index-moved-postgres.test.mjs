import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { placePending, placePendingBatch } from "../../core/src/index.mjs";
import { createPostgresMemoryStore, createPostgresTopicStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

async function placementFixture(t) {
  const { pool, source } = await migrationDatabase(t);
  const owner = "owner";
  const scope = { owner, namespace: null };
  const uow = createPostgresUnitOfWork(source);
  const placement = createPostgresTopicStore();
  const memories = createPostgresMemoryStore();
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);

  async function save(text) {
    return uow.run(owner, {}, (tx) => memories.insert(tx, scope, {
      text, textHash: `sha256:${createHash("sha256").update(text).digest("hex")}`,
      confidence: 1, kind: "fact", origin: "explicit",
      source: { kind: "mcp", client: null, sessionId: null },
      embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
    }, [], 1));
  }

  const { id } = await save("Original memory");
  const options = { uow, scope, placement, memories };
  const outcomes = () => pool.query(
    "SELECT status, code FROM memory_placements WHERE user_id = $1 AND memory_id = $2", [owner, id],
  ).then(({ rows }) => rows);
  return { id, options, save, outcomes };
}

const abstain = ({ memories }) => ({ items: memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) });

test("a Postgres owner write during the model call leaves the memory pending for the next batch", migrationDbTest, async (t) => {
  const { id, options, save, outcomes } = await placementFixture(t);
  let modelCalls = 0;
  assert.deepEqual(await placePending({
    ...options,
    gate: { async assertOpen() {} },
    model: {
      contextWindow: 8192, countTokens: () => 1,
      async call(_stage, { input }) {
        modelCalls++;
        assert.deepEqual(input.memories.map(({ content }) => content), ["Original memory"]);
        await save("Concurrent memory");
        return abstain(input);
      },
    },
  }), { status: "failed", error: { code: "topic_index_moved", retryable: true } });
  assert.equal(modelCalls, 1);
  assert.deepEqual(await outcomes(), []);

  const retry = await placePendingBatch({
    ...options,
    async classify(snapshot) {
      const proposal = abstain(snapshot);
      proposal.items.find(({ memoryId }) => memoryId === id).newL1 = { title: "Notes", parentL2Ids: [] };
      return proposal;
    },
  });
  assert.equal(retry.status, "applied");
  assert.equal(retry.createdTopics.length, 1);
  assert.deepEqual(retry.placed.find(({ memoryId }) => memoryId === id), {
    memoryId: id, topicIds: [retry.createdTopics[0].id],
  });
  assert.deepEqual(await outcomes(), [{ status: "filed", code: null }]);
});

test("a Postgres owner write after the last freshness check writes the apply conflict receipt", migrationDbTest, async (t) => {
  const { id, options, save, outcomes } = await placementFixture(t);
  assert.deepEqual(await placePendingBatch({
    ...options,
    async classify(snapshot, _catalog, { validateFresh }) {
      assert.deepEqual(snapshot.memories.map(({ id }) => id), [id]);
      await validateFresh();
      await save("Concurrent memory");
      return abstain(snapshot);
    },
  }), { status: "failed", error: { code: "revision_conflict", retryable: false } });
  assert.deepEqual(await outcomes(), [{ status: "failed", code: "topic_index_moved" }]);
});
