import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";
import { checkCardPurge } from "./helpers/dispatch-card-visibility.mjs";

const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const scope = { owner: "owner", namespace: null };
const actor = { kind: "mcp", client: null, sessionId: null };
const day = Date.UTC(2025, 0, 1);
const sha256Hex = text => createHash("sha256").update(text).digest("hex");

function fixture({ capabilities, config = {}, extract = () => ({ items: [] }) } = {}) {
  const storage = createMemoryAdapter({ capabilities });
  const models = [];
  const embeddings = [];
  const diagnostics = [];
  let onGate;
  const service = createMemoryService({
    storage, config, diagnostics: event => diagnostics.push(event),
    clock: { nowMs: () => day, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex() { assert.fail("Unexpected keyed hash"); } },
    gate: { async assertOpen(owner, phase) {
      assert.equal(owner, scope.owner);
      await onGate?.(phase);
    } },
    tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call(stage, { input }) {
        models.push({ stage, input });
        return stage === "extract" ? extract(input) : { transitions: [] };
      },
      async detectChanges({ input }) {
        models.push({ stage: "detect", input });
        return { changes: [] };
      },
      async verifyChange() { assert.fail("Unexpected amendment verification"); },
    },
    embedder: { model: "fixture", dimensions: 2, async embed(texts) {
      embeddings.push(...texts);
      return texts.map(() => Float32Array.of(1, 0));
    } },
  });
  return { storage, service, models, embeddings, diagnostics,
    read: work => storage.uow.run(scope.owner, { readOnly: true }, work),
    write: work => storage.uow.run(scope.owner, { pauseLock: true }, work),
    async forget(id) {
      assert.equal((await service.forget(scope, id, actor)).status, "forgotten");
    },
    async enqueue(sessionId, content, occurredAtMs = day) {
      const selection = { client: "client", sessionId, eventId: sessionId };
      const messages = [{ id: "message", role: "user", content, occurredAtMs }];
      assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
      return selection;
    },
    async during(phase, occurrence, mutate, run) {
      let committed = false;
      onGate = async current => {
        if (current !== phase || --occurrence !== 0) return;
        await mutate();
        committed = true;
      };
      try {
        const result = await run();
        assert.equal(committed, true, "the mutation must commit while the selected gate is pending");
        return result;
      } finally {
        onGate = undefined;
      }
    },
  };
}

test("the relation judge withholds a memory forgotten during dispatch", async () => {
  async function judge(phase) {
    const f = fixture({ capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true } });
    const insert = (text, vector) => f.write(tx => f.storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256Hex(text), kind: "fact", origin: "explicit", confidence: 1,
      source: actor, embedding: { model: "fixture", vector },
    }, [], day));
    const { id, revision } = await insert("The ridge route stays open.", Float32Array.of(1, 0));
    const previous = await insert("The river route closes at dusk.", Float32Array.of(0.8, 0.6));
    const result = await f.during(phase, 1, () => f.forget(previous.id), () =>
      f.service.judgeRelations(scope, { id, revision }));
    return { result, models: f.models, diagnostics: f.diagnostics };
  }
  const before = await judge("pre-send");
  assert.deepEqual(before, { result: { status: "skipped", reason: "stale" }, models: [], diagnostics: [] });
  assert.deepEqual(await judge("dispatch"), before);
});

test("classification withholds a card purged during dispatch", () =>
  checkCardPurge(() => createMemoryAdapter({ capabilities: { documentCards: true, placement: true } })));

for (const stage of ["extraction", "candidate embedding", "card embedding"]) {
  test(`capture withholds text forgotten during ${stage} dispatch`, async () => {
    const text = "Store the lantern under the stairs.";
    async function capture(phase, occurrence) {
      const card = stage === "card embedding";
      const f = fixture({
        capabilities: { rawArchive: true, documentCards: card }, config: { documentCards: { enabled: card } },
        extract: ({ messages }) => ({ items: card ? [] : messages.map(({ content, index }) =>
          ({ content, kind: "fact", confidence: 0.9, sourceIndices: [index] })) }),
      });
      const saved = await f.service.save(scope, text, actor);
      assert.equal(saved.status, "saved");
      f.embeddings.length = 0;
      const selection = await f.enqueue("capture", text);
      const result = await f.during(phase, occurrence, async () => {
        await f.forget(saved.item.id);
        const admission = await f.read(tx => f.storage.capture.load(tx, { ...selection, scope }));
        assert.deepEqual(admission.messages.map(({ content }) => content), [""]);
      }, () => f.service.runCapture(scope, selection, card ? { document: true } : undefined));
      return { result, models: f.models, embeddings: f.embeddings, diagnostics: f.diagnostics };
    }
    const before = await capture(stage === "candidate embedding" ? "post-send" : "pre-send",
      stage === "card embedding" ? 2 : 1);
    assert.equal(before.result.status, stage === "extraction" ? "failed" : "done");
    if (stage === "extraction") assert.deepEqual(before.result, { status: "failed", code: "ingest_inputs_changed" });
    assert.deepEqual(before.embeddings, []);
    assert.deepEqual(await capture("dispatch", stage === "extraction" ? 1 : 2), before);
  });
}

test("amendment detection withholds an earlier card purged during dispatch", async () => {
  async function detect(phase) {
    const f = fixture({ capabilities: { documentCards: true },
      config: { documentCards: { enabled: true, amendments: true } } });
    const seed = await f.enqueue("plan", "The workshop hatch opens at eight.");
    const initial = await f.service.runCapture(scope, seed, { document: true });
    assert.equal(initial.status, "done");
    const [card] = await f.read(tx => f.storage.documentCards.list(tx, scope));
    const correction = await f.enqueue("correction", "The workshop hatch now opens at ten.", day + 86_400_000);
    const result = await f.during(phase, 2, () =>
      f.write(tx => f.storage.documentCards.purgeById(tx, scope, card.id, "forget")), () =>
      f.service.runCapture(scope, correction));
    return { result, models: f.models, diagnostics: f.diagnostics };
  }
  const before = await detect("pre-send");
  assert.equal(before.result.status, "done");
  assert.deepEqual(before.models.map(({ stage }) => stage), ["extract", "extract"]);
  assert.deepEqual(await detect("dispatch"), before);
});
