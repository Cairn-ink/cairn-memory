import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, regroupTopics, userFingerprintKey } from "@cairn-ink/core";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const original = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const cardTitle = "Kiln contact directory";
const cardText = ["The contact handles the weekend rota.", "The call sheet is in the green binder."];
const newTitle = "Kiln operating procedures";
const childTitle = "Firing logs";
const extraTitle = "Ventilation checks";
const page = { limit: 10, cursor: null };
const vector = Float32Array.from({ length: 1536 }, (_, index) => Number(index === 0));
const rowData = ({ data }) => JSON.parse(data);

async function fixture({ pool, source }, owner) {
  const scope = { owner, namespace: null };
  const key = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [key] };
  const uow = pg.createPostgresUnitOfWork(source);
  const memories = pg.createPostgresMemoryStore(options);
  const documentCards = pg.createPostgresDocumentCardStore(options);
  const placement = pg.createPostgresTopicStore({ ...options, documentCards });
  const suppressions = pg.createPostgresSuppressionStore(options);
  const { raw } = pg.createPostgresRawPorts(options);
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  const snapshot = () => read(tx => placement.regroupSnapshot(tx, scope));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);

  async function save(tx, text) {
    const { id: memoryId, revision } = await memories.insert(tx, scope, {
      text, textHash: "sha256:" + await sha256Hex(text), source: { kind: "mcp", client: null, sessionId: null },
      kind: "fact", origin: "explicit", confidence: 1, embedding: { model: "fixture", vector },
    }, [], 1);
    return { memoryId, revision };
  }

  const sourceMessage = { client: "mcp", sessionId: "kiln", messageId: "contact" };
  const { client, sessionId, messageId } = sourceMessage;
  const message = { id: messageId, role: "user", content: original, occurredAtMs: 1 };
  const { card: routed } = await buildDocumentCard(message, { scope, client,
    canonicalSessionKey: JSON.stringify([client, sessionId]) });
  assert.ok(routed);
  const body = cardText.join(" ");
  const proof = { cardId: routed.id, contentHash: "sha256:" + await sha256Hex(body) };
  const { island, opener, sourceMemory } = await write(async tx => {
    assert.deepEqual(await raw.archive(tx, { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) },
      [message]), { archived: 1 });
    const sourceMemory = await save(tx, "The workshop keeps a directory.");
    const card = { id: proof.cardId, contentHash: proof.contentHash, scope, origin: "router", title: cardTitle, body,
      date: null, sourceMessage, sourceMemories: [{ id: sourceMemory.memoryId, revision: sourceMemory.revision }],
      sentences: [], stale: [] };
    assert.equal((await documentCards.put(tx, scope, card)).status, "inserted");
    const { indexRevision } = await placement.catalog(tx, scope, page);
    const { createdTopics: [island, opener] } = await placement.applyCardPlacement(tx, scope, {
      indexRevision, cards: [proof],
    }, { items: [{ cardId: card.id, parentIds: [], newL1: { title: cardTitle, parentL2Ids: [], newL2Title: cardTitle } }] });
    assert.equal(island.level, "L2");
    assert.equal(opener.level, "L1");
    return { island, opener, sourceMemory };
  });

  // Keep every child of the tested island visible so the planner can really propose dropping it.
  assert.equal((await pool.query("DELETE FROM topic_edges WHERE user_id = $1 AND parent_id = $2 AND child_id = $3",
    [owner, island.id, opener.id])).rowCount, 1);
  function addLeaf(text, newL1) {
    return write(async tx => {
      const guard = await save(tx, text);
      const { indexRevision } = await placement.catalog(tx, scope, page);
      await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [guard] },
        { items: [{ memoryId: guard.memoryId, parentIds: [], newL1 }] });
      return guard;
    });
  }
  const leaf = await addLeaf("Log the temperature after every firing.", { title: childTitle, parentL2Ids: [island.id] });
  await addLeaf("Inspect the vent before each firing.", { title: extraTitle, parentL2Ids: [] });
  // Overflow makes the fixture eligible for full regroup while every title is still visible.
  for (let index = 1; index <= MAX_ISLANDS; index++) {
    await addLeaf(`The shelf has inventory bin ${index}.`, { title: `Inventory bin ${index}`, parentL2Ids: [],
      newL2Title: `Storage section ${index}` });
  }

  const readIsland = async () => (await snapshot()).islands.find(({ id }) => id === island.id);
  const cardVerdict = () => read(async tx => {
    const [input] = await documentCards.visibilityInputs(tx, scope, [{ type: "card", id: proof.cardId, namespace: null }]);
    assert.ok(input);
    const original = await documentCardVisible({ ...input, sourceDisposition: undefined, maskedTextKeys: undefined });
    const delivered = await documentCardVisible(input);
    return [original.visible, delivered.visible, delivered.reason, delivered.disposition];
  });
  const islandRows = async () => Object.fromEntries(await Promise.all(Object.entries({
    topics: "id", topic_edges: "parent_id", topic_title_sources: "topic_id", topic_title_card_provenance: "topic_id",
  }).map(async ([table, column]) => [table, (await pool.query(
    `SELECT to_jsonb(t)::text AS data, t.xmin::text AS xmin, t.ctid::text AS ctid FROM ${table} t
     WHERE user_id = $1 AND ${column} = $2 ORDER BY data`, [owner, island.id])).rows])));
  const forget = async lane => {
    const spelling = lane === "masked" ? masked : original;
    const fact = { ...scope, actionId: "forget-contact", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(spelling), await coreDigest(spelling, key)],
        ...(lane === "masked" && { maskedSpans: 1 }) } };
    await write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
  };
  return { uow, scope, memories, placement, snapshot, readIsland, cardVerdict, islandRows, forget, proof, leaf, sourceMemory };
}

test("Postgres full regroup preserves stored card titles hidden only by masking", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const db = await migrationDatabase(t);
  for (const [lane, proposal] of [["masked", "rename"], ["masked", "drop"], ["original", "rename"], ["clear", "rename"]]) {
    await t.test(`${lane} evidence with a ${proposal} proposal`, async () => {
      const f = await fixture(db, `${lane}-${proposal}`);
      const originalIsland = await f.readIsland();
      assert.equal(originalIsland.title, cardTitle);
      assert.deepEqual(originalIsland.cardSources, [f.proof]);
      assert.deepEqual(originalIsland.titleSources, [f.sourceMemory]);
      assert.equal((await f.snapshot()).islands.length, MAX_ISLANDS + 1);

      if (lane !== "clear") {
        await f.forget(lane);
        assert.deepEqual(await f.cardVerdict(), lane === "masked"
          ? [true, false, "source_withheld", "masked-only"]
          : [false, false, "source_withheld", "original-hidden"]);
        // A title hidden only by masking freezes the island out of the shown snapshot.
        assert.deepEqual(await f.readIsland(), lane === "masked"
          ? undefined : { ...originalIsland, title: null, titleSources: [], cardSources: [] });
      }
      const before = await f.islandRows();
      for (const [table, rows] of Object.entries(before)) assert.equal(rows.length, 1, table);
      assert.deepEqual(rowData(before.topic_title_card_provenance[0]).card_sources, [f.proof]);

      let calls = 0;
      const result = await regroupTopics({
        uow: f.uow, scope: f.scope, memories: f.memories, placement: f.placement, gate: { async assertOpen() {} },
        model: {
          model: "fixture", contextWindow: 8192, countTokens: text => Math.ceil(text.length / 3),
          async call(stage, request) {
            calls++;
            assert.equal(stage, "regroup");
            assert.ok(request.schema.properties.islands, "the request must be for full regroup");
            const { input } = request;
            const child = input.topics.find(({ title }) => title === childTitle)?.id;
            const extra = input.topics.find(({ title }) => title === extraTitle).id;
            const target = input.islands.find(({ id }) => id === originalIsland.id);
            if (lane === "masked") {
              assert.deepEqual([child, target], [undefined, undefined], "the frozen island and its child stay out of the request");
            } else {
              assert.ok(target.topicIds.includes(child));
              assert.equal(target.title, lane === "clear" ? cardTitle : null);
              assert.equal(target.protected, undefined, "the ordinary planner must be able to drop the island");
            }
            if (lane !== "clear") {
              const serialized = JSON.stringify(request);
              for (const text of [cardTitle, ...cardText, original, masked]) {
                assert.equal(serialized.includes(text), false, "the request must omit hidden card and source text");
              }
            }
            const islands = input.islands.filter(({ title }) => title?.startsWith("Storage section "))
              .filter(({ title }) => title !== "Storage section 1")
              .map(({ id, title, topicIds }) => ({ i: id, n: title, t: topicIds, h: topicIds }));
            assert.equal(islands.length, MAX_ISLANDS - 1);
            if (proposal === "rename" && target) islands.push({ i: target.id, n: newTitle, t: [child, extra], h: [child] });
            return { islands };
          },
        },
      });
      assert.deepEqual(result, { status: "applied", mode: "full", topicsChanged: lane === "masked" ? 1 : 2,
        islandsCreated: 0, islandsRenamed: lane === "masked" ? 0 : 1, islandsDeleted: 1 });
      assert.equal(calls, 1);

      const after = await f.islandRows();
      const delivered = await f.readIsland();
      if (lane === "masked") {
        assert.deepEqual(after, before, "the frozen island and its edges and proof rows must keep their bytes and tuples");
        assert.equal(delivered, undefined);
      } else {
        assert.equal(rowData(after.topics[0]).title, newTitle);
        assert.equal(delivered.title, newTitle);
        assert.equal(delivered.topicIds.length, 2);
        if (lane === "original") {
          const proofRow = rowData(after.topic_title_card_provenance[0]);
          assert.deepEqual([proofRow.card_sources, proofRow.retired], [[], false]);
          assert.deepEqual(delivered.cardSources, []);
          const storedSources = after.topic_title_sources.map(rowData);
          assert.ok(storedSources.some(row => row.memory_id === f.leaf.memoryId && row.memory_revision === f.leaf.revision));
          assert.ok(storedSources.every(row => row.memory_id !== f.sourceMemory.memoryId));
        }
      }
    });
  }
});
