// @ts-nocheck -- Node-only test helper shared by adapter suites.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { receiptExcerpt } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";

const now = 100_000;
const turn = { id: "turn", role: "user", content: "West dome\nThe shutters open at dusk.", occurredAtMs: 60_000 };
const root = { client: "fixture", sessionId: "root", messageId: turn.id };
const fork = { ...root, sessionId: "fork" };
const rootScope = { owner: "owner", namespace: "project\0root" };
const forkScope = { ...rootScope, namespace: "project\0fork" };
const readSet = { owner: forkScope.owner, namespaces: [forkScope.namespace], accessGenerations: [1] };
const digest = text => createHash("sha256").update(text).digest("hex");
const receipt = address => ({ ...address, role: turn.role, occurredAtMs: turn.occurredAtMs });
const content = text => ({
  kind: "fact", origin: "explicit", text, textHash: "sha256:" + digest(text), confidence: 0.9, embedding: null,
  source: { kind: "mcp", client: null, sessionId: null },
});

export async function setupCardProofRootMarkers(t, open, {
  receiptFromSibling = false,
  rootAnchorOnly = false,
  forkReadSet = readSet,
  scopes = { root: rootScope, fork: forkScope },
} = {}) {
  const { root: rootScope, fork: forkScope } = scopes;
  const { storage, rootState } = await open(t);
  const sibling = { ...turn, id: "sibling", content: "The maintenance log is in the cabinet." };
  const monotonicMs = () => 0;
  const api = createMemoryService({
    storage, clock: { ...assemblyClock(monotonicMs), nowMs: () => now },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly, config: {},
    model: {
      model: "fixture", contextWindow: 16_384, countTokens: () => 1,
      async call(stage) {
        assert.equal(stage, "extract");
        return { items: [{ content: "The shutters are opened in the evening.", kind: "fact", confidence: 0.9,
          sourceIndices: [receiptFromSibling ? 1 : 0] }] };
      },
    },
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 1, async embed(inputs) { return inputs.map(() => Float32Array.of(1)); } },
  });
  const write = (scope, work) => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const archive = (scope, { client, sessionId }, eventId, message) => write(scope, tx =>
    storage.raw.archive(tx, { scope, client, sessionId, eventId, payloadDigest: digest(message.content) }, [message]));

  async function captureRoot(scope) {
    const event = { client: root.client, sessionId: root.sessionId, eventId: "capture" };
    assert.deepEqual(await api.enqueueCapture(scope, { ...event, messages: receiptFromSibling ? [turn, sibling] : [turn] }),
      { status: "accepted" });
    const finish = await api.runCapture(scope, event);
    assert.equal(finish.status, "done");
    assert.equal(finish.result.memories.length, 1);
    await expectRoot(scope, [], receiptFromSibling ? 0 : 1);
    return finish.result.memories[0];
  }

  async function expectRoot(scope, markers, receipts) {
    assert.deepEqual(await rootState(scope, root), { raw: turn.content, markers, receipts });
  }

  async function conflict(scope) {
    assert.deepEqual(await archive(scope, root, "replay", { ...turn, content: "Different wording for the same turn." }),
      { archived: 0 });
  }

  async function replace(scope, memory, text, receipts) {
    const result = await write(scope, tx =>
      storage.memories.replaceContent(tx, scope, memory.id, memory.revision, content(text), receipts, now + 1));
    assert.equal(result.outcome, "changed");
    return { id: memory.id, revision: result.revision };
  }

  if (rootAnchorOnly) {
    await write(rootScope, tx => storage.raw.recordLineage(tx, {
      scope: rootScope, client: root.client, sessionId: root.sessionId,
      eventId: "anchor", payloadDigest: digest(turn.content),
    }, [turn]));
  }
  const memory = rootAnchorOnly ? undefined : await captureRoot(rootScope);
  assert.deepEqual(await archive(forkScope, fork, "fork", turn), { archived: 1 });
  if (rootAnchorOnly) {
    assert.deepEqual(await rootState(rootScope, root), { raw: undefined, markers: [], receipts: 0 });
  }
  async function putCard(scope, source, selection) {
    const { card } = await buildDocumentCard(turn, {
      scope, client: source.client,
      canonicalSessionKey: storage.hashSessionKey?.(scope, source.client, source.sessionId) ?? source.sessionId,
    });
    assert.ok(card);
    const record = { id: card.id, scope, origin: "router", title: card.title, body: card.body,
      date: card.date, contentHash: digest(card.body), sourceMessage: source, sourceMemories: [], sentences: [], stale: [] };
    assert.equal((await write(scope, tx => storage.documentCards.put(tx, scope, record))).status, "inserted");
    const ref = { id: card.id, scope, type: "card", revision: 1, bodyRevision: 1 };
    return async visible => {
      const [read, evidence] = await Promise.all([
        api.readCard(scope, ref.id),
        api.fetchEvidence(selection, { refs: [ref], intent: "current" }).then(
          ({ items }) => items[0]?.body, error => {
            if (error.code !== "evidence_unavailable") throw error;
            return error.code;
          }),
      ]);
      assert.deepEqual({ status: read.status, body: read.card?.body, evidence }, visible
        ? { status: "found", body: record.body, evidence: record.body }
        : { status: "not_found", body: undefined, evidence: "evidence_unavailable" });
    };
  }
  const expectCard = await putCard(forkScope, fork, forkReadSet);

  async function putManualCard(id, body, source, rootScope = scopes.root) {
    const card = { id, scope: rootScope, origin: "manual", title: "Ridge notes", body, date: null,
      contentHash: digest(body), sourceMessage: null, sourceMemories: [],
      sentences: source ? [{ start: 0, end: body.length, source }] : [], stale: [] };
    assert.equal((await write(rootScope, tx => storage.documentCards.put(tx, rootScope, card))).status, "inserted");
  }

  async function amendCard(id, quote) {
    const result = await write(rootScope, tx => storage.documentCards.amend(tx, rootScope, id, {
      amendmentId: "route-update", date: "2025-05-01", sentence: quote, quote, sourceMessage: root,
    }));
    assert.equal(result.status, "inserted");
  }

  async function forkMemory() {
    const text = "A telescope is installed in the west dome.";
    const { id, revision } = await write(forkScope, tx => storage.memories.insert(tx, forkScope, content(text),
      [{ ...receipt(fork), excerpt: receiptExcerpt(turn.content) }], now));
    return async (visible = true) => {
      const { items } = await api.fetchEvidence(readSet, { refs: [{ id, revision, scope: forkScope, type: "memory" }],
        intent: "current" });
      assert.equal(items.length, 1);
      assert.equal(items[0].text, text);
      assert.equal(items[0].provenance.sources.length, visible ? 1 : 0);
      assert.deepEqual(items[0].provenance.coverage, visible
        ? { status: "complete", included: 1, omitted: 0 }
        : { status: "budget_exhausted", included: 0, omitted: 1 });
    };
  }

  return { memory, captureRoot, conflict, replace, expectRoot, expectCard, forkMemory,
    rootScope, root, rootReceipt: receipt(root),
    putRootCard: () => putCard(rootScope, root, { ...readSet, namespaces: [rootScope.namespace] }),
    api, archive, putManualCard, amendCard };
}

export function cardProofRootMarkerCases(test, open, { memoryReceiptCase = true, missingRootRowCase = false } = {}) {
  test("a conflict marker on the exact root withholds the forked card", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    await f.expectCard(true);
    await f.conflict(rootScope);
    await f.expectRoot(rootScope, ["card-conflict"], 1);
    await f.expectCard(false);
  });

  test("a withdrawal marker withholds the forked card when the last root receipt is replaced", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    await f.expectCard(true);
    const updated = await f.replace(rootScope, f.memory, "The shutters have a revised schedule.", [receipt(root)]);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 1);
    await f.expectCard(true);
    await f.replace(rootScope, updated, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    await f.expectCard(false);
  });

  test("an unmarked exact root leaves the forked card visible", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    await f.expectRoot(rootScope, [], 1);
    await f.expectCard(true);
  });

  if (memoryReceiptCase) test("card-only root markers leave a Memory and its receipt visible", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const expectMemory = await f.forkMemory();
    await expectMemory();
    await f.conflict(rootScope);
    await f.expectRoot(rootScope, ["card-conflict"], 1);
    await expectMemory();
    await f.replace(rootScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-conflict", "card-receipt-withdrawn"], 0);
    await expectMemory();
  });

  test("root markers in another owner's store leave the forked card visible", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const other = { ...rootScope, owner: "other-owner" };
    const otherMemory = await f.captureRoot(other);
    await f.conflict(other);
    await f.replace(other, otherMemory, "The maintenance log was revised.", []);
    await f.expectRoot(other, ["card-conflict", "card-receipt-withdrawn"], 0);
    await f.expectRoot(rootScope, [], 1);
    await f.expectCard(true);
  });

  test("a withdrawn direct amendment source removes its quote from Context Read", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "ridge-card", quote = "The shutters open at dusk.";
    await f.putManualCard(id, "The ridge trail follows the river.");
    await f.amendCard(id, quote);
    const read = async () => {
      const { assembly } = await f.api.readContext({ ...readSet, namespaces: [rootScope.namespace] },
        { query: "ridge", types: ["card"], intent: "current" });
      assert.deepEqual(assembly.items.map(({ ref }) => ref.id), [id]);
      return assembly.items.flatMap(item => item.sources ?? []).map(({ excerpt }) => excerpt);
    };

    assert.deepEqual(await read(), [quote]);
    await f.replace(rootScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    assert.deepEqual(await read(), []);
  });

  test("a withdrawn sentence source withholds a manual card from public reads", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "bound-card";
    await f.putManualCard(id, "The shutters open at dusk.", root);
    assert.equal((await f.api.readCard(rootScope, id)).status, "found");

    await f.replace(rootScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    assert.equal((await f.api.readCard(rootScope, id)).status, "not_found");
  });

  test("an unmarked sentence source leaves a manual card visible after an unrelated withdrawal", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "unmarked-card";
    const message = { ...turn, id: "ridge", content: "The ridge trail follows the river." };
    const source = { ...root, messageId: message.id };
    assert.deepEqual(await f.archive(rootScope, source, "ridge-turn", message), { archived: 1 });
    await f.putManualCard(id, message.content, source);
    assert.equal((await f.api.readCard(rootScope, id)).status, "found");

    await f.replace(rootScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    const result = await f.api.readCard(rootScope, id);
    assert.equal(result.status, "found");
    assert.equal(result.card.body, message.content);
  });

  test("a root withdrawal withholds a forked card with both namespaces in the read set", async t => {
    const personalScope = { ...rootScope, namespace: "personal\0" };
    const forkReadSet = { ...readSet, namespaces: [personalScope.namespace, forkScope.namespace], accessGenerations: [1, 1] };
    const f = await setupCardProofRootMarkers(t, open, { scopes: { root: personalScope, fork: forkScope }, forkReadSet });
    await f.expectRoot(personalScope, [], 1);
    await f.expectCard(true);
    await f.replace(personalScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(personalScope, ["card-receipt-withdrawn"], 0);
    await f.expectCard(false);
  });

  test("a replay conflict at the sentence source withholds a manual card", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "conflicted-sentence";
    await f.putManualCard(id, "The shutters open at dusk.", root);
    assert.equal((await f.api.readCard(rootScope, id)).status, "found");
    await f.conflict(rootScope);
    await f.expectRoot(rootScope, ["card-conflict"], 1);
    assert.equal((await f.api.readCard(rootScope, id)).status, "not_found");
  });

  test("a withdrawn root withholds a manual card bound to a forked sentence source", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "withdrawn-fork-sentence";
    await f.putManualCard(id, "The shutters open at dusk.", fork, forkScope);
    assert.equal((await f.api.readCard(forkScope, id)).status, "found");
    await f.replace(rootScope, f.memory, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    assert.equal((await f.api.readCard(forkScope, id)).status, "not_found");
  });

  test("an unmarked root with a receipt leaves a forked sentence visible", async t => {
    const f = await setupCardProofRootMarkers(t, open);
    const id = "visible-fork-sentence";
    const body = "The shutters open at dusk.";
    await f.putManualCard(id, body, fork, forkScope);
    await f.expectRoot(rootScope, [], 1);
    const result = await f.api.readCard(forkScope, id);
    assert.equal(result.status, "found");
    assert.equal(result.card.body, body);
  });

  if (missingRootRowCase) test("an unmarked root anchor without a Raw row leaves a forked sentence visible", async t => {
    const f = await setupCardProofRootMarkers(t, open, { rootAnchorOnly: true });
    const id = "anchor-only-fork-sentence";
    const body = "The shutters open at dusk.";
    await f.putManualCard(id, body, fork, forkScope);
    const result = await f.api.readCard(forkScope, id);
    assert.equal(result.status, "found");
    assert.equal(result.card.body, body);
  });
}

export function cardProofReceiptWithoutEventCase(test, open) {
  test("a finished capture proves a reattached receipt without a capture event id", async t => {
    const f = await setupCardProofRootMarkers(t, open, { receiptFromSibling: true });
    const expectDirectCard = await f.putRootCard();
    await expectDirectCard(true);
    await f.expectCard(true);

    // The first replacement removes the sibling receipt. The root address has
    // no marker yet, so withdrawing it next must prove the reattached receipt.
    assert.equal(f.rootReceipt.captureEventId, undefined);
    const updated = await f.replace(rootScope, f.memory, "The shutters have a revised schedule.", [f.rootReceipt]);
    await f.expectRoot(rootScope, [], 1);
    await f.expectCard(true);
    await f.replace(rootScope, updated, "The maintenance log was revised.", []);
    await f.expectRoot(rootScope, ["card-receipt-withdrawn"], 0);
    await expectDirectCard(false);
    await f.expectCard(false);
  });
}
