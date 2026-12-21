import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const token = "vermillion927";
const schedule = "The hatch opens at 8 each morning.";
const plan = "Remember this maintenance plan for the community workshop. " + schedule.repeat(7);
const change = "The " + token + " hatch now opens at 10.";
const seedlings = "Water the seedlings every Tuesday.";
const earlierPlan = "indigo483\n" + plan + " ochre392";
const longUpdate = change + " " + schedule.repeat(8);
const line = "Open the hatch at 10 during workshop hours.";
const key = sessionId => ({ client: "client", sessionId, eventId: sessionId });
const message = (id, content) => ({ id, content, role: "user", occurredAtMs: Date.UTC(2025, 0, id === "plan" ? 1 : 2) });

function fixture(mode) {
  const base = createMemoryAdapter({ capabilities: { documentCards: true } });
  const actor = { kind: "web", client: null, sessionId: null };
  // Isolate the forget facts so adapter-side card cleanup cannot preempt the text check.
  const facts = mode === "forget" ? createMemoryAdapter() : null;
  let forgetId, forgotten = false;
  const reads = new WeakSet();
  const cardChecks = [], embeddings = [], unchecked = [], requests = [], sends = [], checks = [];
  let extracted = false, cardId, detecting = false, marked = false, verifying = false;
  const storage = {
    ...base,
    suppressions: { ...base.suppressions, async snapshot(tx, target, options) {
      const current = await base.suppressions.snapshot(tx, target, options);
      if (!forgotten) return current;
      const { passages } = await facts.uow.run(target.owner, { readOnly: true },
        read => facts.suppressions.snapshot(read, target, options));
      return { ...current, passages: [...current.passages, ...passages] };
    } },
    pause: { ...base.pause, async get(tx, owner, includeMark) {
      const state = await base.pause.get(tx, owner, includeMark);
      if (includeMark) reads.add(tx);
      // Report the mark only once, even if later transactions see a clear snapshot.
      if (includeMark && !marked && ((mode === "early" && cardId) ||
          (["late", "card", "projection"].includes(mode) && detecting) ||
          (mode === "embedding" && extracted) || (mode === "verify" && verifying))) {
        marked = true;
        return { ...state, ownerMarked: true };
      }
      return state;
    } },
    fence: { ...base.fence, async assertVisible(tx, target, refs, ...options) {
      const shown = await base.fence.assertVisible(tx, target, refs, ...options);
      if (mode === "forget" && forgotten && shown.some(ref => ref.id === cardId)) {
        cardChecks.push({ paused: reads.has(tx) });
      }
      if (mode === "card" && detecting && shown.some(ref => ref.id === cardId)) {
        cardChecks.push({ marked, paused: reads.has(tx) });
        if (marked) return shown.filter(ref => ref.id !== cardId);
      }
      if (mode === "projection" && marked) return shown.filter(ref => ref.type !== "memory");
      return shown;
    }, async visibleSources(tx, target, addresses) {
      return addresses.map(({ messageId }) => {
        if (messageId === "update") checks.push(detecting);
        return mode === "card" || mode === "projection" || messageId !== "update";
      });
    } },
    capture: { ...base.capture, async deniedModelPositions(tx, selection, messages) {
      if (!reads.has(tx)) unchecked.push(selection.eventId);
      return messages.flatMap(({ id }, i) => mode === "deny" && id === "update" ? [i] : []);
    } },
    documentCards: { ...base.documentCards, async list(...args) {
      if (cardId) detecting = true;
      return base.documentCards.list(...args);
    } },
  };
  const deps = {
    storage, config: { documentCards: { enabled: true, amendments: true } },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      async hmacHex() { throw new Error("Unexpected HMAC"); } },
    tokens: { countTokens: () => 1 },
    gate: { async assertOpen(owner, phase) {
      if (phase === "dispatch" && detecting && forgetId && !forgotten) {
        forgotten = (await forgetService.forget(scope, forgetId, actor)).status === "forgotten";
      }
      if (phase === "dispatch" && requests.length === 1) verifying = true;
    } },
    embedder: { model: "fixture", dimensions: 1, async embed(texts) {
      sends.push(texts);
      embeddings.push(...texts);
      return texts.map(() => Float32Array.of(1));
    } },
    model: {
      model: "fixture", contextWindow: 32768, countTokens: () => 1,
      async call(stage, request) {
        sends.push(request.input);
        if (cardId && (mode === "embedding" || mode === "projection")) {
          extracted = true;
          return { items: request.input.messages.map(({ content, index }) =>
            ({ content: content.split(".")[0] + ".", kind: "fact", confidence: 0.9, sourceIndices: [index] })) };
        }
        return { items: request.input.messages[0].content === plan
          ? [{ content: schedule, kind: "fact", confidence: 0.9, sourceIndices: [0] }] : [] };
      },
      async detectChanges(request) {
        requests.push(request);
        return { changes: [{ card_id: cardId, quote: change, new_value: line }] };
      },
      async verifyChange(request) {
        requests.push(request);
        return { applies: true, line };
      },
    },
  };
  const service = createMemoryService(deps);
  const forgetService = facts && createMemoryService({ ...deps, storage: facts, config: {}, gate: { async assertOpen() {} } });
  const cards = () => base.uow.run(scope.owner, { readOnly: true }, tx => base.documentCards.list(tx, scope));
  async function enqueue(id, messages) {
    assert.equal((await service.enqueueCapture(scope, { ...key(id), messages })).status, "accepted");
  }
  async function run() {
    await enqueue("seed", [message("plan", ["forget", "card"].includes(mode) ? earlierPlan : plan)]);
    assert.equal((await service.runCapture(scope, key("seed"))).status, "done");
    cardId = (await cards())[0].id;
    if (mode === "forget") {
      const saved = await forgetService.save(scope, "indigo483", actor);
      assert.equal(saved.status, "saved");
      forgetId = saved.item.id;
    }
    sends.length = 0;
    embeddings.length = 0;
    const content = mode === "embedding" ? longUpdate : mode === "deny" ? plan.replace("workshop", token) : change;
    await enqueue("next", [message("update", content), message("other", mode === "embedding" ? seedlings.repeat(9) : seedlings)]);
    const result = await service.runCapture(scope, key("next"));
    assert.equal(result.status, "done");
    const rows = await cards();
    return { cardId, cardChecks, embeddings, requests, sends, checks, unchecked, rows, result, amendments: rows.find(row => row.id === cardId).amendments };
  }
  return { run, deps, enqueue, sends, requests };
}

for (const mode of ["early", "late"]) {
  test(`amendment checks exclude a masked dependent (${mode} owner mark)`, async () => {
    const { requests, checks, amendments } = await fixture(mode).run();
    assert.equal(checks.includes(false), mode === "early");
    assert.ok(checks.includes(true));
    assert.equal(JSON.stringify(requests).split(token).length - 1, 0);
    assert.deepEqual(amendments, []);
  });
}

test("unmarked capture preserves detection, verification and the applied amendment", async () => {
  const { requests, amendments, unchecked, checks, cardId, result, rows } = await fixture().run();
  assert.deepEqual(result.result.memories.map(memory => memory.id), []);
  assert.deepEqual((result.result.cards ?? []).map(card => card.id), []);
  assert.deepEqual(rows.map(card => card.id), [cardId]);
  assert.deepEqual(unchecked, []);
  assert.deepEqual(checks, []);
  assert.equal(requests.length, 2);
  const [detect, verify] = requests;
  assert.equal(detect.schemaName, "detect_changes");
  assert.deepEqual([...detect.input.matchAll(/^\[turn (\d+)\] user: (.+)$/gm)].map(match => match.slice(1)),
    [["1", change], ["2", seedlings]]);
  assert.deepEqual([...detect.input.matchAll(/^\[([^\]]+)\] date (.+)$/gm)].map(match => match.slice(1)),
    [[cardId, "2025-01-01"]]);
  assert.equal(verify.schemaName, "verify_change");
  assert.ok(verify.input.includes("DOCUMENT (saved 2025-01-01):\n" + plan));
  assert.ok(verify.input.includes("LATER CONVERSATION DATE: 2025-01-02"));
  assert.ok(verify.input.includes("QUOTE: " + change));
  assert.ok(verify.input.includes("NEW VALUE: " + line));
  assert.equal(amendments.length, 1);
  const { amendmentId, ...applied } = amendments[0];
  assert.ok(amendmentId);
  assert.deepEqual(applied, { date: "2025-01-02", quote: change, sentence: line,
    sourceMessage: { client: "client", sessionId: "next", messageId: "update" } });
});

test("an earlier card masked after listing is withdrawn before detection", async () => {
  const { requests, cardChecks, rows } = await fixture("card").run();
  assert.equal(rows[0].body, earlierPlan);
  assert.deepEqual(cardChecks, [{ marked: false, paused: false }, { marked: true, paused: true }]);
  for (const text of ["indigo483", "ochre392"]) assert.equal(JSON.stringify(requests).split(text).length - 1, 0);
  assert.equal(requests.length, 0);
});

test("an exact forget after listing withdraws a still visible earlier card", async () => {
  const { requests, cardChecks, rows } = await fixture("forget").run();
  assert.equal(rows[0].body, earlierPlan);
  assert.deepEqual(cardChecks, [{ paused: true }]);
  assert.equal(JSON.stringify(requests).split("indigo483").length - 1, 0);
  assert.equal(requests.length, 0);
});

test("a mark after extraction excludes dependent memory and card text from embedding", async () => {
  const { sends, embeddings, checks } = await fixture("embedding").run();
  assert.equal(sends[0].messages[0].content, longUpdate);
  assert.ok(checks.length);
  assert.ok(embeddings.includes(seedlings.toLowerCase()));
  assert.ok(embeddings.some(text => text.length > 200 && text.includes(seedlings)));
  assert.equal(embeddings.join("\n").split(token).length - 1, 0);
});

test("a mark first observed during amendments projects the committed response", async () => {
  const { result, requests, checks } = await fixture("projection").run();
  assert.ok(checks.includes(true));
  assert.equal(requests.length, 2);
  assert.deepEqual(result.result.memories, []);
  assert.equal(result.result.suppressedCount, 2);
});

test("a new mask at verify dispatch withdraws the proposed change", async () => {
  const { requests, amendments, checks } = await fixture("verify").run();
  assert.equal(requests.length, 1);
  assert.match(requests[0].input, new RegExp(token));
  assert.ok(checks.includes(true));
  assert.deepEqual(amendments, []);
});

test("a denial without a mark vetoes both model input and private card routing", async () => {
  const { sends, rows, checks } = await fixture("deny").run();
  assert.deepEqual(checks, []);
  assert.match(JSON.stringify(sends), /seedlings/);
  assert.ok(!JSON.stringify(sends).includes(token));
  assert.ok(!rows.some(row => row.sourceMessage.messageId === "update"));
});

test("a dispatch transaction missing the pause read fails closed", async () => {
  const { deps, enqueue, sends, requests } = fixture();
  await enqueue("next", [message("update", change)]);
  const target = new URL("../../core/src/service/capture.mjs?missing-pause", import.meta.url);
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== target.href) return loaded;
    const source = loaded.source.toString();
    const anchor = "if (!await pauseChanged(tx)) return work(tx);";
    assert.equal(source.split(anchor).length, 2);
    return { ...loaded, source: source.replace(anchor, "return work(tx);") };
  } });
  try {
    const { captureMethods } = await import(target.href);
    assert.deepEqual(await captureMethods(deps).runCapture(scope, key("next")), { status: "failed", code: "internal_error" });
    assert.deepEqual([...sends, ...requests], []);
  } finally {
    hook.deregister();
  }
});
