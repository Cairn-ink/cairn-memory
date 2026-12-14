import assert from "node:assert/strict";
import test from "node:test";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { contextEpochs, namespaceCardGenerations } from "../src/context-read-state.mjs";
import { editFixture } from "./legacy/fixtures.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const query = { types: ["card"], intent: "current", query: "alder" };
const source = { kind: "mcp", client: null, sessionId: null };
const original = { client: "desktop", sessionId: "mcp-save:report", messageId: "report" };
const alias = { ...original, client: "mcp" };
const body = "The specimen is alder. Its case is sealed.";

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
  async function card(id, text, at) {
    const result = await write(tx => storage.documentCards.put(tx, scope, {
      id, scope, title: "Field notes", body: text, contentHash: "sha256:" + sha256(text), date: null,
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
  async function reopen() {
    await storage.close();
    // Give the live postings the unversioned fence the old reader would
    // have published after withdrawal, including the post-write epochs.
    editFixture(path, db => {
      const { canonical, suppression, raw } = contextEpochs(db, set);
      const { revision } = db.prepare(`SELECT COALESCE((SELECT revision FROM cairn_index_revisions WHERE owner_id = ?), 0)
        - COALESCE((SELECT SUM(generation) FROM cairn_document_card_generations WHERE owner_id = ?), 0) AS revision`)
        .get(scope.owner, scope.owner);
      const fence = sha256(JSON.stringify([set.accessGenerations, canonical, suppression, raw, revision,
        namespaceCardGenerations(db, set)]));
      assert.equal(db.prepare(`UPDATE cairn_context_publications SET fence = ? WHERE published = 1 AND projection IN
        (SELECT projection FROM cairn_context_terms WHERE id = 'old')`).run(fence).changes, 1);
    });
    storage = await open();
    return contextReadTestService(storage);
  }
  return { storage, read, write, service, memory, archive, card, withdraw, reopen, path };
}

for (const action of ["forget", "erase"]) {
  test(`reopening an old publication after ${action} removes stale hits and counts`, async t => {
    const f = await fixture(t);
    await f.card("old", body, alias);
    await f.card("live", "A separate report about alder trees.");
    assert.equal((await f.service.findCandidates(set, query)).items.length, 2);
    await f.withdraw(action);
    const service = await f.reopen();
    const found = await service.findCandidates(set, query);
    assert.deepEqual(found.items.map(item => item.ref.id), ["live"]);
    assert.equal(found.coverage.byType.card.eligible, 1);
    assert.equal(found.coverage.byType.card.indexed, 1);
    editFixture(f.path, db => assert.equal(db.prepare("SELECT 1 FROM cairn_context_terms WHERE id = 'old'").get(), undefined));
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
