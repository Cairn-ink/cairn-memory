import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { copyFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { documentCardVisible } from "@cairn-ink/core/routing";

// Defeat just the new caches in a copy of the same store. Instrument the
// actual miss paths, leaving the SQL, policy and card writer unchanged.
const probe = globalThis.__cardLockProbe = { fresh: false };
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes("/adapter-sqlite/src/")) return loaded;
    let source = Buffer.from(loaded.source).toString();
    if (url.endsWith("/port-scope.mjs")) {
      source = source.replace("if (!call) return db.prepare(receiptSQL[key]);",
        "if (globalThis.__cardLockProbe.fresh || !call) return db.prepare(receiptSQL[key]);");
    }
    // The lexical writer starts with a one-card chunk. Count only that check.
    if (url.endsWith("/context-lexical.mjs")) {
      const call = "const { rows } = await visibleSqliteCardRows(loadCards, tx, scope, chunk, chunkStopped, false, true);";
      assert.ok(source.includes(call));
      source = source.replace(call, `
        globalThis.__cardLockProbe.work = globalThis.__cardLockProbe.first;
        delete globalThis.__cardLockProbe.first;
        ${call}
        delete globalThis.__cardLockProbe.work;`);
    }
    if (url.endsWith("/read-memo.mjs")) {
      const anchors = [/\b(cardMemo|cardHashes) = enabled \?/u, "const digest = () => createHmac",
        '.update(input).digest("hex");', "export function withCardMemo(enabled, read) {"];
      for (const anchor of anchors) assert.ok(anchor instanceof RegExp ? anchor.test(source) : source.includes(anchor));
      // depth counts enabled frames on the stack, so a probe can tell it ran inside one.
      source = source.replace(anchors[0], "$1 = enabled && !globalThis.__cardLockProbe.fresh ?")
        .replace(anchors[1], `const digest = () => {
          globalThis.__cardLockProbe.work?.hash.push(secret.toString("hex") + ":" + input);
          return createHmac`)
        .replace(anchors[2], '.update(input).digest("hex"); };')
        .replace(anchors[3], `export function withCardMemo(enabled, read) {
          const probe = globalThis.__cardLockProbe;
          if (enabled) probe.depth = (probe.depth ?? 0) + 1;
          try { return probedCardMemo(enabled, read); }
          finally { if (enabled) probe.depth--; }
        }
        function probedCardMemo(enabled, read) {`);
    }
    return { ...loaded, source };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { scratch, sha256, seedFact }, { decodeJson },
  { sessionHasher }, { withCardMemo }, { hasRawFence }, { scopeKey }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"),
  import("../src/memory-rows.mjs"), import("../src/suppressions.mjs"), import("../src/read-memo.mjs"),
  import("../src/raw-lineage.mjs"), import("../src/storage-values.mjs"),
]).finally(() => hook.deregister());

const a = { owner: "writer", namespace: null };
const b = { ...a, namespace: "project\0root" };
const client = "fixture";
const sessionId = "leaf";
const messages = ["First observation.", "Second observation."].map((content, i) =>
  ({ id: "turn-" + i, role: "user", occurredAtMs: i + 1, content }));
const sources = messages.map(message => ({ client, sessionId, messageId: message.id }));
const write = (adapter, body) => adapter.uow.run(a.owner, { pauseLock: true }, body);
const memory = text => ({ text, textHash: "sha256:" + sha256(text.toLowerCase()), kind: "fact",
  origin: "explicit", confidence: 1, embedding: null, source: { kind: "import", client: null, sessionId: null } });

async function open(path) {
  const backend = await openStorage(path);
  const adapter = createSqliteAdapter(backend, { now: () => 100, monotonicMs: () => 0,
    capabilities: { documentCards: true, contextRead: true } });
  return { adapter, port: backend.port };
}

async function seed(path) {
  const { adapter } = await open(path);
  const { raw, documentCards, memories, capture } = adapter;
  try {
    const forgotten = await write(adapter, async tx => {
      const key = { scope: a, client, sessionId, eventId: "event", payloadDigest: "a".repeat(64) };
      for (const turn of [{ ...key, scope: b, sessionId: "root", eventId: "root" }, key]) {
        assert.equal((await raw.archive(tx, turn, messages)).archived, 2);
        await raw.recordLineage(tx, turn, messages);
        await raw.fenceSession(tx, turn.scope, { client, sessionId: "unrelated" });
      }
      await capture.admit(tx, key, messages);
      const { token } = await capture.claim(tx, key, messages, { leaseMs: 100 });
      await capture.assertEligible(tx, key, [0, 1]);
      const { text: content, ...row } = memory("A live observation.");
      const result = await capture.finish(tx, token, [{ ...row, content, receipts: sources.map((source, i) =>
        ({ ...source, role: "user", occurredAtMs: i + 1 })) }]);
      const put = async (id, scope, sourceMemories, sentences = []) => {
        const body = "Observation notes for " + id;
        assert.equal((await documentCards.put(tx, scope, { id, scope, title: "Journal", body, origin: "manual",
          contentHash: sha256(body), date: null, sourceMessage: null, sourceMemories, sentences, stale: [] })).status, "inserted");
      };
      await put("active", a, result.memories, sources.map((source, i) => ({ start: i * 10, end: i * 10 + 9, source })));
      await put("active", b, [], [{ start: 0, end: 9, source: { ...sources[0], sessionId: "root" } }]);
      const add = async (id, text, receipts = []) => {
        const link = await memories.insert(tx, a, memory(text), receipts, 1);
        await put(id, a, [link]);
        return link.id;
      };
      await add("masked", "The workshop opens at seven.", [{ client, sessionId: "office", messageId: "contact",
        role: "user", occurredAtMs: 1, excerpt: "The kiln contact is fixture@example.net." }]);
      await add("suppressed", "Confidential itinerary.");
      return add("forgotten", "Old location.");
    });
    await seedFact(adapter, { ...a, kind: "identity", origin: "forget", actionId: "forgot", memoryId: forgotten });
    for (const [actionId, text, maskedSpans] of [["mask", "The kiln contact is [REDACTED].", 1], ["hide", "Confidential itinerary."]]) {
      await seedFact(adapter, { ...a, kind: "text", origin: "edit", mode: "exact", actionId,
        text: { digests: [await coreDigest(text)], ...(maskedSpans && { maskedSpans }) } });
    }
  } finally { await adapter.close(); }
}

function count(t) {
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (/^SELECT (?:1 FROM cairn_raw_fences WHERE owner_id = \? AND namespace_key|DISTINCT namespace_key, session_hash FROM cairn_raw_anchors|\* FROM cairn_raw_messages WHERE owner_id|id, revision, historical, created_at_ms|messages, result)/u.test(sql)) {
      probe.work?.sql.push(sql);
    }
    return prepare.call(this, sql);
  });
  return async (run, slot = "work") => {
    const work = probe[slot] = { sql: [], hash: [] };
    try { await run(); }
    finally { delete probe.work; delete probe.first; }
    return work;
  };
}

async function verdicts(adapter, tx, target, originalOnly, ids = ["active"]) {
  const refs = ids.map(id => ({ type: "card", namespace: target.namespace, id }));
  const inputs = await adapter.documentCards.visibilityInputs(tx, target, refs, { originalOnly });
  return Promise.all(inputs.map(async input => input && {
    visible: (await documentCardVisible(input)).visible, states: [...input.memoryStates.values()].map(row => row.status),
  }));
}

test("same A/B/A verdicts and lexical postings with fresh statements and hashes", async t => {
  const files = [scratch(), scratch()];
  t.after(() => files.forEach(file => file.remove()));
  await seed(files[0].path);
  copyFileSync(files[0].path, files[1].path);
  const measure = count(t);
  async function run(file, fresh) {
    const { adapter, port } = await open(file.path);
    probe.fresh = fresh;
    try {
      const checks = await write(adapter, async tx => {
        const values = [];
        for (const scope of [a, b, a]) {
          for (const original of [true, false]) values.push(await verdicts(adapter, tx, scope, original,
            scope === a ? ["active", "forgotten", "masked", "suppressed"] : ["active"]));
        }
        return values;
      });
      const work = await measure(() => adapter.contextRead.prepareLexical(
        { owner: a.owner, namespaces: [null], accessGenerations: [1] }, { types: ["card"], intent: "current" }, {}), "first");
      const rows = await adapter.uow.run(a.owner, { readOnly: true }, tx => port(tx, a.owner, {}, db => ({
        cards: db.prepare("SELECT * FROM cairn_document_cards ORDER BY namespace_key, id").all(),
        documents: db.prepare("SELECT namespace_key, id, revision, token_length FROM cairn_context_documents ORDER BY id").all(),
        postings: db.prepare("SELECT id, term, frequency FROM cairn_context_terms ORDER BY id, term").all(),
      })));
      return { checks, rows, work };
    } finally { probe.fresh = false; await adapter.close(); }
  }
  const cached = await run(files[0], false), fresh = await run(files[1], true);
  assert.deepEqual(cached.checks, fresh.checks);
  assert.deepEqual(cached.rows, fresh.rows);
  assert.ok(cached.rows.postings.length > 0);
  assert.deepEqual(cached.checks[0].map(item => item?.visible), [true, false, true, false]);
  assert.equal(cached.checks[1][2]?.visible, false);
  assert.equal(cached.checks[2][0]?.visible, true);
  assert.deepEqual(cached.checks.slice(0, 2), cached.checks.slice(4));
  assert.equal(new Set(cached.work.sql).size, 6);
  for (const key of ["sql", "hash"]) {
    const actual = cached.work[key], reference = fresh.work[key];
    assert.deepEqual(new Set(actual), new Set(reference), key);
    assert.ok(actual.length > 0 && actual.length < reference.length, key + " work drops");
    assert.equal(actual.length, new Set(actual).size, key + " once per distinct input");
  }
});

test("a writer sees new fences immediately and the next run prepares again", async t => {
  const file = scratch();
  t.after(file.remove);
  await seed(file.path);
  const { adapter, port } = await open(file.path);
  t.after(() => adapter.close());
  const measure = count(t);
  const hash = adapter.hashSessionKey(a, client, sessionId);
  const fenced = tx => port(tx, a.owner, {}, db => hasRawFence(db, a, hash));
  const set = (tx, sql) => port(tx, a.owner, { write: true }, db => db.prepare(sql).run(...scopeKey(a), hash).changes);
  const check = tx => verdicts(adapter, tx, a, true);
  let initial;
  await write(adapter, async tx => {
    initial = await measure(() => check(tx));
    const repeated = await measure(() => check(tx));
    assert.equal(repeated.sql.length, 0);
    assert.deepEqual(repeated.hash, initial.hash);
    assert.equal(await fenced(tx), false);
    assert.equal(await set(tx, "INSERT INTO cairn_raw_fences VALUES (?, ?, ?)"), 1);
    assert.equal(await fenced(tx), true, "a fence inserted in this transaction must be visible");
    assert.deepEqual(await check(tx), [null]);
  });
  await write(adapter, async tx => {
    const next = await measure(() => fenced(tx));
    assert.equal(next.sql.length, 1, "a new transaction must prepare its own fence lookup");
    assert.equal(await fenced(tx), true);
    assert.deepEqual(await check(tx), [null]);
    await set(tx, "DELETE FROM cairn_raw_fences WHERE owner_id = ? AND namespace_key = ? AND session_hash = ?");
  });
  await write(adapter, async tx => {
    const next = await measure(async () => assert.equal((await check(tx))[0]?.visible, true));
    assert.deepEqual(next, initial, "committed deletion and fresh statements and memo entries");
  });
});

test("equal session input under two keys, and every JSON decode is a fresh object", () => {
  const first = sessionHasher("01".repeat(32)), second = sessionHasher("02".repeat(32));
  const expected = second(a, client, sessionId);
  withCardMemo(true, () => {
    first(a, client, sessionId);
    assert.equal(second(a, client, sessionId), expected, "the session hash must include key material");
  });
  // Core keys WeakMaps by decoded objects, and erasure edits decoded messages.
  const body = '{"source":{"ids":["turn"]}}';
  withCardMemo(true, () => {
    const one = decodeJson(body), two = decodeJson(body);
    assert.notEqual(one, two, "each consumer gets its own decoded object");
    assert.notEqual(one.source, two.source, "nested decoded objects are not shared");
    assert.equal(Object.isFrozen(one.source), false, "decoded objects stay mutable");
    one.source.ids.push("other");
    assert.deepEqual(two.source.ids, ["turn"]);
  });
});

test("code that runs from the stop callback never sees the check's memo", async t => {
  const file = scratch();
  t.after(file.remove);
  await seed(file.path);
  let tick;
  const backend = await openStorage(file.path);
  const adapter = createSqliteAdapter(backend, { now: () => 100, monotonicMs: () => (tick?.(), 0),
    capabilities: { documentCards: true, contextRead: true } });
  t.after(() => adapter.close());
  const other = { owner: "other", namespace: null };
  await adapter.uow.run(other.owner, { pauseLock: true }, tx => adapter.memories.insert(tx, other, memory("A note."), [], 1));
  // A reader of another owner, entered synchronously from the clock.
  let release, enter, readerTx;
  const held = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { enter = resolve; });
  const reader = adapter.uow.run(other.owner, { readOnly: true }, async tx => {
    readerTx = tx;
    enter(AsyncLocalStorage.snapshot());
    await held;
  });
  const runHere = await ready;
  let digests = 0, counting = false;
  const createHmac = crypto.createHmac;
  t.mock.method(crypto, "createHmac", function (...args) {
    if (counting) digests++;
    return createHmac.apply(this, args);
  });
  syncBuiltinESMExports();
  t.after(syncBuiltinESMExports);
  const pairs = [], hashes = [];
  let inside = 0;
  tick = () => {
    if (counting) return;
    if (probe.depth > 0) inside++;
    const page = () => runHere(() => adapter.memories.exportPage(readerTx, other, { cursor: null, limit: 1 }));
    pairs.push([page(), page()]);
    counting = true;
    digests = 0;
    try {
      adapter.hashSessionKey(other, client, "probe");
      adapter.hashSessionKey(other, client, "probe");
    } finally { counting = false; }
    hashes.push(digests);
  };
  try {
    await adapter.contextRead.prepareLexical({ owner: a.owner, namespaces: [null], accessGenerations: [1] },
      { types: ["card"], intent: "current" }, {});
  } finally { tick = undefined; release(); }
  await reader;
  assert.ok(inside > 0, "the clock must run inside a card check at least once");
  for (const [first, second] of pairs) {
    const [one, two] = await Promise.all([first, second]);
    assert.notEqual(one.items[0].source, two.items[0].source, "the other reader decodes afresh");
    assert.equal(Object.isFrozen(one.items[0].source), false);
  }
  assert.deepEqual(new Set(hashes), new Set([2]), "code outside the check hashes afresh and adds nothing to its memo");
});

test("an erase reached from inside a card check still blanks the pending capture", async t => {
  const file = scratch();
  t.after(file.remove);
  await seed(file.path);
  const { adapter } = await open(file.path);
  t.after(() => adapter.close());
  const pending = { scope: a, client, sessionId: "pending", eventId: "pending", payloadDigest: "b".repeat(64) };
  await write(adapter, tx => adapter.capture.admit(tx, pending, messages));
  let load, erase;
  const stopped = () => {
    load ??= adapter.capture.load(tx0, pending);
    erase ??= adapter.raw.eraseSessions(tx0, a, [{ client, sessionId: pending.sessionId }]);
    return false;
  };
  let tx0;
  await write(adapter, async tx => {
    tx0 = tx;
    const inputs = await adapter.documentCards.visibilityInputs(tx, a, [{ type: "card", namespace: null, id: "active" }],
      { originalOnly: true, stopped });
    assert.equal(inputs.length, 1);
    assert.ok(erase, "the erase must start inside the check");
    await load;
    await erase;
  });
  const after = await adapter.uow.run(a.owner, { readOnly: true }, tx => adapter.capture.load(tx, pending));
  assert.deepEqual(after.messages.map(message => message.content), ["", ""], "erased content is blank after commit");
});

test("a writer fails where the parent prepared the live-memory lookup, and a retry succeeds", async t => {
  const { LIVE_SCOPE, MEMORY_COLUMNS } = await import("../src/memory-rows.mjs");
  const target = `SELECT ${MEMORY_COLUMNS} FROM cairn_memories WHERE ${LIVE_SCOPE} AND id = ?`;
  const owner = "raw-owner", scope = { owner, namespace: null };
  const readSet = { owner, namespaces: [null], accessGenerations: [1] };
  const options = { capabilities: { contextRead: true, contextRawRead: true } };
  const session = { client, sessionId: "thread" };
  const turn = { id: "one", role: "user", content: "archive cobalt", occurredAtMs: 1 };
  const attempt = (adapter, readOnly, work) => adapter.uow.run(owner, { readOnly }, work).then(value => ({ value }),
    error => ({ code: error.code }));
  const search = tx => adapter => adapter.contextRead.raw.search(tx, readSet, "cobalt", { limit: 24, lexicalOnly: true })
    .then(found => found.turns.map(item => item.messageId));
  const calls = adapter => [
    tx => search(tx)(adapter),
    tx => adapter.contextRead.raw.revalidate(tx, readSet, []),
  ];
  // A store whose memory table no longer matches the lookup.
  const broken = scratch();
  t.after(broken.remove);
  {
    const backend = await openStorage(broken.path);
    const adapter = createSqliteAdapter(backend, options);
    try {
      await adapter.uow.run(owner, { pauseLock: true }, tx => adapter.raw.importArchive(tx, scope, session, [turn]));
      await adapter.uow.run(owner, {}, tx => backend.port(tx, owner, { write: true },
        db => db.exec("ALTER TABLE cairn_memories RENAME COLUMN legacy_hash TO old_hash")));
    } finally { await adapter.close(); }
  }
  {
    const adapter = createSqliteAdapter(await openStorage(broken.path), options);
    try {
      for (const call of calls(adapter)) {
        const reader = await attempt(adapter, true, call), writer = await attempt(adapter, false, call);
        assert.equal(reader.code, "internal_error");
        assert.deepEqual(writer, reader, "a writer fails the same way as a reader");
      }
    } finally { await adapter.close(); }
  }
  // A busy prepare on a healthy store maps to storage_busy, then the retry succeeds.
  const healthy = scratch();
  t.after(healthy.remove);
  const adapter = createSqliteAdapter(await openStorage(healthy.path), options);
  t.after(() => adapter.close());
  await adapter.uow.run(owner, { pauseLock: true }, tx => adapter.raw.importArchive(tx, scope, session, [turn]));
  const prepare = DatabaseSync.prototype.prepare;
  for (const [i, call] of calls(adapter).entries()) {
    let failures = 0;
    const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
      if (sql === target && failures++ === 0) {
        throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
      }
      return prepare.call(this, sql);
    });
    try {
      assert.deepEqual(await attempt(adapter, false, call), { code: "storage_busy" }, "busy prepare " + i);
      assert.equal(failures, 1);
    } finally { mock.mock.restore(); }
    assert.deepEqual(await attempt(adapter, false, call), { value: i === 0 ? ["one"] : true }, "retry " + i);
  }
});

test("writer scans can overlap, close early and never escape their port", async t => {
  const { sqlitePortScope, visibilityStatement } = await import("../src/port-scope.mjs");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE cairn_raw_anchors(owner_id, client_key, message_tag, proof, namespace_key, session_hash);
    INSERT INTO cairn_raw_anchors VALUES ('o','c','m','p','a','1'), ('o','c','m','p','b','2');
    BEGIN IMMEDIATE`);
  const statements = {};
  const port = () => sqlitePortScope(db, run => run(), undefined, statements);
  const first = port();
  const anchors = visibilityStatement(first.connection, "anchors");
  const scan = () => anchors.iterate("o", "c", "m", "p", "p", "", "");
  const outer = scan();
  const row = outer.next().value;
  for (const inner of scan()) {
    assert.deepEqual(inner, row);
    break;
  }
  assert.equal([...outer].length, 1);
  const pending = scan();
  assert.equal(pending.next().done, false);
  first.revoke();
  assert.throws(() => pending.next(), { code: "internal_error" });
  assert.throws(scan, { code: "internal_error" });
  const second = port();
  assert.equal([...visibilityStatement(second.connection, "anchors").iterate("o", "c", "m", "p", "p", "", "")].length, 2);
  second.revoke();
  db.exec("COMMIT");
});
