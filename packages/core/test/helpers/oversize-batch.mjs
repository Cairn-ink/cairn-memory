import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createMemoryService } from "../../src/service/index.mjs";

export const scope = { owner: "owner", namespace: null };
const event = { client: "client", sessionId: "session", eventId: "event" };
const message = (id, content) => ({ id, content, role: "user", occurredAtMs: 1000 });
export const omitted = message("excluded-id", "excluded-content ".repeat(1200).slice(0, 20_001));
const kept = [
  message("first", "The garden gate is red."),
  message("middle", "The shed is blue. ".repeat(1200).slice(0, 19_998) + "🌱"),
  message("last", "The bench is green."),
];
export const mixed = [kept[0], kept[1], omitted, kept[2]];

export function fixture(storage, captureMessageMaxUnits, createService = createMemoryService) {
  const requests = [], diagnostics = [], embedded = [];
  const countTokens = () => 100;
  const service = createService({
    storage, captureMessageMaxUnits, config: {},
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), hmacHex: assert.fail,
      sha256Hex: text => createHash("sha256").update(text).digest("hex") },
    diagnostics: e => diagnostics.push(e),
    tokens: { countTokens }, gate: { async assertOpen() {} },
    model: { model: "fixture", contextWindow: 128_000, countTokens,
      async call(stage, request) {
        requests.push({ stage, request });
        return { items: request.input.messages.map(({ index, content }) => ({
          kind: "fact", confidence: 1, sourceIndices: [index], content: content.split(".")[0] + ".",
        })) };
      } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      embedded.push(...texts);
      return texts.map((_, index) => {
        const vector = new Float32Array(1536);
        vector[index] = 1;
        return vector;
      });
    } },
  });
  const enqueue = messages => service.enqueueCapture(scope, { ...event, messages });
  const load = () => storage.uow.run(scope.owner, { readOnly: true },
    tx => storage.capture.load(tx, { scope, ...event }));
  return { enqueue, load, diagnostics, requests, embedded, service };
}

export function checkAbsent(value) {
  assert.doesNotMatch(JSON.stringify(value), /excluded-id|excluded-content/);
}

export async function captureBatch(storage, { control = false, createService, inspect = async () => {} } = {}) {
  const { enqueue, load, service, requests, embedded, diagnostics } = fixture(storage, undefined, createService);
  const input = control ? kept : mixed;
  assert.deepEqual(await enqueue(input), { status: "accepted" });
  const admission = await load();
  assert.deepEqual(admission.messages, kept);
  checkAbsent(admission);
  await inspect();
  assert.deepEqual(await enqueue(input), { status: "duplicate" });
  if (!control) {
    await assert.rejects(enqueue(mixed.map(m => m === omitted
      ? { ...m, content: m.content.slice(0, -1) + "!" } : m)), { code: "event_payload_conflict" });
    await assert.rejects(enqueue(kept), { code: "event_payload_conflict" });
    assert.deepEqual(await load(), admission);
  }
  assert.deepEqual(diagnostics, control ? [] : [
    { version: 1, stage: "capture", layer: "core_validation", reason: "capture_message_oversize" },
  ]);
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.deepEqual(requests.flatMap(({ request }) => request.input.messages.map(m => m.content)),
    kept.map(m => m.content));
  checkAbsent([await load(), requests, embedded, diagnostics]);
  await inspect();
  return { requests, embedded };
}
