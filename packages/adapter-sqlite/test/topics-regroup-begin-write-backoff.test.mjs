import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { hostedV1Digest, regroupTopics } from "@cairn-ink/core";

const scope = { owner: "studio", namespace: null };
const initialTitle = "Firing schedule";
const changedTitle = "Revised firing schedule";
const islandTitle = "Studio operations";
const retitle = "UPDATE cairn_topics SET title = ?, title_hash = ? WHERE owner_id = ? AND id = ?";
const cacheProbe = "SELECT 'regroup reader cache' AS marker";

const observe = Symbol.for("cairn.test.regroup-begin-write-backoff");
let writer;
globalThis[observe] = key => {
  if (writer) writer[key]++;
};
const anchors = new Map([
  [new URL("../src/topics.mjs", import.meta.url).href, ["return prepared.projection;", "reused"]],
  [new URL("../src/receipt-read-safety.mjs", import.meta.url).href,
    ["const allowed = !hasRawFence(db, target,", "receiptChecks"]],
]);
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!anchors.has(url)) return loaded;
    const [anchor, key] = anchors.get(url);
    const source = Buffer.from(loaded.source).toString();
    assert.equal(source.split(anchor).length, 2, anchor);
    return { ...loaded, source: source.replace(anchor,
      `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(observe))})](${JSON.stringify(key)}); ${anchor}`) };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { scratch, seedFact, sha256 }, { regroupReadOptions }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"), import("../src/uow.mjs"),
]).finally(() => hook.deregister());

async function fixture(t) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  adapter = createSqliteAdapter(storage, { capabilities: { placement: true } });
  const { uow, placement, memories } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });

  async function fileReceipt(title, newL2Title) {
    const content = `We discussed ${title.toLowerCase()} at the studio.`;
    const address = { client: "fixture", sessionId: "workshop", messageId: title };
    const source = await uow.run(scope.owner, {}, async tx => {
      assert.equal((await adapter.raw.archive(tx, { ...address, scope, eventId: title, payloadDigest: sha256(content) },
        [{ id: title, role: "user", content, occurredAtMs: 1 }])).archived, 1);
      return memories.insert(tx, scope, { text: content, textHash: "sha256:" + sha256(content),
        source: { kind: "mcp", client: null, sessionId: null }, kind: "fact", origin: "explicit",
        confidence: 1, embedding: null }, [{ ...address, role: "user", occurredAtMs: 1 }], 2);
    });
    const { createdTopics } = await store.file({ memoryId: source.id, revision: source.revision }, {
      parentIds: [], newL1: { title, parentL2Ids: [], ...(newL2Title && { newL2Title }) },
    });
    return createdTopics.find(topic => topic.level === "L1").id;
  }

  await fileReceipt("Shared shelves", islandTitle);
  const fresh = await fileReceipt(initialTitle);
  const digest = await hostedV1Digest("An unrelated [REDACTED] note");
  assert.equal((await seedFact(adapter, { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
    text: { digests: [digest], maskedSpans: 1 } })).created, true);

  const change = [changedTitle, sha256(changedTitle.toLowerCase()), scope.owner, fresh];
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  const probe = tx => storage.port(tx, scope.owner, {}, db => {
    assert.equal(db.prepare(cacheProbe).get().marker, "regroup reader cache");
  });

  async function regroup({ beforeRefresh, beforeApply, probeReader } = {}) {
    let modelSent = false;
    let refreshed = false;
    const applyWriters = [];
    const proposals = [];
    const result = await regroupTopics({
      scope, memories, newTopicIds: [fresh],
      placement: { ...placement, applyRegroup(tx, target, revision, proposal) {
        proposals.push(proposal);
        return placement.applyRegroup(tx, target, revision, proposal);
      } },
      uow: { async run(owner, options, work) {
        if (options.readOnly || options.pauseLock) {
          if (options === regroupReadOptions && modelSent) beforeRefresh?.();
          const value = await uow.run(owner, options, async tx => {
            if (options === regroupReadOptions) await probeReader?.(tx);
            return work(tx);
          });
          if (options === regroupReadOptions && modelSent) refreshed = true;
          return value;
        }
        assert.ok(refreshed, "the apply writer starts after the prepared reader commits");
        refreshed = false;
        if (applyWriters.length === 0) await beforeApply?.();
        const counters = { reused: 0, receiptChecks: 0 };
        applyWriters.push(counters);
        return uow.run(owner, options, async tx => {
          writer = counters;
          try { return await work(tx); }
          finally { writer = undefined; }
        });
      } },
      gate: { async assertOpen() {} },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }, { startSend }) {
        return startSend(async () => {
          const topic = input.topics.find(({ title }) => title === initialTitle);
          const island = input.islands.find(({ title }) => title === islandTitle);
          assert.ok(topic && island);
          modelSent = true;
          return { assignments: [{ t: topic.id, p: [island.id] }], newIsland: null };
        });
      } },
    });
    return { result, applyWriters, proposals };
  }
  return { regroup, snapshot, path: file.path, fresh, change, read, probe };
}

async function holdWriter(t, f) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { DatabaseSync } from "node:sqlite";
    const [filename, sql, args] = process.argv.slice(1);
    const db = new DatabaseSync(filename);
    try {
      db.exec("BEGIN IMMEDIATE");
      assert.equal(db.prepare(sql).run(...JSON.parse(args)).changes, 1);
      const release = once(process, "message");
      process.send("locked");
      const [message] = await release;
      assert.equal(message, "commit");
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    process.disconnect();
  `, f.path, retitle, JSON.stringify(f.change)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [message] = await Promise.race([once(child, "message"), exited.then(([code, signal]) => {
    assert.fail(`competing writer exited before taking the lock (${code ?? signal})`);
  })]);
  assert.equal(message, "locked");
  return { commit: () => child.send("commit"), exited };
}

async function assertMoved(f, { result, applyWriters, proposals }) {
  assert.equal(applyWriters.length, 1);
  assert.equal(applyWriters[0].reused, 0, "the writer must discard the prepared projection");
  assert.ok(applyWriters[0].receiptChecks > 0, "the writer must check current receipt evidence");
  assert.deepEqual(result, { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } });
  assert.deepEqual(proposals, []);
  const topic = (await f.snapshot()).topics.find(({ id }) => id === f.fresh);
  assert.equal(topic.title, changedTitle);
  assert.deepEqual(topic.parentIds, []);
}

test("a commit during beginWrite backoff invalidates the prepared regroup projection", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const exec = DatabaseSync.prototype.exec;
  let competingWriter;
  let failedBegins = 0;
  let acquired = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    if (sql !== "BEGIN IMMEDIATE" || !competingWriter) return exec.call(this, sql);
    try {
      const result = exec.call(this, sql);
      acquired = true;
      return result;
    } catch (error) {
      assert.ok([5, 6].includes(error.errcode & 0xff));
      assert.equal(this.isTransaction, false);
      if (++failedBegins === 1) {
        // Give beginWrite the rest of this turn to enter its backoff await.
        queueMicrotask(() => competingWriter.commit());
      }
      throw error;
    }
  });
  const outcome = await f.regroup({ async beforeApply() { competingWriter = await holdWriter(t, f); } });
  assert.deepEqual(await competingWriter.exited, [0, null]);
  assert.ok(failedBegins > 0 && acquired, "beginWrite retried after the competing process committed");
  await assertMoved(f, outcome);
  t.diagnostic(JSON.stringify({ failedBegins, acquired, ...outcome.applyWriters[0] }));
});

test("a commit between reader BEGIN and its schema pin prevents projection certification", async t => {
  const f = await fixture(t);
  const other = new DatabaseSync(f.path);
  t.after(() => other.close());
  other.exec("CREATE TABLE projection_probe (value INTEGER)");
  const exec = DatabaseSync.prototype.exec;
  let arm = false;
  let writes = 0;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = exec.call(this, sql);
    if (sql === "BEGIN" && this !== other && arm) {
      arm = false;
      writes += other.prepare("INSERT INTO projection_probe VALUES (1)").run().changes;
    }
    return result;
  });
  const outcome = await f.regroup({ beforeRefresh() { arm = true; } });
  assert.equal(writes, 1);
  const [applyWriter] = outcome.applyWriters;
  assert.equal(outcome.applyWriters.length, 1);
  assert.equal(applyWriter.reused, 0, "a write between BEGIN and the schema pin invalidates certification");
  assert.ok(applyWriter.receiptChecks > 0);
  assert.equal(outcome.result.status, "applied");
  t.diagnostic(JSON.stringify({ writesBetweenBeginAndPin: writes, ...outcome.applyWriters[0] }));
});

test("a reused regroup leaves the reader statement cache enabled", async t => {
  const f = await fixture(t);
  const prepare = DatabaseSync.prototype.prepare;
  let prepares = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (sql === cacheProbe) prepares++;
    return prepare.call(this, sql);
  });
  await f.read(f.probe);
  await f.read(f.probe);
  assert.equal(prepares, 1, "the second read uses the existing native statement");
  const before = prepares;
  const outcome = await f.regroup({ probeReader: f.probe });
  await f.read(f.probe);
  assert.equal(prepares, before, "both regroup refreshes and the later read reuse the native statement");
  assert.equal(outcome.result.status, "applied");
  assert.deepEqual(outcome.applyWriters, [{ reused: 2, receiptChecks: 0 }]);
  assert.equal(outcome.proposals.length, 1);
  assert.equal((await f.snapshot()).topics.find(({ id }) => id === f.fresh).parentIds.length, 1);
  t.diagnostic(JSON.stringify({ readerNativePreparesBefore: before, readerNativePreparesAfter: prepares,
    ...outcome.applyWriters[0] }));
});
