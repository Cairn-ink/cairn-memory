import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, factIncarnationBody, placePendingCards, regroupTopics } from "@cairn-ink/core";
import { documentCardVisible } from "@cairn-ink/core/routing";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function open(t) {
  const { path, remove } = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { remove(); }
  });
  adapter = await openSqliteAdapter(path, { capabilities, legacyInspectPlacements: true });
  return adapter;
}

const scope = { owner: "owner", namespace: null };
const capabilities = { placement: true, documentCards: true, inspect: true };
const page = { cursor: null, limit: 10 };
const title = "Kiln maintenance";
const original = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

for (const lane of ["masked", "original"]) {
  test(`card title delivery after ${lane} withholding`, async t => {
    const adapter = await open(t);
    const { documentCards, placement, suppressions, inspect, uow } = adapter;
    const { save, file, catalog, snapshot } = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
    const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
    const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);

    async function put(id, body, sourceMemories = []) {
      const card = { id, scope, origin: "import", title: "Workshop notes", body, contentHash: sha256(body),
        date: null, sourceMessage: null, sourceMemories, sentences: [], stale: [] };
      assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
      return card;
    }

    const link = await save("Ventilation is checked each morning.");
    const opener = await put("opener", original, [{ id: link.memoryId, revision: link.revision }]);
    const observer = await put("observer", "Weekly maintenance schedule.");
    const { indexRevision } = await catalog();
    const { createdTopics: [topic] } = await write(tx => placement.applyCardPlacement(tx, scope, {
      indexRevision, cards: [{ cardId: opener.id, contentHash: opener.contentHash }],
    }, {
      items: [{ cardId: opener.id, parentIds: [], newL1: { title, parentL2Ids: [] } }],
    }));
    const member = await save("Log the temperature after every firing.");
    await file(member, { parentIds: [topic.id] });
    const current = await catalog();
    await write(tx => placement.applyCardPlacement(tx, scope, {
      indexRevision: current.indexRevision, cards: [{ cardId: observer.id, contentHash: observer.contentHash }],
    }, { items: [{ cardId: observer.id, parentIds: [topic.id] }] }));

    async function verify(wanted, pendingId, omittedFromRegroup = false) {
      const selected = items => items.find(({ id }) => id === topic.id)?.title;
      const observed = { catalog: selected((await catalog()).items), regroup: selected((await snapshot()).topics) };
      for (const [label, options] of [["default", page], ["hosted", { ...page, projection: "hosted" }]]) {
        const list = await read(tx => placement.list(tx, scope, options));
        const members = await read(tx => placement.members(tx, scope, topic.id, options));
        observed[`${label} list`] = selected(list.items);
        observed[`${label} members`] = members.topic?.title;
        assert.ok(members.items.some(({ id }) => id === member.memoryId));
      }
      const forMemories = await read(tx => placement.forMemories(tx, scope, [member.memoryId]));
      const forCards = await read(tx => placement.forCards(tx, scope, [observer.id]));
      observed.forMemories = selected(forMemories[0]?.topics ?? []);
      observed.forCards = selected(forCards[0]?.topics ?? []);
      const { item } = await read(tx => inspect.item(tx, scope, member.memoryId,
        { limit: 5, includeQualification: false }));
      observed.inspect = selected(item?.placements ?? []);

      await put(pendingId, "Clean the workshop after the final firing.");
      let modelInput;
      const result = await placePendingCards({
        ...adapter, scope, gate: { async assertOpen() {} },
        model: { model: "test", contextWindow: 8192, countTokens: () => 1,
          async call(_stage, { input }) {
            modelInput = input;
            return { items: input.memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) };
          },
        },
      });
      assert.equal(result.status, "applied");
      assert.ok(modelInput);
      assert.equal(modelInput.map.length, 1);
      observed.model = modelInput.map[0].moc.title;
      assert.deepEqual(observed, Object.fromEntries(Object.keys(observed).map(key => [key, key === "regroup" && omittedFromRegroup ? undefined : wanted])));
      assert.equal(JSON.stringify(modelInput).includes(title), wanted !== null);
    }

    await verify(title, "control");
    const fact = { ...scope, kind: "text", actionId: "withhold-card", mode: "exact",
      origin: lane === "masked" ? "edit" : "forget",
      text: { digests: [await coreDigest(lane === "masked" ? masked : original)],
        ...(lane === "masked" && { maskedSpans: 1 }) } };
    await write(tx => suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact))));
    const [evidence] = await read(tx => documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: opener.id, namespace: null }]));
    assert.ok(evidence);
    const originalVerdict = await documentCardVisible({ ...evidence, sourceDisposition: undefined, maskedTextKeys: undefined });
    assert.equal(originalVerdict.visible, lane === "masked");
    const delivered = await documentCardVisible(evidence);
    assert.equal(delivered.visible, false);
    if (lane === "masked") assert.equal(delivered.disposition, "masked-only");
    await verify(null, "after-withholding", lane === "masked");
  });
}
