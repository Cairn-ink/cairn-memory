import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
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
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), hmacHex: () => assert.fail("unexpected HMAC"),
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

// Keep fixture data out of assertion diagnostics, including on failure.
export function checkEqual(actual, expected, label) {
  assert.ok(isDeepStrictEqual(actual, expected), label);
}

export function checkAbsent(value) {
  assert.ok(!/excluded-id|excluded-content/.test(JSON.stringify(value)), "omitted data escaped");
}

export async function captureBatch(storage, { control = false, createService, inspect = async () => {} } = {}) {
  const { enqueue, load, service, requests, embedded, diagnostics } = fixture(storage, undefined, createService);
  const input = control ? kept : mixed;
  checkEqual(await enqueue(input), { status: "accepted" }, "initial admission");
  const admission = await load();
  checkEqual(admission.messages, kept, "stored survivors");
  checkAbsent(admission);
  await inspect();
  checkEqual(await enqueue(input), { status: "duplicate" }, "identical replay");
  if (!control) {
    const replace = change => mixed.map(m => m === omitted ? { ...m, ...change } : m);
    const changed = replace({ content: "!".repeat(21_000) });
    checkEqual(await enqueue(changed), { status: "duplicate" }, "omitted content replay");
    checkEqual((await load()).key.payloadDigest, admission.key.payloadDigest, "stored digest after replay");
    for (const replay of [
      replace({ id: "another" }), replace({ role: "assistant" }), replace({ occurredAtMs: 1001 }),
      [omitted, ...kept], kept,
    ]) {
      await assert.rejects(enqueue(replay), { code: "event_payload_conflict" }, "event identity changed");
    }
    checkEqual(await load(), admission, "admission after conflicts");
  }
  checkEqual(diagnostics, control ? [] : [
    { version: 1, stage: "capture", layer: "core_validation", reason: "capture_message_oversize" },
  ], "admission diagnostics");
  checkEqual((await service.runCapture(scope, event)).status, "done", "capture completed");
  checkEqual(requests.flatMap(({ request }) => request.input.messages.map(m => m.content)),
    kept.map(m => m.content), "model inputs");
  checkAbsent([await load(), requests, embedded, diagnostics]);
  await inspect();
  return { requests, embedded };
}
