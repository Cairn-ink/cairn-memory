// A store of the previous engine, in which a memory was forgotten or corrected, and then the real migration.
// The previous engine noted a time window for each of these. A memory that a tool saves has no time and comes
// from no conversation, so no window can be about it.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { openMemoryCore } from "../../../core/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { legacyRawHash } from "../src/migrate/raw-privacy.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { editFixture, fixture, scratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, ok, personal, prepareInput, sha256 } from "./migration-fixtures.mjs";

const scope = coreScope(personal);
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const source = { kind: "mcp", client: null, sessionId: null };
const toolReceipt = values => ({ client: "cairn-local-mcp", sessionId: "explicit-tool", role: "user",
  eventId: randomUUID(), occurredAtMs: null, ...values });
const forgotten = "The harbour office moves to the third floor in May.";
const corrected = "The library closes on Mondays.";
const correction = "The library closes on Tuesdays.";
const kept = "The ferry leaves at nine.";

/** What the tools of the previous engine did, and then the upgrade. */
async function upgraded(t, layout, { forget, correct }) {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, layout, { localPrivacy: true }));
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false });
  let memory, library;
  try {
    const receipt = excerpt => ({ client: "cairn-local-mcp", sessionId: "explicit-tool", eventId: randomUUID(), role: "user", excerpt });
    const save = content => ok(engine.admit({ namespace: personal, memory: { content, kind: "fact" }, receipts: [receipt(content)] })).memory;
    memory = save(kept);
    if (forget) {
      const { id: memoryId, revision: expectedRevision } = save(forgotten);
      ok(engine.forget({ namespace: personal, memoryId, expectedRevision }));
    }
    if (correct) {
      const { id: memoryId, revision: expectedRevision } = save(corrected);
      ok(engine.correct({ namespace: personal, memoryId, expectedRevision, kind: "fact", content: correction, receipt: receipt(correction) }));
      library = memoryId;
    }
  } finally {
    await engine.close();
  }
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const windows = editFixture(input.destination, db => db.prepare(
    "SELECT count(*) AS n FROM cairn_migrated_raw_privacy WHERE kind = 'window'").get().n);
  assert.equal(windows > 0, forget || correct, "the previous engine's windows were carried over");
  return { path: input.destination, memory, library };
}

async function open(t, path) {
  const adapter = await openSqliteAdapter(path, { capabilities: { inspect: true, contextRead: true, rawArchive: true, placement: true } });
  t.after(() => adapter.close());
  const unexpected = () => assert.fail("no model is needed here"), countTokens = () => 1;
  const api = createMemoryService({ storage: adapter, config: { rowShingles: false },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex: async text => sha256(text),
      hmacHex: async (key, text) => createHmac("sha256", key).update(text).digest("hex") },
    gate: { assertOpen() {} }, tokens: { countTokens },
    model: { model: "synthetic", contextWindow: 4096, call: unexpected, countTokens },
    embedder: { model: "synthetic", dimensions: 2, embed: async texts => texts.map(() => new Float32Array([1, 0])) } });
  return { adapter, api };
}
const save = (api, content, receipt = toolReceipt()) => api.save(scope, content, source, "fact", { receipt });
const excerpts = async (api, memoryId) => (await api.inspect(scope, { memoryId })).receipts.map(item => item.excerpt);
const found = async (api, query) => (await api.findCandidates(readSet, { query, types: ["memory"], intent: "current", semantic: false, deadlineMs: 5000 }))
  .items.map(item => item.ref.id);

for (const layout of [29, 53]) for (const [name, before] of [
  ["nothing hidden", { forget: false, correct: false }],
  ["one memory forgotten", { forget: true, correct: false }],
  ["one memory corrected", { forget: false, correct: true }],
  ["one forgotten and one corrected", { forget: true, correct: true }],
]) test(`layout ${layout}, ${name}: the tools can save, correct and show a source after the upgrade`, async t => {
  const { path, memory, library } = await upgraded(t, layout, before);
  let first;
  for (const [opening, content] of [["right after the upgrade", "The bakery opens at seven."], ["after a restart", "My sister lives in Tainan."]]) {
    const { adapter, api } = await open(t, path);
    const saved = await save(api, content);
    assert.equal(saved.status, "saved", opening);
    const { id } = saved.item;
    assert.deepEqual(await excerpts(api, id), [content], opening);
    assert.deepEqual(await found(api, content.split(" ")[1]), [id], opening);
    const waiting = await adapter.uow.run(scope.owner, { readOnly: true }, tx => adapter.placement.pending(tx, scope, { limit: 5 }));
    assert.ok(waiting.some(item => item.memoryId === id), "it can be filed under a topic, " + opening);
    first ??= { id, revision: saved.item.revision };
    if (id !== first.id) {
      assert.deepEqual(await excerpts(api, first.id), ["The bakery opens at seven."], opening);
      const changed = await api.correct(scope, first.id, first.revision, "The bakery opens at eight.", source, { receipt: toolReceipt() });
      assert.equal(changed.item?.id, first.id, changed.status);
      assert.ok((await excerpts(api, first.id)).includes("The bakery opens at eight."));
      assert.deepEqual(await excerpts(api, memory.id), [kept]);
      for (const [id, content] of [[memory.id, "The ferry leaves at ten."], [library, "The library closes on Fridays."]]) {
        if (!id) continue;
        const { revision } = (await api.inspect(scope, { memoryId: id })).memory;
        const moved = await api.correct(scope, id, revision, content, source, { receipt: toolReceipt() });
        assert.equal(moved.item?.id, id, moved.status);
        assert.ok((await excerpts(api, id)).includes(content));
      }
    }
    for (const content of [before.forget && forgotten, before.correct && corrected].filter(Boolean))
      await assert.rejects(save(api, content), { code: "ineligible" }, opening);
    await adapter.close();
  }
});

test("the carried-over windows still cover everything that is not such a save", async t => {
  const { path } = await upgraded(t, 29, { forget: true, correct: false });
  const { adapter, api } = await open(t, path);
  const inside = editFixture(path, db => JSON.parse(db.prepare(
    "SELECT body FROM cairn_migrated_raw_privacy WHERE kind = 'window'").get().body))[0];
  for (const [name, receipt] of [
    ["a conversation with no time", toolReceipt({ client: "claude-code", sessionId: "synthetic-conversation" })],
    ["a conversation that calls itself a tool", toolReceipt({ client: "claude-code" })],
    ["a tool save with a time inside a window", toolReceipt({ occurredAtMs: inside })],
  ]) assert.equal((await save(api, `The museum shows ${name}.`, receipt)).status, "suppressed", name);
  // A memory that Cairn makes by itself, of such a conversation.
  const inferred = { client: "claude-code", sessionId: "explicit-tool" };
  assert.equal((await api.save(scope, "The museum shows masks.", { kind: "capture", ...inferred }, "fact",
    { receipt: toolReceipt(inferred) })).status, "suppressed");
  assert.equal((await save(api, "The museum shows maps.")).status, "saved");
  for (const [id, occurredAtMs] of [["no-time", null], ["inside", inside]]) {
    const messages = [{ id, role: "user", content: "The chapel has a blue door.", occurredAtMs }];
    await assert.rejects(adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.raw.importArchive(tx, scope,
      { client: "claude-code", sessionId: "synthetic-" + id }, messages)).then(result => {
      if (result.archived === 0) throw new Error("withheld");
    }), id);
  }
});

test("a message stored under the session of the tools is still compared with the windows", async t => {
  const { path } = await upgraded(t, 29, { forget: true, correct: false });
  const { adapter, api } = await open(t, path);
  const occurredAtMs = Date.now() - 86_400_000, { client, sessionId } = toolReceipt();
  assert.deepEqual(await adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.raw.importArchive(tx, scope, { client, sessionId },
    [{ id: "stored", role: "user", content: "The chapel has a blue door.", occurredAtMs }])), { archived: 1, existing: 0, withheld: 0 });
  assert.equal((await save(api, "The museum shows coins.")).status, "saved");
  // A window that ends at the very moment of that message.
  editFixture(path, db => db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, '', 'window', 'later', ?)")
    .run(...scopeKey(scope), JSON.stringify([occurredAtMs - 1000, occurredAtMs])));
  assert.equal((await save(api, "The museum shows stamps.")).status, "suppressed");
});

const rule = (db, kind, selector, body) => db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, ?, ?, ?, ?)")
  .run(...scopeKey(scope), JSON.stringify("cairn-local-mcp"), kind, selector, JSON.stringify(body));
for (const [name, deny] of [
  ["session fence", (db, id, hash) => db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(...scopeKey(scope), hash)],
  ["message part", (db, id, hash) => rule(db, "span", hash, [id, 0, 1])],
  ["event", (db, id) => rule(db, "event", id, null)],
]) test(`a forgotten ${name} still refuses a tool save`, async t => {
  const { path } = await upgraded(t, 29, { forget: true, correct: false });
  const { adapter, api } = await open(t, path);
  const receipt = toolReceipt(), { client, sessionId, eventId } = receipt;
  editFixture(path, db => deny(db, eventId, adapter.hashSessionKey(scope, client, sessionId)));
  assert.equal((await save(api, "The market sells pears.", receipt)).status, "suppressed");
});

test("a forgotten message ID still refuses a save that names it, also outside the windows", async t => {
  const { path } = await upgraded(t, 29, { forget: true, correct: false });
  const { api } = await open(t, path);
  const outside = () => toolReceipt({ client: "claude-code", occurredAtMs: Date.now() - 86_400_000 }), receipt = outside();
  editFixture(path, db => {
    const { session_hash_key: key } = db.prepare("SELECT session_hash_key FROM cairn_store").get();
    db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, ?, 'uuid', ?, 'null')").run(...scopeKey(scope),
      JSON.stringify("claude-code"), legacyRawHash(key, scope, "local-raw-forgotten-uuid-v1", "claude-code", receipt.eventId));
  });
  assert.equal((await save(api, "The market sells pears.", receipt)).status, "suppressed");
  assert.equal((await save(api, "The market sells plums.", outside())).status, "saved");
});
