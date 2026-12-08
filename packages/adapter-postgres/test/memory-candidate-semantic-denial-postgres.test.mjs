import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { hostedContextReadDeps } from "./hosted-context-read-fixture.mjs";
import { openRanking, owner, readSet, selection, vector } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

const query = "petrel";
const model = "fixture";
const queryVector = new Float32Array(vector(0));
const receipt = { client: "archive", sessionId: "session", messageId: "withdrawn", role: "user", occurredAtMs: 1 };
const request = { ...selection, query, semantic: true };
const coverageDenialChecks = statements => statements.filter(({ sql }) => sql.includes("AS denied_unembedded"));

async function fixture(t, { deniedModel = "older-model", deniedAxis = 0 } = {}) {
  const f = await openRanking(t);
  await f.seedOwners();
  const visible = await f.insert("Albatross migration");
  const denied = await f.insert("Petrel nesting", { axis: deniedAxis, receipts: [receipt] });
  await f.pool.query("UPDATE memories SET embedding_model = $3 WHERE user_id = $1 AND id = $2",
    [owner, denied.id, deniedModel]);
  const address = [owner, receipt.client, receipt.sessionId, receipt.messageId];
  await f.pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, $2, $3, $4)`, address);

  const embedQuery = { async embedQuery() { return { model, vector: queryVector }; } };
  const candidates = depth => f.storage.uow.run(owner, { readOnly: true }, tx =>
    f.storage.vector.vector(tx, readSet, queryVector, model, depth));
  return { ...f, visible, denied, embedQuery, candidates,
    liftDenial: () => f.pool.query(`DELETE FROM core_forgotten_sources
      WHERE user_id = $1 AND core_namespace IS NULL AND client = $2 AND session_id = $3 AND message_id = $4`, address),
  };
}

test("a source-denied memory on an older model leaves semantic find ready", migrationDbTest, async t => {
  const f = await fixture(t);
  const result = await f.service(f.embedQuery).findCandidates(readSet, request);
  assert.equal(result.channels.semantic.state, "ready");
  assert.deepEqual(result.items.map(({ ref }) => ref.id), [f.visible.id]);
  assert.equal(result.items[0].channels.lexical, null);
  assert.equal(result.items[0].channels.semantic.rank, 1);
});

test("a current-model denied memory outside the requested depth stays in both counts", migrationDbTest, async t => {
  // A zero vector ranks at distance one. A depth-one read can finish before visiting zeros.
  const f = await fixture(t, { deniedModel: model, deniedAxis: -1 });
  const { rows, coverage } = await f.candidates(1);
  assert.deepEqual(coverage, { eligible: 2, embedded: 2, complete: true });
  assert.deepEqual(rows.map(({ ref }) => ref.id), [f.visible.id]);
  assert.equal(coverageDenialChecks(f.statements).length, 0);
});

test("removing a source denial restores the current-model memory to both counts", migrationDbTest, async t => {
  const f = await fixture(t, { deniedModel: model });
  assert.deepEqual((await f.candidates(2)).coverage, { eligible: 1, embedded: 1, complete: true });
  assert.equal((await f.liftDenial()).rowCount, 1);
  const { rows, coverage } = await f.candidates(2);
  assert.deepEqual(coverage, { eligible: 2, embedded: 2, complete: true });
  assert.deepEqual(rows.map(({ ref }) => ref.id).sort(), [f.visible.id, f.denied.id].sort());
});

test("semantic find only embeds the query while a source-denied row has an older vector", migrationDbTest, async t => {
  const f = await fixture(t);
  const embedder = t.mock.fn(async () => [queryVector]);
  const embedQuery = t.mock.fn(f.embedQuery.embedQuery);
  const service = createMemoryService({
    ...hostedContextReadDeps(f.storage),
    embedder: { model, dimensions: queryVector.length, embed: embedder },
    embedQuery: { embedQuery },
  });
  await service.findCandidates(readSet, request);
  assert.deepEqual(embedQuery.mock.calls.map(({ arguments: args }) => args.slice(0, 2)), [[owner, query]]);
  assert.equal(embedder.mock.callCount(), 0);
});

test("equal coverage counts need no source-denial correction statement", migrationDbTest, async t => {
  const f = await fixture(t, { deniedModel: model });
  await f.liftDenial();
  const { coverage } = await f.candidates(2);
  assert.deepEqual(coverage, { eligible: 2, embedded: 2, complete: true });
  assert.equal(coverageDenialChecks(f.statements).length, 0);
});

test("an unembedded gap above one thousand stays incomplete without a correction statement", migrationDbTest, async t => {
  const f = await fixture(t);
  await f.pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT 'older-' || n, user_id, text, md5(n::text) || md5(n::text), kind, embedding, embedding_model, source_kind
    FROM memories CROSS JOIN generate_series(1, 1000) n WHERE user_id = $1 AND id = $2`, [owner, f.denied.id]);
  const { rows, coverage } = await f.candidates(1);
  assert.deepEqual(coverage, { eligible: 1002, embedded: 1, complete: false });
  assert.deepEqual(rows.map(({ ref }) => ref.id), [f.visible.id]);
  assert.equal(coverageDenialChecks(f.statements).length, 0);
});

test("an older-model memory hidden by both identity and source is counted once", migrationDbTest, async t => {
  const f = await fixture(t);
  const otherDenied = await f.insert("Fulmar nesting", { receipts: [receipt] });
  await f.pool.query("UPDATE memories SET embedding_model = $3 WHERE user_id = $1 AND id = $2",
    [owner, otherDenied.id, "older-model"]);
  await f.seedFact(owner, { ...f.denied.scope, origin: "forget", kind: "identity", actionId: f.denied.id, memoryId: f.denied.id });
  const { rows, coverage } = await f.candidates(1);
  assert.deepEqual(coverage, { eligible: 1, embedded: 1, complete: true });
  assert.deepEqual(rows.map(({ ref }) => ref.id), [f.visible.id]);
  assert.equal(coverageDenialChecks(f.statements).length, 1);
});
