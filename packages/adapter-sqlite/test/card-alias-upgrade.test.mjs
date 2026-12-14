import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { contextEpochs, namespaceCardGenerations } from "../src/context-read-state.mjs";
import { forgottenMemoryMarker, forgottenSharerReceiptDenial } from "../src/receipt-identity.mjs";
import { editFixture } from "./legacy/fixtures.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const query = { types: ["card"], intent: "current", query: "alder" };
const source = { kind: "mcp", client: null, sessionId: null };
const original = { client: "desktop", sessionId: "mcp-save:report", messageId: "report" };
const alias = { ...original, client: "mcp" };
const hiddenId = "withdrawn-sample";
const hiddenTitle = "Juniper herbarium";
const body = "Alder specimen sealed.";

async function fixture(t) {
  const { path, remove } = scratch();
  const open = () => openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true } });
  let storage = await open();
  t.after(async () => {
    try { await storage.close(); }
    finally { remove(); }
  });
  const service = contextReadTestService(storage);
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  async function archive(at, root = false) {
    const key = { scope, client: at.client, sessionId: at.sessionId, eventId: at.messageId, payloadDigest: sha256(body) };
    const messages = [{ id: at.messageId, role: "user", content: body, occurredAtMs: 1200 }];
    await write(tx => storage.raw.archive(tx, key, messages));
    if (root) await write(tx => storage.raw.recordLineage(tx, key, messages));
  }
  async function memory(at, text) {
    return write(tx => storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1, source,
      embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
    }, [{ ...at, role: "user", occurredAtMs: 1200 }], 1200));
  }
  async function card(id, text, at, target = scope) {
    const result = await write(tx => storage.documentCards.put(tx, target, {
      id, scope: target, title: id === hiddenId ? hiddenTitle : "Field notes",
      body: text, contentHash: "sha256:" + sha256(text), date: null,
      origin: "manual", sourceMemories: [], stale: [], sourceMessage: null,
      sentences: at ? [{ start: 0, end: text.length, source: at }] : [],
    }));
    assert.equal(result.status, "inserted");
  }
  await archive(original);
  await archive(alias, true);
  const { id } = await memory(original, "New batteries arrived today.");
  async function withdraw(action) {
    if (action === "erase") assert.ok(await write(tx => storage.memories.erase(tx, scope, id)));
    else assert.equal((await service.forget(scope, id, source)).status, "forgotten");
  }
  async function reopen(oldFence = true) {
    await storage.close();
    // Give the live postings the unversioned fence the old reader would
    // have published after withdrawal, including the post-write epochs.
    if (oldFence) editFixture(path, db => {
      const { canonical, suppression, raw } = contextEpochs(db, set);
      const { revision } = db.prepare(`SELECT COALESCE((SELECT revision FROM cairn_index_revisions WHERE owner_id = ?), 0)
        - COALESCE((SELECT SUM(generation) FROM cairn_document_card_generations WHERE owner_id = ?), 0) AS revision`)
        .get(scope.owner, scope.owner);
      const fence = sha256(JSON.stringify([set.accessGenerations, canonical, suppression, raw, revision,
        namespaceCardGenerations(db, set)]));
      assert.equal(db.prepare(`UPDATE cairn_context_publications SET fence = ? WHERE published = 1 AND projection IN
        (SELECT projection FROM cairn_context_terms WHERE id = ?)`).run(fence, hiddenId).changes, 1);
    });
    storage = await open();
    return contextReadTestService(storage);
  }
  return { get storage() { return storage; }, read, write, service, memory, archive, card, withdraw, reopen, path };
}

async function assertCountOnly(storage, ref, visible) {
  const api = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const found = await api.findCandidates(set, query);
  assert.deepEqual(found.items, []);
  const hidden = new RegExp([hiddenId, ...hiddenTitle.split(" "), ...body.match(/\w+/g)].join("|"), "i");
  assert.doesNotMatch(JSON.stringify(found), hidden);
  const evidence = await api.fetchEvidence(set, { refs: [ref], intent: "current" }).catch(error => {
    assert.doesNotMatch(JSON.stringify({ ...error, message: error.message }), hidden);
    return error.code;
  });
  assert.equal(evidence, "evidence_unavailable");
  const context = await api.readContext(set, query);
  assert.deepEqual(context.assembly.items, []);
  assert.doesNotMatch(JSON.stringify(context), hidden);
  assert.equal(context.diagnostics.candidates.count, 0);
  // Known count-only follow-up for 0.7.6. One stale posting still counts.
  for (const coverage of [found.coverage, context.diagnostics.candidates.coverage]) {
    assert.equal(coverage.byType.card.eligible, visible + 1);
    assert.equal(coverage.byType.card.indexed, visible + 1);
  }
}

for (const action of ["forget", "erase"]) {
  test(`an old publication after ${action} counts the hidden alias without returning it`, async t => {
    const f = await fixture(t);
    await f.card(hiddenId, body, alias);
    await f.card("live", "A separate report about birch trees.");
    const warm = await f.service.findCandidates(set, query);
    assert.deepEqual(warm.items.map(item => item.ref.id), [hiddenId]);
    assert.equal(warm.coverage.byType.card.indexed, 2);
    await f.withdraw(action);
    const service = await f.reopen();
    await assertCountOnly(f.storage, warm.items[0].ref, 1);
    const live = await service.findCandidates(set, { ...query, query: "birch" });
    assert.deepEqual(live.items.map(item => item.ref.id), ["live"]);
  });

  test(`direct card evidence checks the fork's explicit-save root after ${action}`, async t => {
    const f = await fixture(t);
    const fork = { ...alias, sessionId: "fork" };
    await f.archive(fork);
    await f.card("fork", body, fork);
    const ref = { type: "card", scope, id: "fork", revision: 1, bodyRevision: 1 };
    const evidence = () => f.read(tx => f.storage.contextRead.evidence(tx, set, [ref], "current"));
    assert.equal((await evidence())[0].item.body, body);
    await f.withdraw(action);
    assert.deepEqual(await evidence(), [null]);
  });
}

test("both read span ports withhold aliases while later forget still selects the survivor's Raw", async t => {
  const f = await fixture(t);
  const { id } = await f.memory(alias, "Another independent observation.");
  const spans = f.storage.spanLineage;
  const counts = () => f.read(async tx => [
    (await spans.readSpans(tx, scope, id)).length, (await spans.resolveSpans(tx, scope, id)).length,
  ]);
  assert.deepEqual(await counts(), [1, 1]);
  await f.withdraw("forget");
  assert.deepEqual(await counts(), [0, 0]);
  assert.equal((await f.write(tx => spans.resolveSpans(tx, scope, id))).length, 1);
  assert.equal((await f.service.forget(scope, id, source)).status, "forgotten");
});

for (const action of ["forget", "erase"]) {
  test(`recovering a client in another namespace after ${action} hides the alias but leaves its count`, async t => {
    const f = await fixture(t);
    await f.card(hiddenId, body, alias);
    await f.withdraw(action);
    assert.equal((await f.write(tx => f.storage.raw.deleteConversation(tx, scope, original))).rawDeleted, 1);
    // Simulate a store with only the exact denial and no surviving desktop name.
    editFixture(f.path, db => {
      assert.equal(db.prepare("DELETE FROM cairn_legacy_denials WHERE fingerprint = ?")
        .run(forgottenMemoryMarker(original)).changes, 1);
      assert.deepEqual(db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE fingerprint LIKE 'forgotten-memory:%'")
        .all().map(row => row.fingerprint), [forgottenSharerReceiptDenial(original)]);
    });
    const api = await f.reopen(false);
    const warm = await api.findCandidates(set, query);
    assert.deepEqual(warm.items.map(item => item.ref.id), [hiddenId]);
    assert.equal(warm.coverage.byType.card.indexed, 1);
    await f.card("other", "Independent field note", { ...original, sessionId: "different" },
      { owner: scope.owner, namespace: "other" });
    await assertCountOnly(f.storage, warm.items[0].ref, 0);
    await f.reopen(false);
    await assertCountOnly(f.storage, warm.items[0].ref, 0);
  });
}
