import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { createMemoryService } from "@cairn-ink/core/service";

const scope = { owner: "owner", namespace: null };
const actor = { kind: "web", client: null, sessionId: null };
const selection = id => ({ client: "client", sessionId: id, eventId: id });
const schedule = "The hatch opens at 8 each morning.";
const plan = [
  "Remember this maintenance plan for the community workshop.",
  schedule,
  "Inspect the fittings after opening and record the results in the log.",
  "Clean the workbench after the inspection and leave the aisle clear.",
].join("\n");
const quote = "The hatch now opens at 10.";
const change = "Open the hatch at 10 during workshop hours.";

async function interruptRefresh(t, interruption) {
  const storage = createMemoryAdapter({ capabilities: { documentCards: true } });
  const cards = () => storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope));
  const diagnostics = [];
  const timers = [];
  const verified = [];
  const sized = [];
  let cardId;
  let phase;
  const service = createMemoryService({
    storage, config: { documentCards: { enabled: true, amendments: true } },
    clock: {
      nowMs: Date.now, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex: () => assert.fail("Unexpected HMAC"),
    },
    diagnostics: entry => diagnostics.push(entry.reason),
    tokens: { countTokens: () => 1 },
    gate: { assertOpen(_, gate) {
      if (phase === "detect" && gate === "post-send") phase = "post-detect";
      if (phase === "sized" && gate === "pre-send") phase = "guarded";
    } },
    embedder: { model: "fixture", dimensions: 1, async embed(texts) { return texts.map(() => Float32Array.of(1)); } },
    model: {
      model: "fixture", contextWindow: 32768,
      countTokens(text) {
        if (text.includes(change)) {
          sized.push(text);
          phase = "sized";
        }
        return 1;
      },
      async call(_stage, { input }) {
        return { items: input.messages.some(message => message.content === plan)
          ? [{ content: schedule, sourceIndices: [0], kind: "fact", confidence: 0.9 }] : [] };
      },
      async detectChanges() {
        phase = "detect";
        return { changes: [{ card_id: cardId, quote, new_value: change }] };
      },
      async verifyChange({ input }, { signal }) {
        verified.push({ input, aborted: signal.aborted });
        return { applies: true, line: change };
      },
    },
  });
  async function enqueue(id, content, day) {
    const messages = [{ id, role: "user", content, occurredAtMs: Date.UTC(2025, 0, day) }];
    assert.deepEqual(await service.enqueueCapture(scope, { ...selection(id), messages }), { status: "accepted" });
  }
  await enqueue("plan", plan, 1);
  assert.equal((await service.runCapture(scope, selection("plan"))).status, "done");
  cardId = (await cards())[0].id;
  const saved = await service.save(scope, change, actor);
  assert.equal(saved.status, "saved");
  await enqueue("correction", quote, 2);

  t.mock.method(AbortSignal, "timeout", () => {
    const timer = new AbortController();
    timers.push(timer);
    return timer.signal;
  });
  // The forget needs the same pause lock. Commit it at entry to the next
  // refresh, after detection releases its lock and before sizing can run.
  const { run } = storage.uow;
  let forgotten;
  t.mock.method(storage.uow, "run", async (owner, options, work) => {
    if (phase === "post-detect" && options.pauseLock) {
      const result = await run(owner, options, work);
      phase = "before-sizing";
      return result;
    }
    if (phase === "before-sizing" && options.pauseLock && interruption === "forget") {
      phase = "forgetting";
      forgotten = await service.forget(scope, saved.item.id, actor);
      phase = "forgotten";
    }
    return run(owner, options, work);
  });
  const { snapshot } = storage.suppressions;
  let expired;
  t.mock.method(storage.suppressions, "snapshot", async (tx, target, candidates) => {
    if (phase === interruption && !expired && Object.keys(candidates).length === 0) {
      expired = timers.length;
      for (const timer of timers) timer.abort(new DOMException("Deadline expired", "TimeoutError"));
      await setImmediate();
    }
    return snapshot(tx, target, candidates);
  });
  const capture = selection("correction");
  const result = await service.runCapture(scope, capture);
  await run(scope.owner, { pauseLock: true }, () => {});
  assert.equal(result.status, "done");
  assert.deepEqual(await service.runCapture(scope, capture), result);
  const amendments = (await cards()).flatMap(card => card.amendments);
  if (interruption === "forget") assert.equal(forgotten?.status, "forgotten");
  else assert.ok(expired > 0, "The timeout must fire inside the selected refresh");
  return { sized, verified, amendments, diagnostics, expired, timers };
}

test("a forget at the pre-sizing refresh withholds the change even from countTokens", async t => {
  const result = await interruptRefresh(t, "forget");
  assert.deepEqual(result.sized, []);
  assert.deepEqual(result.verified, []);
  assert.deepEqual(result.amendments, []);
  assert.deepEqual(result.diagnostics, ["verify_skipped_ineligible"]);
});

test("expired earlier deadlines at the pre-sizing refresh leave verification its own deadline", async t => {
  const { sized, verified, amendments, diagnostics, expired, timers } = await interruptRefresh(t, "before-sizing");
  assert.ok(timers.slice(expired).some(timer => !timer.signal.aborted));
  assert.equal(verified.length, 1);
  assert.equal(verified[0].aborted, false);
  assert.ok(verified[0].input.includes(change));
  assert.deepEqual(sized.map(text => JSON.parse(text).input), [verified[0].input]);
  assert.deepEqual(amendments.map(a => [a.quote, a.sentence, a.sourceMessage.messageId]), [[quote, change, "correction"]]);
  assert.deepEqual(diagnostics, []);
});

test("a timeout inside the guarded verification refresh prevents both send and amendment", async t => {
  const result = await interruptRefresh(t, "guarded");
  assert.ok(result.sized.length > 0);
  assert.deepEqual(result.verified, []);
  assert.deepEqual(result.amendments, []);
  assert.deepEqual(result.diagnostics, ["verify_timeout"]);
});
