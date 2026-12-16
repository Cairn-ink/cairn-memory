import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { NEAR_DUPLICATE_DISTANCE } from "@cairn-ink/core";
import { cosineDistance } from "../../adapter-memory/src/cosine.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

// As in the SQLite near-target conformance fixture, retain native exact and suppression
// decisions and supply near candidates from the embeddings on the real stored rows.
function withNearMatches(memories) {
  return {
    ...memories,
    async readWritePolicy(tx, scope, batch, source, mode, editId, options) {
      const policy = await memories.readWritePolicy(tx, scope, batch, source, mode, editId, options);
      if (options?.nearDuplicate === false || !batch.some(query => query.embedding)) return policy;
      const page = await memories.exportPage(tx, scope, { cursor: null, limit: 10 });
      assert.equal(page.nextCursor, null);
      const matches = policy.matches.map((exact, position) => {
        const query = batch[position];
        if (!query.embedding) return exact;
        const near = [];
        for (const row of page.items) {
          if (row.id === editId || row.historical || !row.embedding ||
              exact.some(match => match.kind === "stored" && match.id === row.id)) continue;
          const distance = cosineDistance(query.embedding, row.embedding.vector);
          if (distance === undefined || distance > NEAR_DUPLICATE_DISTANCE) continue;
          near.push({ kind: "stored", match: "near", id: row.id, revision: row.revision,
            writeTimeUs: row.updatedAtUs, distance });
        }
        return [...exact, ...near];
      });
      return { ...policy, matches };
    },
  };
}

async function openFixture(t) {
  const file = scratch();
  let db;
  t.after(async () => {
    try { await db?.close(); }
    finally { file.remove(); }
  });
  db = await openStorage(file.path);
  const adapter = createSqliteAdapter(db, { capabilities: { supersession: true } });
  const storage = {
    ...adapter, capabilities: { ...adapter.capabilities, nearDuplicate: true },
    memories: withNearMatches(adapter.memories),
  };
  const dump = () => storage.uow.run(scope.owner, { readOnly: true }, tx => db.port(tx, scope.owner, {}, connection =>
    ["cairn_memories", "cairn_supersessions", "cairn_index_revisions"].map(table =>
      connection.prepare("SELECT * FROM " + table).all())));
  return { storage, dump };
}

const scope = { owner: "mask-replaces-fixture", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const forgottenInput = "The kiln contact email is\nfirst@example.net";
const maskedOnlyInput = "The kiln contact email is\nsecond@example.org";
const targetText = "The kiln team handles contact updates at the workshop.";
const unrelatedText = "The kiln coordinator posts office hours on the noticeboard.";
const vector = new Float32Array([1, 0, 0]);

function serviceFor(storage) {
  let now = 1_700_000_000_000;
  return createMemoryService({
    storage, config: {},
    clock: { ...assemblyClock(), nowMs: () => ++now },
    embedder: { model: "fixture", dimensions: vector.length, async embed(texts) {
      return texts.map(() => new Float32Array(vector));
    } },
    gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 },
  });
}

async function observeSave(t, service, input, options) {
  let outcome;
  try {
    outcome = { result: await service.save(scope, input, source, "fact", options), error: null };
  } catch (error) {
    const fields = Object.getOwnPropertyNames(error).filter(name => name !== "stack");
    outcome = { result: null, error: { name: error.name, ...Object.fromEntries(fields.map(name => [name, error[name]])) } };
  }
  t.diagnostic(JSON.stringify({ status: outcome.result?.status ?? null, error: outcome.error }));
  return outcome;
}

async function prepare(t) {
  const { storage, dump } = await openFixture(t);
  const service = serviceFor(storage);
  const saved = await service.save(scope, forgottenInput, source);
  assert.equal(saved.status, "saved");
  const forgotten = saved.item;
  assert.equal((await service.forget(scope, forgotten.id, source,
    { expectedRevision: forgotten.revision })).status, "forgotten");
  const snapshot = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.suppressions.snapshot(tx, scope, {}));
  assert.ok(snapshot.passages.some(({ fact }) =>
    fact.kind === "text" && fact.origin === "forget" && fact.text.maskedSpans > 0));

  const targetSave = await service.save(scope, targetText, source);
  assert.equal(targetSave.status, "saved");
  const target = targetSave.item;
  const options = { relations: { replaces: { id: target.id, expectedRevision: target.revision } } };
  const read = body => storage.uow.run(scope.owner, { readOnly: true }, body);
  async function assertNear(input) {
    const query = { textHash: "sha256:" + (await coreDigest(prepareMemoryText(input))).value, embedding: vector };
    const policy = await read(tx => storage.memories.readWritePolicy(tx, scope, [query], source, "hash"));
    assert.ok(policy.matches[0].some(match =>
      match.kind === "stored" && match.match === "near" && match.id === target.id && match.revision === target.revision));
  }
  return { storage, service, forgotten, target, options, read, assertNear, dump };
}

test("save applies original and masked forget checks with replaces", async t => {
  assert.notEqual(prepareCoreText(forgottenInput), prepareCoreText(maskedOnlyInput));
  assert.notEqual(prepareCoreText(maskedOnlyInput), prepareMemoryText(maskedOnlyInput));
  assert.equal(prepareMemoryText(forgottenInput), prepareMemoryText(maskedOnlyInput));

  let original;
  await t.test("original control", async t => {
    const { service, forgotten, options, assertNear, dump } = await prepare(t);
    await assertNear(forgotten.text);
    const before = await dump();
    original = await observeSave(t, service, forgotten.text, options);
    assert.equal(original.result?.status, "suppressed", JSON.stringify(original.error));
    assert.deepEqual(await dump(), before);
  });

  await t.test("masked-only with replaces", async t => {
    const { service, options, assertNear, dump } = await prepare(t);
    await assertNear(maskedOnlyInput);
    const before = await dump();
    const masked = await observeSave(t, service, maskedOnlyInput, options);
    assert.deepEqual(masked, original);
    assert.deepEqual(await dump(), before);
  });

  await t.test("masked-only without replaces", async t => {
    const { service, dump } = await prepare(t);
    const before = await dump();
    const masked = await observeSave(t, service, maskedOnlyInput);
    assert.deepEqual(masked, original);
    assert.deepEqual(await dump(), before);
  });

  await t.test("negative control", async t => {
    const { storage, service, target, options, read, assertNear } = await prepare(t);
    await assertNear(unrelatedText);
    const { result, error } = await observeSave(t, service, unrelatedText, options);
    assert.equal(result?.status, "saved", JSON.stringify(error));
    assert.notEqual(result.item.id, target.id);
    assert.equal(result.item.historical, false);
    assert.deepEqual(result.relations, { replaced: target.id, contradicts: [] });
    await read(async tx => {
      const predecessor = await storage.memories.get(tx, scope, target.id);
      assert.equal(predecessor.historical, true);
      assert.equal(predecessor.revision, target.revision + 1);
      assert.equal((await storage.supersession.read(tx, scope, target.id)).supersededBy, result.item.id);
    });
  });
});
