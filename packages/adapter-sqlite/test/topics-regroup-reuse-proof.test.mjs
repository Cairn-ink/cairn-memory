import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { factIncarnationBody, hostedV1Digest, regroupTopics } from "@cairn-ink/core";

const probes = new Map([
  ["../src/topics.mjs", ["return prepared.projection;", "reused"]],
  ["../src/uow.mjs", ['const version = db.prepare("PRAGMA main.data_version")', "versionSamples"]],
  ["../src/receipt-read-safety.mjs", ["const allowed = !hasRawFence(db, target,", "receiptChecks"]],
].map(([path, probe]) => [new URL(path, import.meta.url).href, probe]));
const counterKey = Symbol.for("cairn.test.regroup-reuse-proof");
let writerCounters;
globalThis[counterKey] = counter => {
  if (writerCounters) writerCounters[counter]++;
};
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const probe = probes.get(url);
    if (!probe) return loaded;
    const [anchor, counter] = probe;
    const source = Buffer.from(loaded.source).toString();
    assert.equal(source.split(anchor).length, 2, anchor);
    return { ...loaded, source: source.replace(anchor,
      `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(counterKey))})](${JSON.stringify(counter)}); ${anchor}`) };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { createSuppressionStore }, { scratch, sha256 }, { regroupReadOptions }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("../src/suppressions.mjs"),
  import("./storage-fixtures.mjs"), import("../src/uow.mjs"),
]).finally(() => hook.deregister());

const scope = { owner: "studio", namespace: null };
const page = { cursor: null, limit: 50 };
const freshTitle = "New firing schedule";
const revisedTitle = "Updated firing schedule";
const sharedIsland = "Studio operations";
const hiddenTitle = "Private kiln notes";
const hiddenIsland = "Private inventory";
const hiddenMemory = "The private kiln inventory is kept in the bottom drawer.";
const rawText = "The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const retitleSql = "UPDATE cairn_topics SET title = ?, title_hash = ? WHERE owner_id = ? AND id = ?";
const moved = { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } };
const applied = { status: "applied", mode: "join", topicsChanged: 1, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

async function fixture(t, { documentCards = false } = {}) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  adapter = createSqliteAdapter(storage, { capabilities: { placement: true, documentCards } });
  const { uow, memories, placement } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const write = work => uow.run(scope.owner, {}, work);
  const onWriter = work => write(tx => storage.port(tx, scope.owner, { write: true }, work));
  const onOther = work => {
    const db = new DatabaseSync(file.path);
    try { return work(db); }
    finally { db.close(); }
  };
  async function fileReceipt(title, text, content, islandTitle) {
    const address = { client: "fixture", sessionId: "workshop", messageId: title };
    const memory = await write(async tx => {
      assert.equal((await adapter.raw.archive(tx, { ...address, scope, eventId: title, payloadDigest: sha256(content) },
        [{ id: title, role: "user", content, occurredAtMs: 1 }])).archived, 1);
      return memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text),
        source: { kind: "mcp", client: null, sessionId: null }, kind: "fact", origin: "explicit",
        confidence: 1, embedding: null }, [{ ...address, role: "user", occurredAtMs: 1 }], 2);
    });
    const { createdTopics } = await store.file({ memoryId: memory.id, revision: memory.revision }, {
      parentIds: [], newL1: { title, parentL2Ids: [], ...(islandTitle && { newL2Title: islandTitle }) },
    });
    return { memory, id: createdTopics.find(topic => topic.level === "L1").id,
      island: createdTopics.find(topic => topic.level === "L2")?.id };
  }
  const hidden = await fileReceipt(hiddenTitle, hiddenMemory, rawText, hiddenIsland);
  await fileReceipt("Shared shelves", "Shelves hold spare trays.", "We put trays on the shelves.", sharedIsland);
  const fresh = await fileReceipt(freshTitle, "A new kiln schedule starts Monday.", "The team revised the firing timetable.");
  // Bypass the derived topic revision so the version proof is the only fast-path fence.
  const ledger = createSuppressionStore(storage.port, adapter.hashSessionKey);
  async function mark(spelling) {
    const digest = await hostedV1Digest(spelling);
    const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
      text: { digests: [digest], maskedSpans: 1 } };
    assert.equal((await write(tx => ledger.writeFact(tx, fact, sha256(factIncarnationBody(fact))))).created, true);
  }
  await mark("The unrelated cabinet code is [REDACTED].");

  const changeArgs = [revisedTitle, sha256(revisedTitle.toLowerCase()), scope.owner, fresh.id];
  function retitle(db) {
    assert.equal(db.prepare(retitleSql).run(...changeArgs).changes, 1);
  }
  function checkpoint(db) {
    const { busy, log, checkpointed } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    assert.deepEqual({ busy, log, checkpointed }, { busy: 0, log: 0, checkpointed: 0 });
    assert.equal(statSync(file.path + "-wal").size, 0);
  }
  async function regroup(beforeApply, store = placement) {
    const counters = [];
    const requests = [];
    const proposals = [];
    let refreshed = false;
    const result = await regroupTopics({
      scope, placement: { ...store, applyRegroup(tx, target, revision, proposal) {
        proposals.push(proposal);
        return store.applyRegroup(tx, target, revision, proposal);
      } }, memories, newTopicIds: [fresh.id],
      uow: { async run(owner, options, work) {
        if (options.readOnly || options.pauseLock) {
          const value = await uow.run(owner, options, work);
          if (options === regroupReadOptions) refreshed = true;
          if (options.pauseLock) refreshed = false;
          return value;
        }
        assert.ok(refreshed, "The prepared read transaction committed before the apply writer");
        refreshed = false;
        if (counters.length === 0) await beforeApply?.();
        const counter = { reused: 0, receiptChecks: 0, versionSamples: 0 };
        counters.push(counter);
        return uow.run(owner, options, async tx => {
          writerCounters = counter;
          try { return await work(tx); }
          finally { writerCounters = undefined; }
        });
      } },
      gate: { async assertOpen() {} },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }, { startSend }) {
        requests.push(input);
        return startSend(async () => {
          const topic = input.topics.find(({ title }) => title === freshTitle);
          const island = input.islands.find(({ title }) => title === sharedIsland);
          assert.ok(topic && island);
          return { assignments: [{ t: topic.id, p: [island.id] }], newIsland: null };
        });
      } },
    });
    return { result, firstWriter: counters[0], requests, proposals };
  }
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  const readRaw = () => read(tx => adapter.raw.raw(tx, { owner: scope.owner, namespaces: [null] },
    "kiln contact", "search", { limit: page.limit }));
  return { path: file.path, placement, fresh, hidden, onWriter, onOther, read, mark, checkpoint, snapshot,
    readRaw, memories, regroup, retitle, changeArgs };
}

function assertFallback({ firstWriter }) {
  assert.equal(firstWriter.reused, 0, "The writer must discard the prepared projection");
  assert.ok(firstWriter.versionSamples > 0, "The writer must sample the current version");
  assert.ok(firstWriter.receiptChecks > 0, "The writer must run evidence-bound receipt checks");
}

async function assertRetitle(f, change) {
  const outcome = await f.regroup(change);
  assertFallback(outcome);
  assert.deepEqual(outcome.result, moved);
  assert.deepEqual(outcome.proposals, []);
  const topic = (await f.snapshot()).topics.find(({ id }) => id === f.fresh.id);
  assert.equal(topic.title, revisedTitle);
  assert.deepEqual(topic.parentIds, []);
}

test("regroup rejects a title changed by another connection in the same process", async t => {
  const f = await fixture(t);
  await assertRetitle(f, () => f.onOther(f.retitle));
});

test("regroup rejects a title changed by a separate Node process", async t => {
  const f = await fixture(t);
  await assertRetitle(f, () => {
    const pid = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { DatabaseSync } from "node:sqlite";
      const [path, sql, payload] = process.argv.slice(1);
      const db = new DatabaseSync(path);
      try { assert.equal(db.prepare(sql).run(...JSON.parse(payload)).changes, 1); }
      finally { db.close(); }
      console.log(process.pid);
    `, f.path, retitleSql, JSON.stringify(f.changeArgs)], { encoding: "utf8" }).trim();
    assert.match(pid, /^\d+$/);
    assert.notEqual(Number(pid), process.pid);
  });
});

test("regroup rejects a title changed by its own writer connection", async t => {
  const f = await fixture(t);
  await assertRetitle(f, () => f.onWriter(db => {
    const version = db.prepare("PRAGMA main.data_version").get().data_version;
    const changes = db.prepare("SELECT total_changes() AS n").get().n;
    f.retitle(db);
    assert.equal(db.prepare("PRAGMA main.data_version").get().data_version, version);
    assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changes + 1);
  }));
});

test("regroup rejects a newly masked receipt and preserves withholding on recovery", async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  assert.ok(before.topics.some(({ title }) => title === hiddenTitle));
  assert.ok(before.islands.some(({ title }) => title === hiddenIsland));
  assert.equal((await f.read(tx => f.memories.get(tx, scope, f.hidden.memory.id))).text, hiddenMemory);
  assert.ok(JSON.stringify(await f.readRaw()).includes(rawText));

  const outcome = await f.regroup(() => f.mark(maskedText));
  assertFallback(outcome);
  assert.deepEqual(outcome.result, moved);
  assert.deepEqual(outcome.proposals, []);
  const recovery = await f.regroup();
  assert.deepEqual(recovery.result, applied);
  assert.equal(recovery.proposals.length, 1);
  const delivered = await f.read(async tx => ({
    catalog: await f.placement.catalog(tx, scope, page),
    topics: await f.placement.list(tx, scope, { ...page, projection: "hosted" }),
    hiddenMembers: await f.placement.members(tx, scope, f.hidden.id, { ...page, projection: "hosted" }),
    hiddenIslandMembers: await f.placement.members(tx, scope, f.hidden.island, { ...page, projection: "hosted" }),
  }));
  const snapshot = await f.snapshot();
  const bytes = JSON.stringify([outcome.result, recovery.result, recovery.requests, recovery.proposals, delivered, await f.readRaw(),
    snapshot.topics, snapshot.islands], (_key, value) => typeof value === "bigint" ? String(value) : value);
  for (const hidden of [hiddenTitle, hiddenIsland, hiddenMemory, rawText, f.hidden.memory.id]) {
    assert.ok(!bytes.includes(hidden), "The new mask withholds the text, titles and member");
  }
  assert.deepEqual(delivered.hiddenMembers.items, []);
  assert.deepEqual(delivered.hiddenIslandMembers.items, []);
});

test("regroup rejects a title changed by writer-local schema DDL", async t => {
  const f = await fixture(t);
  await assertRetitle(f, () => f.onWriter(db => {
    const schema = db.prepare("PRAGMA main.schema_version").get().schema_version;
    const data = db.prepare("PRAGMA main.data_version").get().data_version;
    const changes = db.prepare("SELECT total_changes() AS n").get().n;
    // An added column's default changes what the projection reads without row writes.
    db.exec(`ALTER TABLE cairn_topics RENAME COLUMN title TO previous_title;
      ALTER TABLE cairn_topics ADD COLUMN title TEXT DEFAULT '${revisedTitle}'`);
    assert.ok(db.prepare("PRAGMA main.schema_version").get().schema_version > schema);
    assert.equal(db.prepare("PRAGMA main.data_version").get().data_version, data);
    assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changes);
  }));
});

test("regroup rejects another connection's write after a truncating WAL checkpoint", async t => {
  const f = await fixture(t);
  await assertRetitle(f, () => f.onOther(db => {
    f.retitle(db);
    assert.ok(statSync(f.path + "-wal").size > 0);
    f.checkpoint(db);
  }));
});

test("regroup applies the same proposal after a checkpoint without a write", async t => {
  const f = await fixture(t, { documentCards: true });
  let preparations = 0;
  const copied = { ...Object.assign({}, f.placement) };
  assert.equal(copied.prepareRegroupMasks, f.placement.prepareRegroupMasks);
  const outcome = await f.regroup(() => f.onOther(db => {
    assert.ok(statSync(f.path + "-wal").size > 0);
    f.checkpoint(db);
  }), {
    ...copied,
    catalog: () => assert.fail("Unexpected catalog read"),
    prepareRegroupMasks(tx, target, snapshot) {
      assert.equal(tx.readOnly, true);
      preparations++;
      return copied.prepareRegroupMasks(tx, target, snapshot);
    },
    async regroupSnapshot(tx, target) { return copied.regroupSnapshot(tx, target); },
  });
  assert.equal(preparations, 2, "Core reaches the SQLite hook after adapter assembly, Object.assign and spread");
  assertFallback(outcome);
  assert.deepEqual(outcome.result, applied);
  assert.equal(outcome.proposals.length, 1);
  assert.equal((await f.snapshot()).topics.find(({ id }) => id === f.fresh.id).parentIds.length, 1);
});
