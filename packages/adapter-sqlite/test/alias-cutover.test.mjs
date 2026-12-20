import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { createMemoryService } from "@cairn-ink/core/service";
import { openMemoryCore } from "../../../core/index.mjs";
import { rationaleModel } from "../../../core/testing/rationale-model.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { editFixture, fixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, personal, prepareInput, sha256 } from "./migration-fixtures.mjs";
import { seedRawDeletion } from "./raw-migration-fixtures.mjs";

const scope = coreScope(personal);
const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const reserved = "mcp-save:legacy";
const capabilities = { contextRead: true, contextRawRead: true, documentCards: true };
const editor = { kind: "mcp", client: null, sessionId: null };
const clients = ["codex", "mcp"];
const write = (storage, fn) => storage.uow.run(scope.owner, { pauseLock: true }, fn);
const read = (storage, fn) => storage.uow.run(scope.owner, { readOnly: true }, fn);

async function cutover(t, sessionId, window = false) {
  const directory = scratch(t);
  const legacy = await fixture(directory, 29, { localPrivacy: true });
  const engine = openMemoryCore({ path: legacy.path, raw: true, rawSearch: false, model: rationaleModel() });
  const sources = {};
  try {
    for (const client of clients) {
      const eventId = "turn-" + client;
      const excerpt = client === "codex" ? "Saffron harvest record." : "Saffron planting season.";
      const receipt = { client, sessionId, eventId, role: "user", excerpt };
      const { id } = admit(engine, client === "codex" ? "Autumn harvest." : "Spring planting.", personal, [receipt]);
      sources[client] = { id, messageId: eventId, excerpt };
    }
  } finally {
    await engine.close();
  }
  // Outside the known Raw event. Legacy receipts without Raw ancestry
  // are independent until an archive appears at the same address.
  if (window) editFixture(legacy.path, db => db.prepare(
    "INSERT INTO local_raw_hide_windows VALUES (?, 'personal', '', 5000, 6000)").run(scope.owner));
  const input = prepareInput(directory, legacy);
  await createLegacyBackup(input);
  assert.equal((await migrateLegacyStore(input)).receipts, 2);
  const storage = await openSqliteAdapter(input.destination, { capabilities });
  t.after(() => storage.close());
  const api = contextReadTestService(storage);
  async function archive(client, sessionId, messageId, content) {
    const key = { scope, client, sessionId, eventId: crypto.randomUUID(), payloadDigest: sha256(content) };
    const result = await write(storage, tx => storage.raw.archive(tx, key,
      [{ id: messageId, role: "user", content, occurredAtMs: 1200 }]));
    assert.equal(result.archived, 1);
  }
  for (const client of clients) {
    const { id, messageId, excerpt } = sources[client];
    if (!window) await archive(client, sessionId, messageId, excerpt);
    const [receipt] = (await api.inspect(scope, { memoryId: id })).receipts;
    assert.equal(receipt?.excerpt, excerpt);
    assert.equal(receipt.client, client);
    assert.equal(receipt.sessionId, sessionId);
  }
  return { sources, storage, api, archive, destination: input.destination };
}

for (const client of clients) {
  for (const operation of ["fenceSession", "deleteConversation", "forget"]) {
    test(`cutover protects both spellings after ${client} ${operation}`, async t => {
      const { sources, storage, api, archive } = await cutover(t, reserved);
      const peer = client === "codex" ? "mcp" : "codex";
      const { id } = sources[peer];
      const { messageId, excerpt } = sources[client];
      // The legacy admission is a receipt, not a completed capture claim.
      // Bind the card to its other spelling, which has no receipt of its own.
      await archive(peer, reserved, messageId, excerpt);
      const address = { client, sessionId: reserved };
      const source = { ...address, client: peer, messageId };
      const cards = storage.documentCards;
      const card = await write(storage, tx => cards.put(tx, scope, {
        id: "season", scope, origin: "manual", title: "Saffron calendar", body: excerpt, date: null,
        contentHash: "sha256:" + sha256(excerpt), sourceMessage: null, sourceMemories: [], stale: [],
        sentences: [{ source, start: 0, end: excerpt.length }],
      }));
      assert.equal(card.status, "inserted");
      const controls = ["Keep saffron elsewhere."];
      await archive("codex", "ordinary", "turn", controls[0]);
      if (client === "codex") {
        controls.push("Keep saffron mobile.");
        await archive("mobile", reserved, messageId, controls.at(-1));
      }
      if (operation === "forget") {
        controls.push("Keep saffron next door.");
        await archive(peer, reserved, "neighbor", controls.at(-1));
      }
      if (operation === "forget") controls.push(sources[peer].excerpt);
      const list = async () => (await read(storage, tx => storage.raw.listRaw(tx, set, { limit: 20, cursor: null }))).items;
      const before = await list();
      assert.equal(before.length, controls.length + (operation === "forget" ? 2 : 3));
      const refs = before.filter(row => row.sessionId === reserved && clients.includes(row.client) &&
        row.messageId === messageId).map(row => row.ref);
      assert.equal(refs.length, 2);
      const context = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
        contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
      const query = { query: "saffron", types: ["card"], intent: "current" };
      const [candidate] = (await context.findCandidates(set, query)).items;
      assert.equal(candidate?.ref.id, "season");
      if (operation === "forget") {
        assert.equal((await api.forget(scope, sources[client].id, editor)).status, "forgotten");
      } else await write(storage, tx => storage.raw[operation](tx, scope, address));
      assert.deepEqual((await list()).map(row => row.content).sort(), controls.sort());
      assert.deepEqual(await read(storage, tx => storage.fence.assertVisible(tx, set, refs, "read")), []);
      const result = await read(storage, tx => storage.contextRead.raw.search(tx, set, query.query,
        { limit: 20, lexicalOnly: true }));
      assert.ok(!JSON.stringify(result.turns).includes(excerpt));
      assert.deepEqual((await context.findCandidates(set, query)).items, []);
      await assert.rejects(context.fetchEvidence(set, { refs: [candidate.ref], intent: "current" }),
        { code: "evidence_unavailable" });
      assert.deepEqual(await read(storage, tx => cards.list(tx, scope)), []);
      assert.equal(await read(storage, tx => cards.get(tx, scope, "season")), null);
      const expected = operation === "forget" ? [sources[peer].excerpt] : [];
      assert.deepEqual((await api.inspect(scope, { memoryId: id })).receipts.map(r => r.excerpt), expected);
      const ref = { type: "memory", scope, id, revision: 1 };
      const [row] = await read(storage, tx => storage.contextRead.evidence(tx, set, [ref], "current"));
      assert.deepEqual(row.receipts.map(r => r.excerpt), expected);
      for (const item of (await context.readContext(set, query)).assembly.items) {
        assert.ok(!JSON.stringify(item).includes(excerpt));
      }
      const denied = await read(storage, tx => storage.capture.deniedModelPositions(tx,
        { ...source, scope, eventId: "late", payloadDigest: sha256(excerpt) },
        [{ id: source.messageId, role: "user", content: excerpt, occurredAtMs: 1200 }]));
      assert.deepEqual(denied, [0]);
    });
  }
}

test("legacy capture refuses a replay after conversation deletion", async t => {
  const { input, deleted } = await seedRawDeletion(scratch(t));
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false, model: rationaleModel() });
  try {
    const replay = await engine.captureRaw({ ...deleted.request, eventId: "new-replay" });
    assert.equal(replay.error?.code, "conversation_deleted");
  } finally {
    await engine.close();
  }
});

test("cutover excludes legacy Raw rows in a forgotten window", async t => {
  const { input } = await seedRawDeletion(scratch(t));
  const count = editFixture(input.path, db => db.prepare("SELECT count(*) AS n FROM raw_messages").get().n);
  assert.ok(count > 0);
  await createLegacyBackup(input);
  const migrated = await migrateLegacyStore(input);
  assert.ok(migrated.dropped.rawMessages > 0);
  assert.equal(editFixture(input.destination, db => db.prepare("SELECT count(*) AS n FROM cairn_raw_messages").get().n), 0);
});

test("unknown event time protects a retained receipt independently of the receipt cap", async t => {
  const { api, sources, storage, destination, archive } = await cutover(t, "ordinary", true);
  const { id, messageId, excerpt } = sources.mcp;
  assert.equal((await api.forget(scope, sources.codex.id, editor)).status, "forgotten");
  await archive("mcp", "ordinary", messageId, excerpt);
  editFixture(destination, db => {
    const row = db.prepare("SELECT body FROM cairn_receipts WHERE memory_id=?").get(id);
    assert.equal(JSON.parse(row.body).occurredAtMs, null);
    assert.equal(db.prepare("SELECT body FROM cairn_migrated_raw_privacy WHERE kind='window'").get().body, "[5000,6000]");
  });
  const ref = { type: "memory", scope, id, revision: 1 };
  const [row] = await read(storage, tx => storage.contextRead.evidence(tx, set, [ref], "current"));
  assert.deepEqual(row.receipts, []);
  assert.deepEqual(row.receiptCoverage, { included: 0, omitted: 1, status: "budget_exhausted" });
  assert.deepEqual((await api.inspect(scope, { memoryId: id })).receipts, []);
  const { receiptCoverageReason } = await import("../src/context-read.mjs");
  assert.equal(receiptCoverageReason(row.receiptCoverage), "source-protection");
});

test("a second independent ordinary receipt remains visible after cutover and forget", async t => {
  const { api, sources } = await cutover(t, "ordinary");
  assert.equal((await api.forget(scope, sources.codex.id, editor)).status, "forgotten");
  const { receipts } = await api.inspect(scope, { memoryId: sources.mcp.id });
  assert.equal(receipts[0]?.excerpt, sources.mcp.excerpt);
});
