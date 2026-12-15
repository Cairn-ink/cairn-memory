import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { registerHooks } from "node:module";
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
      source = source.replace("cardMemo = enabled ?", "cardMemo = enabled && !globalThis.__cardLockProbe.fresh ?")
        .replace("const digest = () => createHmac", `const digest = () => {
          globalThis.__cardLockProbe.work?.hash.push(secret.toString("hex") + ":" + input);
          return createHmac`)
        .replace('.update(input).digest("hex");', '.update(input).digest("hex"); };')
        .replaceAll("JSON.parse(input)", "(globalThis.__cardLockProbe.work?.json.push(input), JSON.parse(input))");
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
    const work = probe[slot] = { sql: [], hash: [], json: [] };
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

test("same A/B/A verdicts and lexical postings with fresh statements, hashes and decodes", async t => {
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
  for (const key of ["sql", "hash", "json"]) {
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
    assert.deepEqual(repeated.json, initial.json);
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

test("equal session input under two keys and deeply immutable JSON", () => {
  const first = sessionHasher("01".repeat(32)), second = sessionHasher("02".repeat(32));
  const expected = second(a, client, sessionId);
  withCardMemo(true, () => {
    first(a, client, sessionId);
    assert.equal(second(a, client, sessionId), expected, "the session hash must include key material");
  });
  const body = '{"source":{"ids":["turn"]}}';
  withCardMemo(true, () => {
    const one = decodeJson(body), two = decodeJson(body);
    assert.throws(() => one.source.ids.push("other"), TypeError, "first caller cannot mutate nested JSON");
    assert.throws(() => { two.source.ids[0] = "changed"; }, TypeError, "second caller cannot mutate nested JSON");
    assert.deepEqual(two.source.ids, ["turn"]);
  });
  assert.equal(Object.isFrozen(decodeJson(body)), false);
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
