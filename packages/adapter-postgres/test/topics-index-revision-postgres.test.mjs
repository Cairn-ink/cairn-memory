import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { TOPIC_INDEX_REVISION_CASES } from "@cairn-ink/conformance/topics-index-revision";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { factIncarnationBody, regroupTopics } from "../../core/src/index.mjs";
import {
  createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const readOnly = { readOnly: true };

async function open(t) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, "other"]);
  const sqls = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        sqls.push(sql);
        return connection.query(sql, values);
      } };
    },
  });
  const documentCards = createPostgresDocumentCardStore();
  const facts = createPostgresSuppressionStore();
  const fixture = {
    uow, scope, otherOwner: "other", memories: createPostgresMemoryStore(), documentCards,
    placement: createPostgresTopicStore({ documentCards }), regroup: regroupTopics, embeddingDimensions: 1536,
    forget(memoryId) {
      const fact = { ...scope, kind: "identity", origin: "forget", actionId: randomUUID(), memoryId };
      return uow.run(scope.owner, { pauseLock: true }, tx =>
        facts.writeFact(tx, fact, createHash("sha256").update(factIncarnationBody(fact)).digest("hex")));
    },
  };
  return { fixture, pool, sqls };
}

for (const { title, run } of TOPIC_INDEX_REVISION_CASES) {
  test(`Postgres index revision: ${title}`, migrationDbTest, async t => run((await open(t)).fixture));
}

test("the Postgres revision includes the hosted topic counter and takes one statement", migrationDbTest, async t => {
  const { fixture, pool, sqls } = await open(t);
  const { uow, memories, placement } = fixture;
  await pool.query("INSERT INTO topic_index_state (user_id, revision) VALUES ($1, 7)", [scope.owner]);
  const store = topicRegroupFixture(fixture);
  await store.topic("Kept topic");
  const { memoryId } = await store.topic("Topic of a forgotten memory");
  await fixture.forget(memoryId);

  await uow.run(scope.owner, readOnly, async tx => {
    sqls.length = 0;
    const revision = await placement.indexRevision(tx, scope);
    const [own, ...more] = sqls.splice(0);
    assert.deepEqual(more, []);
    assert.deepEqual([...own.matchAll(/\bFROM\s+(\w+)/giu)].map(([, table]) => table).sort(), ["core_owner_state", "topic_index_state"]);

    assert.equal((await placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision, revision);
    assert.ok(sqls.some(sql => /\bFROM topics\b/u.test(sql)), "The same record holds the statements that catalog runs");
    const core = await memories.indexRevision(tx);
    assert.ok(core > 0);
    assert.equal(revision, core + 7, "MemoryStore.indexRevision leaves out the hosted counter");
  });
});
