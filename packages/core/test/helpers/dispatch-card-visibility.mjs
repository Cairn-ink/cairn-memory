import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { placePendingCards } from "../../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const title = "Restoration notes";
const body = "The timber frame needs a new brace.";
const topic = "Workshop repairs";
const hash = text => createHash("sha256").update(text).digest("hex");

export async function checkCardPurge(createAdapter) {
  async function classify(phaseToPurge) {
    const { uow, placement, documentCards, fence, memories } = await createAdapter();
    const write = work => uow.run(scope.owner, { pauseLock: true }, work);
    const card = { id: "card", scope, origin: "manual", title, body, contentHash: hash(body), date: null,
      sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await write(async tx => {
      const text = "A heading for restoration projects.";
      const { id, revision } = await memories.insert(tx, scope, {
        text, textHash: "sha256:" + hash(text), kind: "fact", origin: "explicit", confidence: 1, embedding: null,
        source: { kind: "mcp", client: null, sessionId: null },
      }, [], 1);
      const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 5 });
      await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [{ memoryId: id, revision }] }, {
        items: [{ memoryId: id, parentIds: [], newL1: { title: topic, parentL2Ids: [] } }],
      });
      assert.equal((await documentCards.put(tx, scope, card)).status, "inserted");
    });
    const requests = [];
    const diagnostics = [];
    let purged = false;
    const result = await placePendingCards({ uow, placement, documentCards, fence, scope,
      onDiagnostic: event => diagnostics.push(event),
      gate: { async assertOpen(owner, phase) {
        assert.equal(owner, scope.owner);
        if (phase !== phaseToPurge) return;
        await write(tx => documentCards.purgeById(tx, scope, card.id, "forget"));
        purged = true;
      } },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1,
        async call(stage, { input }) {
          assert.equal(stage, "classify");
          requests.push(input);
          return { items: input.memories.map(({ id }) => ({ memoryId: id, parentIds: [] })) };
        },
      },
    });
    assert.equal(purged, !!phaseToPurge);
    return { result, diagnostics, requests };
  }

  const visible = await classify();
  assert.equal(visible.result.status, "applied");
  assert.equal(visible.requests[0].memories[0].content, title + "\n\n" + body);
  assert.deepEqual(visible.requests[0].map, [{ type: "moc", moc: { id: "c0", level: "L1", title: topic } }]);

  const before = await classify("pre-send");
  assert.deepEqual(before, { result: { status: "failed", error: { code: "revision_conflict", retryable: false } },
    diagnostics: [], requests: [] });
  assert.deepEqual(await classify("dispatch"), before, "the purged card and catalog alias must stay out of the request");
}
