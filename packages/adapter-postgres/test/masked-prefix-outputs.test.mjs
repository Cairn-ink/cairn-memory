import assert from "node:assert/strict";
import { test } from "node:test";
import { absent, clock, openService } from "../../core/test/helpers/masked-dependents.mjs";
import { prefix } from "../../core/test/helpers/masked-prefix.mjs";
import { createPostgresDocumentCardCandidates } from "../src/index.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

function hiddenMarkers(ids) {
  return ids.slice(1).flatMap((id, i) => [id, "Notebook inventory " + (i + 1), "turn" + (i + 1),
    "deck" + (i + 1) + "@example.org", "Ferry terminal contact"]);
}

test("recent, pending and lexical searches exclude the whole hidden prefix", migrationDbTest, async t => {
  const setup = await fixture(t, "prefix");
  const { storage, scope } = setup;
  const { ids, read, selection } = await prefix(setup, 32);
  const markers = hiddenMarkers(ids);
  const service = openService(storage);
  const page = { cursor: null, limit: 1 };
  assert.equal((await service.read(scope, { type: "memory", id: ids[0] })).status, "found");
  await t.test("recent and topic pending", async () => {
    absent(await read(tx => storage.recent.recent(tx, selection, page)), markers, "recent port");
    absent(await service.recent(scope, page), markers, "recent");
    absent(await read(tx => storage.placement.pending(tx, scope, { limit: 2 })), markers, "pending");
  });
  await t.test("find and recall", async () => {
    absent(await read(tx => storage.lexical.lexical(tx, selection, "notebook", 1)), markers, "lexical");
    absent(await service.find(scope, "notebook", { kinds: ["memory"], limit: 1 }), markers, "find");
    absent(await service.recall(scope, "notebook", { mode: "search", limit: 1 }), markers, "recall");
  });
});

test("card coverage and depth-one ranked refills exclude linked hidden rows", migrationDbTest, async t => {
  const setup = await fixture(t, "card-prefix");
  const { storage, scope, options } = setup;
  const { ids, read, selection, vector } = await prefix(setup, 12);
  const markers = hiddenMarkers(ids);
  const rows = await setup.dump();
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (const [i, id] of ids.entries()) {
      const cardId = "guide-" + i, body = "Inventory shelf " + i, title = "Station guide " + i;
      const { revision } = rows.find(row => row.id === id);
      const result = await storage.documentCards.put(tx, scope, {
        id: cardId, scope, origin: "manual", title, body, contentHash: clock.sha256Hex(body), date: null,
        sourceMessage: null, sourceMemories: [{ id, revision }], sentences: [], stale: [],
      }, { model: "fixture", vector });
      assert.equal(result.status, "inserted");
      if (i) markers.push(cardId, body, title);
    }
  });
  const cards = createPostgresDocumentCardCandidates({ ...options, sessionKey: options.hashSessionKey });
  absent(await read(tx => cards.vector(tx, selection, vector, "fixture", 1)), markers, "card vector");
  absent(await read(tx => cards.lexical(tx, selection, "guide", 1)), markers, "card lexical");
});

test("unrelated admissions in the same session cannot supply a cited turn", migrationDbTest, async t => {
  const setup = await fixture(t, "admissions");
  const { scope, storage } = setup;
  const service = openService(storage);
  const markers = [];
  for (let i = 0; i < 12; i++) {
    const id = "other-turn-" + i, content = "Ferry terminal contact: guest" + i + "@example.org.";
    const eventId = "other-event-" + i;
    const result = await service.enqueueCapture(scope, { client: "fixture", sessionId: "port", eventId,
      messages: [{ id, role: "user", content, occurredAtMs: i + 10 }] });
    assert.equal(result.status, "accepted");
    markers.push(id, content, eventId, "guest" + i + "@example.org");
  }
  const { ids, read, selection } = await prefix(setup, 2);
  markers.push(...hiddenMarkers(ids));
  absent(await read(tx => storage.lexical.lexical(tx, selection, "notebook", 1)), markers, "lexical");
  absent(await service.read(scope, { type: "memory", id: ids[0] }), markers, "clean archive");
});
