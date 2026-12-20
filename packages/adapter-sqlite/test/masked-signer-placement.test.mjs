import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { corpus } from "../../core/test/helpers/masked-card-corpus.mjs";
import { absent, clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

test("a missing signer cannot turn an outstanding card offer into a durable failure", async t => {
  const file = scratch();
  t.after(() => file.remove());
  const db = await openStorage(file.path);
  const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
  t.after(() => storage.close());
  const scope = { owner: "offers", namespace: null };
  const { read, write, ids } = await corpus({ storage, scope }, { miss: true, clean: false });
  const { placement } = storage;
  const pending = () => read(tx => placement.pendingCards(tx, scope, { limit: 5, includeOfferState: true }));
  const guards = await pending();
  assert.deepEqual(guards.map(g => g.cardId).sort(), [...ids].sort());
  const key = await userFingerprintKey("synthetic-absent", scope.owner, coreFingerprintLabels);
  const text = "Passenger manifest [REDACTED].";
  const actionId = "transient";
  await seedFact(storage, { ...scope, actionId, kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest(text), await coreDigest(text, key)], maskedSpans: 1 } });
  absent(await pending(), [...ids, "dock checklist", "dock schedule", "deck@example.org"], "pending");
  await write(tx => placement.markCardsFailed(tx, scope, ids, "source_excluded", guards));
  const failures = () => read(tx => db.port(tx, scope.owner, {}, connection =>
    connection.prepare("SELECT card_id, code, attempts FROM cairn_document_card_failures").all()));
  assert.deepEqual(await failures(), []);

  // Remove only the synthetic outage. Neither the cards nor their offers are reset.
  await write(tx => db.port(tx, scope.owner, { write: true }, connection => {
    assert.equal(connection.prepare("DELETE FROM cairn_suppression_facts WHERE action_id = ?")
      .run(JSON.stringify(actionId)).changes, 1);
  }));
  const cards = await pending();
  assert.deepEqual(cards, guards);
  // Only the linked card can supply a memory proof for a new topic.
  async function place(cardId, proposal) {
    const { indexRevision } = await read(tx => placement.catalog(tx, scope, { cursor: null, limit: 1 }));
    const guard = cards.find(card => card.cardId === cardId);
    return write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards: [guard] },
      { items: [{ cardId, ...proposal }] }));
  }
  const linked = await place(ids[0], { parentIds: [], newL1: { title: "Station guides", parentL2Ids: [] } });
  const topicIds = [linked.createdTopics[0].id];
  assert.deepEqual(linked.placed, [{ cardId: ids[0], topicIds }]);
  const direct = await place(ids[1], { parentIds: topicIds });
  assert.deepEqual(direct.placed, [{ cardId: ids[1], topicIds }]);
  assert.deepEqual(await failures(), []);
});
