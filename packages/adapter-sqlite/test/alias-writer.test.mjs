import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/index.mjs";
import { forgottenSharerReceiptDenial } from "../src/receipt-identity.mjs";
import { sessionHasher } from "../src/suppressions.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "garden", namespace: null };
const elsewhere = { ...scope, namespace: "outside" };
const reserved = { client: "mcp", sessionId: "mcp-save:garden" };
const ordinary = { client: "codex", sessionId: "ordinary" };
const editor = { kind: "mcp", client: null, sessionId: null };
const content = "Saffron harvest record.";
const turn = { id: "turn", role: "user", content, occurredAtMs: 1735787090000 };
const receipt = { ...ordinary, messageId: turn.id, occurredAtMs: turn.occurredAtMs, role: turn.role };
const event = source => ({ ...source, scope, eventId: crypto.randomUUID(), payloadDigest: sha256(content) });
const memory = (text, source = editor) => ({
  text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1, source, embedding: null,
});

// The storage port caches statement methods on first use. Install counters
// before opening the first adapter, and reset them around each measured call.
let count = 0, addresses = 0;
// Count executed prepared statements, excluding transaction boundaries.
for (const method of ["get", "all", "run", "iterate"]) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    count++;
    const result = original.apply(this, args);
    if (method === "all" && result.length && "session_key" in result[0] && "message_key" in result[0]) {
      addresses += result.length;
    }
    return result;
  };
  test.after(() => { StatementSync.prototype[method] = original; });
}

async function archive(storage, key, messages) {
  const result = await storage.uow.run(key.scope.owner, { pauseLock: true }, tx => storage.raw.archive(tx, key, messages));
  assert.equal(result.archived, messages.length);
}

async function fixture(t) {
  const { path, remove } = scratch();
  const open = () => openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true } });
  let storage = await open();
  t.after(async () => { try { await storage?.close(); } finally { remove(); } });
  async function reopen(edit) {
    await storage.close();
    storage = null;
    if (edit) {
      const db = new DatabaseSync(path);
      try { edit(db); } finally { db.close(); }
    }
    storage = await open();
  }
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  const list = async () => (await read(tx => storage.raw.listRaw(tx,
    { owner: scope.owner, namespaces: [null] }, { limit: 20, cursor: null }))).items;
  return { path, reopen, write, read, list, get storage() { return storage; } };
}

function oldFence(db, client, sessionId = reserved.sessionId) {
  const hash = sessionHasher(db.prepare("SELECT session_hash_key FROM cairn_store").get().session_hash_key);
  db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(scope.owner, "null", hash(scope, client, sessionId));
}

function recorder(storage) {
  const requests = [], embeddings = [];
  const api = createMemoryService({ storage, clock: assemblyClock(), config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 16_384, countTokens: () => 1,
      async call(stage, request) {
        requests.push(JSON.stringify({ stage, request }).toLowerCase());
        return { items: request.input.messages.map(({ index, content }) => ({
          kind: "fact", content, confidence: 0.9, sourceIndices: [index],
        })) };
      } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      embeddings.push(...texts.map(text => text.toLowerCase()));
      return texts.map(() => Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)));
    } },
  });
  return { api, requests, embeddings };
}

for (const queued of [false, true]) {
  test(`an old fence screens a first capture admitted ${queued ? "before" : "after"} open`, async t => {
    const f = await fixture(t);
    const selection = { ...reserved, eventId: crypto.randomUUID() };
    const input = { ...selection, messages: [turn] };
    if (queued) assert.equal((await recorder(f.storage).api.enqueueCapture(scope, input)).status, "accepted");
    await f.reopen(db => oldFence(db, "codex"));
    const { api, requests, embeddings } = recorder(f.storage);
    if (!queued) assert.equal((await api.enqueueCapture(scope, input)).status, "accepted");
    await api.runCapture(scope, selection);
    const control = { ...ordinary, eventId: crypto.randomUUID() };
    assert.equal((await api.enqueueCapture(scope, { ...control, messages: [{ ...turn, content: "Violet garden." }] })).status,
      "accepted");
    await api.runCapture(scope, control);
    for (const calls of [requests, embeddings]) assert.ok(calls.some(call => call.includes("violet")));
    assert.deepEqual([requests, embeddings].map(calls => calls.some(call => call.includes("saffron"))), [false, false]);
  });
}

test("direct fences suppress explicit writes after caller text reaches embedding", async t => {
  const f = await fixture(t);
  const { api, embeddings } = recorder(f.storage);
  const saved = await api.save(scope, "Water the garden.", editor, "fact");
  assert.equal(saved.status, "saved");
  await archive(f.storage, event(ordinary), [turn]);
  await f.write(tx => f.storage.raw.fenceSession(tx, scope, ordinary));
  for (const submit of [
    () => api.save(scope, content, editor, "fact", { receipt }),
    () => api.correct(scope, saved.item.id, saved.item.revision, content, editor, { receipt }),
  ]) {
    embeddings.length = 0;
    assert.equal((await submit()).status, "suppressed");
    assert.ok(embeddings.includes(content.toLowerCase()));
  }
  assert.deepEqual(await f.list(), []);
});

test("a replacement source resolves a fence even after that source disappears", async t => {
  const f = await fixture(t);
  await archive(f.storage, event(reserved), [turn]);
  const { id } = await f.write(tx => f.storage.memories.insert(tx, elsewhere, memory("Garden inventory."), [], Date.now()));
  const forgotten = await f.write(tx => f.storage.memories.insert(tx, scope, memory("Harvest."), [receipt], Date.now()));
  await f.write(tx => f.storage.memories.erase(tx, scope, forgotten.id));
  await f.reopen(db => {
    oldFence(db, "notebook");
    // The old writer left only the ordinary digest.
    db.prepare("DELETE FROM cairn_legacy_denials WHERE fingerprint LIKE 'alias-%'").run();
  });
  assert.deepEqual(await f.list(), []);
  const next = memory("Garden report.", { ...editor, client: "notebook", sessionId: "ordinary" });
  await f.write(tx => f.storage.memories.replaceContent(tx, elsewhere, id, 1, next, null, Date.now()));
  assert.deepEqual(await f.list(), []);
  await f.write(tx => f.storage.memories.erase(tx, elsewhere, id));
  assert.deepEqual(await f.list(), []);
  await archive(f.storage, event({ ...ordinary, client: "desktop" }), [{ ...turn, content: "Visible ordinary note." }]);
  const immediate = await f.list();
  await f.reopen();
  assert.deepEqual([immediate.length, (await f.list()).length], [1, 1]);
  assert.match(JSON.stringify(immediate), /Visible ordinary note/);
});

test("a second writer can introduce the only reserved session before a client clue", async t => {
  const f = await fixture(t);
  await f.reopen(db => oldFence(db, "notebook"));
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { openSqliteAdapter } from "${new URL("../src/index.mjs", import.meta.url)}";
    const storage = await openSqliteAdapter(process.argv[1]);
    try { await (${archive})(storage, ...JSON.parse(process.argv[2])); }
    finally { await storage.close(); }
  `, f.path, JSON.stringify([event(reserved), [turn]])], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  await archive(f.storage, { ...event({ ...ordinary, client: "notebook" }), scope: elsewhere }, [turn]);
  const immediate = await f.list();
  await f.reopen();
  assert.deepEqual([immediate, await f.list()], [[], []]);
});

test("a later legacy fence invalidates a settled scope", async t => {
  const f = await fixture(t);
  await archive(f.storage, event(reserved), [turn]);
  await f.reopen(db => oldFence(db, "codex"));
  assert.deepEqual(await f.list(), []);
  const second = { ...reserved, sessionId: reserved.sessionId + "-second" };
  await archive(f.storage, event(second), [turn]);
  assert.equal((await f.list()).length, 1);
  await f.reopen(db => oldFence(db, "codex", second.sessionId));
  assert.deepEqual(await f.list(), []);
});

test("deleting an ordinary conversation checks the scope at most once", async t => {
  let probes = 0;
  const register = DatabaseSync.prototype.function;
  t.mock.method(DatabaseSync.prototype, "function", function (name, ...args) {
    if (name === "cairn_reserved") {
      const check = args.pop();
      args.push(value => { probes++; return check(value); });
    }
    return register.call(this, name, ...args);
  });
  const f = await fixture(t);
  const count = 500;
  for (let offset = 0; offset < count; offset += 50) {
    await archive(f.storage, event(ordinary), Array.from({ length: 50 }, (_, i) => ({ ...turn, id: String(offset + i) })));
  }
  probes = 0;
  const { rawDeleted } = await f.write(tx => f.storage.raw.deleteConversation(tx, scope, ordinary));
  assert.equal(rawDeleted, count);
  assert.ok(probes <= count, `${probes} probes for ${count} messages`);
});

test("ordinary appends in a pending scope check only the new addresses", async t => {
  const f = await fixture(t);
  await archive(f.storage, event(reserved), [turn]);
  for (let i = 1; i <= 95; i++) {
    const messages = Array.from({ length: 42 + Number(i <= 9) }, (_, j) => ({ ...turn, id: i + "-" + j }));
    await archive(f.storage, event({ client: "writer" + i, sessionId: "ordinary" }), messages);
  }
  await f.reopen(db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_raw_messages").get().n, 4000);
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(scope.owner, "null",
      forgottenSharerReceiptDenial({ ...receipt, sessionId: "missing" }));
  });
  const counts = [];
  for (const id of ["first", "second"]) {
    addresses = 0;
    await archive(f.storage, event({ client: "writer1", sessionId: "ordinary" }), [{ ...turn, id }]);
    counts.push(addresses);
  }
  assert.ok(counts.every(count => count <= 1), "address rows read per append: " + counts.join(", "));
});

test("ordinary receipt replacement and capture eligibility stay within their SQL budgets", async t => {
  const f = await fixture(t);
  const { id } = await f.write(tx => f.storage.memories.insert(tx, scope, memory("Garden inventory."), [receipt], Date.now()));
  count = 0;
  await f.write(tx => f.storage.memories.replaceContent(tx, scope, id, 1, memory("Garden report."),
    [{ ...receipt, messageId: "next" }], Date.now()));
  const replacement = count;
  count = 0;
  assert.deepEqual(await f.read(tx => f.storage.capture.eligible(tx, event(ordinary), [turn])), [0]);
  assert.deepEqual([replacement, count], [16, 6]);
});

test("a known client adding an ordinary message resolves only its exact outstanding digest", async t => {
  const f = await fixture(t);
  await archive(f.storage, event(reserved), [turn]);
  await archive(f.storage, event({ ...ordinary, client: "desktop" }), [{ ...turn, id: "first", content: "Earlier planting." }]);
  const digest = forgottenSharerReceiptDenial(receipt);
  await f.reopen(db => db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)")
    .run(scope.owner, "null", digest));
  assert.doesNotMatch(JSON.stringify(await f.list()), /Saffron/);
  await archive(f.storage, event({ ...ordinary, client: "desktop" }), [{ ...turn, content: "Later planting." }]);
  assert.match(JSON.stringify(await f.list()), /Saffron/);
  await f.reopen(db => {
    assert.ok(db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id=? AND namespace_key=? AND fingerprint=?")
      .get(scope.owner, "null", "alias-resolved-v1:" + digest));
  });
  assert.match(JSON.stringify(await f.list()), /Saffron/);
});

import { checkpoint, lateClue, lateTurn } from "./alias-checkpoint.mjs";

for (const writer of ["current", "sql"]) {
  for (const order of ["receipt last", "forget last", ...(writer === "sql" ? ["new client"] : [])]) {
    for (const forget of [false, true]) {
      test(`checkpoint after ${writer} commit, ${order}, ${forget ? "removed" : "control"}`,
        t => checkpoint(t, writer, order, forget));
    }
  }
}

const clueWriters = [
  ["plain SQL while open", { writer: "sql", live: true }],
  ["plain SQL before reopen", { writer: "sql" }],
  ["a second process opened before the fence", { writer: "current" }],
  ["plain SQL without an unrelated digest", { writer: "sql", live: true, digest: false }],
];
for (const [label, options] of clueWriters) {
  for (const fenced of [true, false]) {
    test(`an old fence resolves when ${label} supplies its client name, ${fenced ? "removed" : "control"}`,
      t => lateClue(t, { ...options, fenced }));
  }
}
for (const live of [true, false]) {
  for (const fenced of [true, false]) {
    test(`a late turn from plain SQL ${live ? "while open" : "before reopen"} in an old fenced session, ${fenced ? "removed" : "control"}`,
      t => lateTurn(t, { writer: "sql", live, fenced }));
  }
}
