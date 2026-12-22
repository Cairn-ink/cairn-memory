import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TOPIC_INDEX_REVISION_CASES } from "@cairn-ink/conformance/topics-index-revision";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const capabilities = { placement: true, documentCards: true };

function openScratch(t) {
  const { path, remove } = scratch();
  const adapters = [];
  t.after(async () => {
    try { for (const adapter of adapters) await adapter.close(); }
    finally { remove(); }
  });
  return async () => {
    const adapter = await openSqliteAdapter(path, { capabilities });
    adapters.push(adapter);
    return adapter;
  };
}

const forget = (adapter, memoryId) => seedFact(adapter,
  { ...scope, kind: "identity", origin: "forget", actionId: "index-revision-forget", memoryId });

for (const { title, run } of TOPIC_INDEX_REVISION_CASES) {
  test(`sqlite index revision: ${title}`, async t => {
    const adapter = await openScratch(t)();
    await run({ ...adapter, scope, otherOwner: "other", regroup: regroupTopics, forget: memoryId => forget(adapter, memoryId) });
  });
}

test("the SQLite adapter reads the revision without preparing a topic, memory, card, or fact query", async t => {
  const open = openScratch(t);
  const first = await open();
  const store = topicRegroupFixture({ ...first, scope, regroup: regroupTopics });
  await store.topic("Kept topic");
  const { memoryId } = await store.topic("Topic of a forgotten memory");
  await forget(first, memoryId);
  const { indexRevision: expected } = await store.catalog();
  await first.close();

  const adapter = await open();
  const { prepare } = DatabaseSync.prototype;
  let sqls = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    sqls.push(sql);
    return prepare.call(this, sql);
  });
  const content = /cairn_(?!index_revisions\b)\w+/gu;
  const tables = async read => {
    sqls = [];
    const revision = await adapter.uow.run(scope.owner, { readOnly: true }, read);
    assert.equal(revision, expected);
    return new Set(sqls.flatMap(sql => sql.match(content) ?? []));
  };
  assert.deepEqual([...await tables(tx => adapter.placement.indexRevision(tx, scope))], []);
  const catalog = await tables(async tx => (await adapter.placement.catalog(tx, scope, { cursor: null, limit: 1 })).indexRevision);
  assert.ok(catalog.has("cairn_topics"), "The same check sees the tables that catalog reads");
});
