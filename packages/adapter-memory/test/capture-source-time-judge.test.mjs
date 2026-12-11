import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";

const tainan = "I moved to Tainan";
const taipei = "I moved to Taipei";
const november = Date.UTC(2025, 10, 1);
const march = Date.UTC(2025, 2, 1);

test("a later capture of a March move cannot retire the November move", async () => {
  const scope = { owner: "source-time-owner", namespace: null };
  let now = november;
  let extraction;
  let judgedAgainst;
  const countTokens = () => 1;
  const storage = createMemoryAdapter({ now: () => now, capabilities: {
    semanticRetrieval: true, supersession: true, conflictEdges: true,
  } });
  const service = createMemoryService({
    storage, config: {},
    clock: { nowMs: () => now, monotonicMs: () => performance.now(),
      async sha256Hex(text) { return createHash("sha256").update(text).digest("hex"); },
      async hmacHex() { assert.fail("The fixture does not use keyed hashing"); } },
    embedder: { model: "test", dimensions: 2, async embed(texts) {
      return texts.map(text => new Float32Array(text.includes("tainan") ? [1, 0] : [0.8, 0.6]));
    } },
    model: { model: "test", contextWindow: 8192, countTokens, async call(stage, request) {
      if (stage === "extract") return { items: [{ content: extraction, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
      assert.equal(stage, "reconcile");
      assert.deepEqual(request.input.candidates.map(({ content }) => content), [judgedAgainst]);
      return { transitions: [{ replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0],
        statementKind: "lasting_single_value", changeStated: "stated", predecessorRemainder: "none", relation: "supersedes",
        valueChange: "changed", adoption: "explicit" }] };
    } },
    tokens: { countTokens },
    gate: { async assertOpen() {} },
  });

  async function capture(eventId, content, occurredAtMs) {
    extraction = content;
    const selection = { client: "test", sessionId: eventId, eventId };
    const messages = [{ id: "move", role: "user", content, occurredAtMs }];
    assert.equal((await service.enqueueCapture(scope, { ...selection, messages })).status, "accepted");
    const done = await service.runCapture(scope, selection);
    assert.equal(done.status, "done");
    const [{ id, revision, outcome }] = done.result.memories;
    assert.equal(outcome, "inserted");
    return { id, revision };
  }

  const newer = await capture("native", tainan, november);
  now += 10_000;
  const older = await capture("backfill", taipei, march);
  const current = id => storage.uow.run(scope.owner, { readOnly: true }, tx => storage.memories.get(tx, scope, id));

  judgedAgainst = tainan;
  const backfillVerdict = await service.judgeRelations(scope, older);
  assert.equal(backfillVerdict.status, "judged");
  assert.deepEqual(backfillVerdict.superseded, []);
  assert.equal(backfillVerdict.skipped, 1);
  assert.equal((await current(newer.id)).historical, false);
  const recent = await service.recent(scope, { limit: 10, cursor: null });
  assert.deepEqual(recent.items.map(({ text }) => text), [tainan, taipei]);
  const start = await service.sessionStart(scope, { maxTokens: 1000, maxChars: 4000 });
  assert.deepEqual(start.groups.background.items.map(({ text }) => text), [tainan, taipei]);

  // A later touch changes recency without changing which row may supersede the other.
  await storage.uow.run(scope.owner, {}, tx => storage.memories.touchDuplicate(tx, scope, older.id, [], { confidence: 0.9 }, now));
  assert.ok((await current(older.id)).updatedAtMs > (await current(newer.id)).updatedAtMs);
  judgedAgainst = taipei;
  const forwardVerdict = await service.judgeRelations(scope, newer);
  assert.equal(forwardVerdict.status, "judged");
  assert.deepEqual(forwardVerdict.superseded, [older.id]);
  assert.equal(forwardVerdict.skipped, 0);
  assert.equal((await current(older.id)).historical, true);
  assert.equal((await current(newer.id)).historical, false);
});
