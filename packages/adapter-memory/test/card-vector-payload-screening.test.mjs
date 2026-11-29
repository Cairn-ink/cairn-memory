import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { coreDigest, factIncarnationBody, userFingerprintKey } from "@cairn-ink/core";
import { documentCardEmbeddingText } from "@cairn-ink/core/routing";
import { createMemoryAdapter, TEST_FINGERPRINT_LABELS } from "../src/index.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [scope.namespace] };
const readSet = { ...selection, accessGenerations: [1] };
const model = "fixture";
const vector = Float32Array.of(1, 0);

function fixture(fingerprintKey = false) {
  const adapter = createMemoryAdapter({ capabilities: {
    contextRead: true, documentCards: true, documentCardSearch: true, semanticRetrieval: true, fingerprintKey,
  } });
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
  async function storeCard(id, body) {
    const card = { id, scope, title: "Notes", body, origin: "manual", contentHash: id, date: null,
      sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await write(tx => adapter.documentCards.put(tx, scope, card, { model, vector }));
    return card;
  }
  async function writeExactFact(tx, text, origin, key) {
    const fact = { ...scope, kind: "text", mode: "exact", origin, actionId: origin,
      text: { digests: [await coreDigest(text, key)] } };
    const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
    await adapter.suppressions.writeFact(tx, fact, incarnation);
  }
  const findVector = tx => adapter.documentCardCandidates.vector(tx, selection, vector, model, 10);
  return { adapter, write, read, storeCard, writeExactFact, findVector };
}

const ids = ({ rows }) => rows.map(({ ref }) => ref.id);

test("find screens a stored vector against the composed card payload and keeps lexical visibility", async () => {
  const { adapter, write, read, storeCard, writeExactFact, findVector } = fixture();
  const card = await storeCard("notes", "Petrels patrol the coast.");
  const lexical = tx => adapter.documentCardCandidates.lexical(tx, selection, "petrels", 10);
  const contextVector = tx => adapter.contextRead.cardVector(tx, readSet, vector, model, 10, {});

  await write(tx => writeExactFact(tx, "Terns nest on the island.", "edit"));
  const unrelated = await read(findVector);
  assert.deepEqual(ids(unrelated), [card.id]);
  assert.deepEqual(unrelated.coverage, { eligible: 1, embedded: 1, complete: true });

  const payload = documentCardEmbeddingText(card);
  assert.notEqual(payload, card.body);
  assert.notEqual(payload, card.title);
  await write(tx => writeExactFact(tx, payload, "edit"));

  await read(async tx => {
    assert.equal(await adapter.contextRead.cardVectorsStored(tx, readSet, {}), true);
    assert.deepEqual(ids(await lexical(tx)), [card.id]);
    const context = await contextVector(tx);
    assert.deepEqual(context, { rows: [], coverage: { eligible: 0, embedded: 0, complete: true } });
    assert.deepEqual(await findVector(tx), context);
  });
});

for (const signerAvailable of [true, false]) {
  const description = signerAvailable
    ? "forget uses the retained signer as soon as its domain is written"
    : "forget erases vectors when the signing domain has no signer";
  test(description, async () => {
    const { adapter, write, read, storeCard, writeExactFact, findVector } = fixture(true);
    const signer = signerAvailable ? await adapter.keys.userKey(scope.owner)
      : await userFingerprintKey("unavailable-fixture-secret", scope.owner, TEST_FINGERPRINT_LABELS);
    assert.ok(signer);
    const matching = await storeCard("matching", "Petrels patrol the coast.");
    const unrelated = await storeCard("unrelated", "Terns nest on the island.");
    await adapter.harness.setFingerprintSecret("rotated-fixture-secret");
    assert.deepEqual(ids(await read(findVector)).sort(), [matching.id, unrelated.id]);
    assert.equal((await adapter.keys.retainedDigesters(scope.owner)).length, 0);

    const surviving = signerAvailable ? [unrelated.id] : [];
    await write(async tx => {
      await writeExactFact(tx, documentCardEmbeddingText(matching), "forget", signer);
      assert.equal(await adapter.contextRead.cardVectorsStored(tx, readSet, {}), signerAvailable);
    });
    assert.equal((await adapter.keys.retainedDigesters(scope.owner)).length, Number(signerAvailable));
    const [{ documentCards }] = await adapter.harness.dump();
    const [{ cards }] = documentCards;
    assert.deepEqual(cards.filter(([, entry]) => entry.embedding || entry.embeddings?.length).map(([id]) => id), surviving);
  });
}
