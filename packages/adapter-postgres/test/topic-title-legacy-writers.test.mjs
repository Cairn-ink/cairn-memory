import assert from "node:assert/strict";
import test from "node:test";
import { topicTitleProvenanceFixture, verifyRegroupCardEvidence } from "../../conformance/src/topic-title-provenance-cases.mjs";
import {
  applyMigrations, createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };

async function setup(t, migrate = false) {
  const database = await migrationDatabase(t, { migrate });
  const { pool, source, migrations } = database;
  if (!migrate) await applyMigrations(source, migrations.filter(({ id }) => id < "0029"));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const documentCards = createPostgresDocumentCardStore();
  const adapter = { scope, documentCards, embeddingDimensions: 1536,
    uow: createPostgresUnitOfWork(source), memories: createPostgresMemoryStore(),
    placement: createPostgresTopicStore({ documentCards }),
  };
  return { ...database, adapter, topics: topicTitleProvenanceFixture(adapter) };
}

async function insertTitle(pool, id, { memoryId, revision }) {
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, $2, 1, $2, $2)", [scope.owner, id]);
  await pool.query("INSERT INTO topic_title_sources VALUES ($1, $2, $3, $4)", [scope.owner, id, memoryId, revision]);
}

function catalogTitles(catalog) {
  return new Map(catalog.items.map(({ id, title }) => [id, title]));
}

test("0029 masks old-engine inserts and renames through the backfill", migrationDbTest, async t => {
  const { pool, source, migrations, topics } = await setup(t);
  const memory = await topics.save("The memory stays available");
  await insertTitle(pool, "legacy-rename", memory);
  await insertTitle(pool, "legacy-memory", memory);
  await applyMigrations(source, migrations.filter(({ id }) => id < "0030"));
  await insertTitle(pool, "legacy-new", memory);
  await pool.query("INSERT INTO topic_title_card_provenance VALUES ($1, 'legacy-rename', '[]', false)", [scope.owner]);
  await pool.query("UPDATE topics SET title = 'unchecked rename' WHERE id = 'legacy-rename'");

  const before = catalogTitles(await topics.catalog());
  await applyMigrations(source, migrations);
  const after = catalogTitles(await topics.catalog());
  assert.deepEqual({
    insert: [before.get("legacy-new"), after.get("legacy-new")],
    rename: [before.get("legacy-rename"), after.get("legacy-rename")],
  }, { insert: [null, null], rename: [null, null] });
  assert.equal(after.get("legacy-memory"), "legacy-memory");
});

for (const evidence of ["membership", "placement", "personal card", "placed card", "orphan amendment"]) {
  test(`backfill masks a legacy title with ${evidence} evidence`, migrationDbTest, async t => {
    const { pool, source, migrations, topics, adapter } = await setup(t);
    const memory = await topics.save("Linked memory survives");
    const live = evidence === "placed card" || evidence === "personal card";
    const { cardId, contentHash } = live ? await topics.card("legacy-card", memory)
      : { cardId: "legacy-card", contentHash: "legacy-hash" };
    await insertTitle(pool, "legacy-card-title", memory);
    if (evidence === "membership" || evidence === "placed card") {
      await pool.query("INSERT INTO card_topics (user_id, card_id, topic_id, content_hash) VALUES ($1, $2, 'legacy-card-title', $3)",
        [scope.owner, cardId, contentHash]);
    }
    if (evidence === "placement" || evidence === "placed card") {
      await pool.query("INSERT INTO card_placements (user_id, card_id, content_hash, status) VALUES ($1, $2, $3, $4)",
        [scope.owner, cardId, contentHash, evidence === "placed card" ? "filed" : "unfiled"]);
    }
    if (evidence === "orphan amendment") {
      await pool.query(`INSERT INTO core_document_card_amendments (user_id, card_id, amendment_id,
        date, sentence, quote, source_client, source_session_id, source_message_id)
        VALUES ($1, $2, 'legacy-amendment', CURRENT_DATE, 'Text', 'Quote', 'mcp', 'session', 'message')`,
      [scope.owner, cardId]);
    }
    await applyMigrations(source, migrations);
    assert.deepEqual((await pool.query(
      "SELECT card_sources FROM topic_title_card_provenance WHERE user_id = $1 AND topic_id = 'legacy-card-title'",
      [scope.owner])).rows, []);
    const before = catalogTitles(await topics.catalog()).get("legacy-card-title");
    if (live) {
      await topics.write(tx => adapter.documentCards.purgeById(tx, scope, cardId, "forget"));
      const { rows: [card] } = await pool.query("SELECT tombstoned FROM document_cards WHERE scope_id = $1 AND id = $2",
        [scope.owner, cardId]);
      assert.equal(card?.tombstoned, true);
    }
    const survivor = await topics.read(tx => adapter.memories.get(tx, scope, memory.memoryId));
    assert.equal(survivor?.id, memory.memoryId);
    const after = catalogTitles(await topics.catalog()).get("legacy-card-title");
    assert.deepEqual([before, after], [null, null]);
  });
}

for (const path of ["memory placement", "card placement", "join", "full", "rename"]) {
  test(`new-engine ${path} sets the transaction-local title proof marker`, migrationDbTest, async t => {
    const { pool, topics, adapter } = await setup(t, true);
    await pool.query(`
      CREATE TABLE observed_titles (topic_id text, title text, setting text, operation text);
      CREATE FUNCTION observe_title_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO observed_titles VALUES (NEW.id, NEW.title, current_setting('cairn.topic_title_proof', true), TG_OP);
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER observe_title_write AFTER INSERT OR UPDATE OF title ON topics
        FOR EACH ROW EXECUTE FUNCTION observe_title_write();
    `);
    if (path === "memory placement") {
      const topic = await topics.topic("Memory title", { newIsland: "Memory island" });
      assert.equal(catalogTitles(await topics.catalog()).get(topic.id), topic.title);
      assert.equal((await topics.snapshot()).islands.find(({ id }) => id === topic.islandId)?.title, "Memory island");
    } else if (path === "card placement") {
      const group = await topics.group("tombstone");
      assert.equal(catalogTitles(await topics.catalog()).get(group.topic.id), group.topic.title);
      assert.equal((await topics.snapshot()).islands.find(({ id }) => id === group.island.id)?.title, group.island.title);
    } else {
      await verifyRegroupCardEvidence(adapter, path);
    }
    const { rows } = await pool.query("SELECT setting, operation FROM observed_titles");
    assert.ok(rows.length >= 2);
    if (path === "rename") assert.ok(rows.some(({ operation }) => operation === "UPDATE"));
    assert.deepEqual([...new Set(rows.map(({ setting }) => setting))], ["on"]);
  });
}
