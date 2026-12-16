import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { factIncarnationBody } from "@cairn-ink/core";
import { openSqliteAdapter } from "../src/index.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { fixture, sha256 } from "./storage-fixtures.mjs";

const a = { owner: "writer", namespace: "notes\0a" };
const b = { ...a, namespace: "notes\0b" };
const source = { kind: "mcp", client: null, sessionId: null };
const write = (adapter, work) => adapter.uow.run(a.owner, { pauseLock: true }, work);

function row(text) {
  return { text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit",
    confidence: 1, source, embedding: null };
}

const first = row("First note");
const second = row("Second note");
const queries = [first, second].map(({ textHash }) => ({ textHash }));

async function blocked(adapter, tx, scope) {
  return (await adapter.memories.readWritePolicy(tx, scope, queries, source, "hash")).blockedPositions;
}

// The public ports neither import individual legacy denials nor expose physical ordinals.
function denySecond(port, tx, scope) {
  return port(tx, scope.owner, { write: true }, db => {
    db.prepare("INSERT INTO cairn_legacy_denials (owner_id, namespace_key, fingerprint) VALUES (?, ?, ?)")
      .run(...scopeKey(scope), second.textHash.slice(7));
  });
}

function trackPrepares(t) {
  const prepare = DatabaseSync.prototype.prepare;
  const statements = {
    memory: /^INSERT INTO cairn_memories\b/u,
    ordinal: /^SELECT COALESCE\(MAX\(ordinal\), 0\) AS last FROM cairn_receipts/u,
    receipt: /^INSERT INTO cairn_receipts\b/u,
    inspection: /^INSERT INTO cairn_inspect_receipts\b/u,
    replay: /^SELECT i.id, i.excerpt FROM cairn_receipts r JOIN cairn_inspect_receipts/u,
    facts: /FROM cairn_suppression_facts WHERE owner_id = \? AND namespace_key = \? ORDER BY/u,
    denials: /^SELECT fingerprint FROM cairn_legacy_denials/u,
  };
  const prepared = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const normalized = sql.trim().replace(/\s+/gu, " ");
    for (const [name, pattern] of Object.entries(statements)) {
      if (pattern.test(normalized)) prepared.push(name);
    }
    return prepare.call(this, sql);
  });
  return (expected = Object.keys(statements)) => {
    assert.deepEqual(prepared.splice(0).sort(), expected.sort());
  };
}

async function save(memories, tx, scope, input) {
  const receipt = messageId => ({ client: "terminal", sessionId: "session", messageId,
    role: "user", occurredAtMs: 1, excerpt: input.text + " " + messageId });
  const receipts = [receipt("one"), receipt("two")];
  const { id, receiptIds } = await memories.insert(tx, scope, input, [receipts[0]], 1);
  const touch = evidence => memories.touchDuplicate(tx, scope, id, evidence, { confidence: 1 }, 2);
  const attached = await touch([receipts[1], receipts[0]]);
  assert.equal(attached.outcome, "changed");
  const ids = [receiptIds[0], attached.receiptIds[0]];
  assert.deepEqual(attached.receiptIds, [ids[1], ids[0]]);
  assert.deepEqual(await touch(receipts), { outcome: "touched", revision: 2, receiptIds: ids });
  return { scope, input, id, ids, receipts };
}

async function checkReceipts({ adapter, port }, tx, saved) {
  assert.equal(new Set(saved.map(entry => entry.id)).size, saved.length);
  assert.equal(new Set(saved.flatMap(entry => entry.ids)).size, 2 * saved.length);
  for (const { scope, input, id, ids, receipts } of saved) {
    const other = scope === a ? b : a;
    assert.equal((await adapter.memories.get(tx, scope, id)).text, input.text);
    assert.equal(await adapter.memories.get(tx, other, id), null);
    const { item } = await adapter.inspect.item(tx, scope, id, { limit: 10 });
    assert.equal(item.receipts.length, 2);
    assert.deepEqual(new Map(item.receipts.map(r => [r.id, r.excerpt])),
      new Map(receipts.map((r, i) => [ids[i], r.excerpt])));
    const rows = await port(tx, scope.owner, {}, db => db.prepare(`
      SELECT namespace_key, ordinal, source_key FROM cairn_receipts
      WHERE owner_id = ? AND memory_id = ? ORDER BY ordinal`).all(scope.owner, id));
    assert.deepEqual(rows.map(r => [r.namespace_key, r.ordinal, JSON.parse(r.source_key)]),
      receipts.map((r, i) => [scopeKey(scope)[1], i + 1, [r.client, r.sessionId, r.messageId]]));
  }
}

test("writer rebinds A/B/A receipt sources and rereads changed facts and denials before commit", async t => {
  const opened = await fixture();
  t.after(opened.close);
  const { adapter, port } = opened;
  const { memories, suppressions } = adapter;
  const assertPreparedOnce = trackPrepares(t);

  await write(adapter, async tx => {
    assert.deepEqual(await blocked(adapter, tx, a), []);
    await t.test("A/B/A saves keep independent receipt IDs, excerpts and ordinals", async () => {
      const saved = [
        await save(memories, tx, a, first),
        await save(memories, tx, b, row("Other note")),
        await save(memories, tx, a, second),
      ];
      await checkReceipts(opened, tx, saved);
    });

    await t.test("policy reads see a new fact and denial only in A", async () => {
      assert.deepEqual(await blocked(adapter, tx, a), []);
      const fact = { ...a, kind: "text", mode: "exact", origin: "forget", actionId: "forget-first",
        text: { digests: [{ alg: "sha256", value: first.textHash.slice(7), pipeline: "core",
          keyId: null, redactionVersion: 1 }] } };
      await suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
      assert.deepEqual(await blocked(adapter, tx, a), [0]);
      await denySecond(port, tx, a);
      assert.deepEqual(await blocked(adapter, tx, a), [0, 1]);
      assert.deepEqual(await blocked(adapter, tx, b), []);
    });
  });
  assertPreparedOnce();

  await t.test("new writers reprepare after commit and rollback", async () => {
    const answers = store => write(store, async tx => [
      await blocked(store, tx, b), await blocked(store, tx, a),
    ]);
    const committed = await answers(adapter);
    assert.deepEqual(committed, [[], [0, 1]]);
    assertPreparedOnce(["facts", "denials"]);
    let discarded;
    await assert.rejects(write(adapter, async tx => {
      discarded = await save(memories, tx, b, second);
      await denySecond(port, tx, b);
      assert.deepEqual(await blocked(adapter, tx, b), [1]);
      throw new Error("rollback fixture");
    }), /rollback fixture/u);
    assertPreparedOnce();

    await write(adapter, async tx => {
      assert.deepEqual(await blocked(adapter, tx, b), []);
      assert.deepEqual(await blocked(adapter, tx, a), [0, 1]);
      assert.equal(await memories.get(tx, b, discarded.id), null);
      const retry = await save(memories, tx, b, second);
      assert.notEqual(retry.id, discarded.id);
      await checkReceipts(opened, tx, [retry]);
    });
    assertPreparedOnce();

    // Only one adapter can reserve the file. The retry left both policies unchanged.
    await adapter.close();
    const fresh = await openSqliteAdapter(opened.path);
    try {
      assert.deepEqual(await answers(fresh), committed);
    } finally {
      await fresh.close();
    }
    assertPreparedOnce(["facts", "denials"]);
  });
});
