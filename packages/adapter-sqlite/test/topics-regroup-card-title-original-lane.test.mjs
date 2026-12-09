import assert from "node:assert/strict";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, factIncarnationBody, regroupTopics } from "@cairn-ink/core";
import { documentCardVisible } from "@cairn-ink/core/routing";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256, testAccess } from "./storage-fixtures.mjs";

async function open(t) {
  const { path, remove } = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { remove(); }
  });
  const storage = await openStorage(path);
  adapter = createSqliteAdapter(storage, { capabilities });
  const storedIsland = id => testAccess({ adapter, port: storage.port }, scope, {}, db => {
    const topics = db.prepare("SELECT * FROM cairn_topics ORDER BY id").all();
    const memberIds = topics.filter(row => JSON.parse(row.parent_ids).includes(id)).map(row => row.id);
    const rows = topics.filter(row => row.id === id || memberIds.includes(row.id));
    const island = rows.find(row => row.id === id);
    const ids = JSON.stringify(rows.map(row => row.id));
    const proofWhere = "WHERE topic_id IN (SELECT value FROM json_each(?))";
    const proofs = db.prepare("SELECT * FROM cairn_topic_title_card_provenance " + proofWhere + " ORDER BY topic_id").all(ids);
    const sources = db.prepare("SELECT * FROM cairn_topic_sources " + proofWhere + " ORDER BY topic_id, memory_id").all(ids);
    const members = db.prepare("SELECT * FROM cairn_topic_memberships " + proofWhere + " ORDER BY topic_id, memory_id").all(ids);
    const cards = db.prepare("SELECT * FROM cairn_document_card_memberships " + proofWhere + " ORDER BY topic_id, card_id").all(ids);
    return { title: island?.title, cardSources: JSON.parse(proofs.find(row => row.topic_id === id)?.card_sources ?? "null"),
      memberIds, bytes: JSON.stringify([rows, proofs, sources, members, cards]) };
  });
  return { adapter, storedIsland };
}

const scope = { owner: "owner", namespace: null };
const capabilities = { placement: true, documentCards: true };
const body = "The kiln contact is fixture@example.net.";
const maskedBody = "The kiln contact is [REDACTED].";
const title = "Workshop";
const replacement = "Kiln safety";

for (const masked of [true, false]) {
  const name = masked ? "P masked-only card" : "N forgotten card source";
  test(name, async t => {
    const { adapter, storedIsland } = await open(t);
    const { documentCards, suppressions, uow } = adapter;
    let applies = 0;
    const placement = { ...adapter.placement, async applyRegroup(...args) {
      applies++;
      return adapter.placement.applyRegroup(...args);
    } };
    const store = topicRegroupFixture({ ...adapter, placement, scope, regroup: regroupTopics });
    const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
    const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
    const source = await store.save("The kiln runs on the workshop schedule.");
    const card = { id: "kiln-guide", scope, origin: "import", title: "Kiln guide", body, contentHash: sha256(body),
      date: null, sourceMessage: null, sourceMemories: [{ id: source.memoryId, revision: source.revision }],
      sentences: [], stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    const { indexRevision } = await store.catalog();
    const { createdTopics } = await write(tx => placement.applyCardPlacement(tx, scope, {
      indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }],
    }, { items: [{ cardId: card.id, parentIds: [], newL1: {
      title: "Kiln guide", parentL2Ids: [], newL2Title: title,
    } }] }));
    const island = createdTopics.find(({ level }) => level === "L2");
    // Remove C's membership so only its title proof can freeze this island.
    assert.equal((await write(tx => placement.dropCard(tx, scope, card.id))).dropped, 1);
    assert.deepEqual(await read(tx => placement.forCard(tx, scope, card.id)), []);
    const child = await store.topic(replacement, { parentIds: [island.id] });

    // An independent repair keeps the full run eligible after the island is frozen.
    const witness = await store.topic("Old glaze notes", { newIsland: "Glaze work" });
    await store.topic("Glaze testing", { parentIds: [witness.islandId] });
    await store.erase(witness.memoryId);
    assert.equal((await store.snapshot()).islands.find(({ id }) => id === island.id).title, title);

    if (masked) {
      const fact = { ...scope, kind: "text", actionId: "mask-card", mode: "exact", origin: "edit",
        text: { digests: [await coreDigest(maskedBody)], maskedSpans: 1 } };
      await write(tx => suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact))));
    } else {
      await store.erase(source.memoryId);
    }
    const [evidence] = await read(tx => documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: card.id, namespace: null }]));
    assert.equal((await documentCardVisible({ ...evidence, sourceDisposition: undefined, maskedTextKeys: undefined })).visible, masked);
    const delivered = await documentCardVisible(evidence);
    assert.equal(delivered.visible, false);
    if (masked) assert.equal(delivered.disposition, "masked-only");
    const snapshot = await store.snapshot();
    assert.equal(snapshot.islands.find(({ id }) => id === island.id)?.title ?? null, null);
    if (!masked) assert.equal(Object.hasOwn(snapshot, "modeBasis"), false);
    const before = await storedIsland(island.id);
    assert.deepEqual(before.cardSources, [{ cardId: card.id, contentHash: card.contentHash }]);
    assert.ok(before.memberIds.includes(child.id));

    const result = await store.run(({ topics, islands }) => ({
      islands: islands.flatMap(group => {
        const members = topics.filter(topic => group.topicIds?.includes(topic.id));
        return members.length ? [{
          keepId: group.id, title: members[0].title, topicIds: members.map(({ id }) => id), nameFrom: [members[0].id],
        }] : [];
      }),
    }));
    assert.equal(result.status, "applied");
    assert.equal(result.mode, "full");
    assert.equal(store.calls(), 1);
    assert.equal(applies, 1);
    const after = await storedIsland(island.id);
    if (masked) {
      assert.equal(after.title, title, "regroup rewrote the island named by the masked-only card");
      assert.deepEqual(after.cardSources, before.cardSources);
      assert.deepEqual(after.memberIds, before.memberIds);
      assert.equal(after.bytes, before.bytes);
      assert.equal(snapshot.modeBasis.islands.find(({ id }) => id === island.id).named, true);
    } else {
      assert.equal(after.title, replacement);
      assert.deepEqual(after.memberIds, before.memberIds);
      assert.deepEqual(after.cardSources, []);
    }
  });
}
