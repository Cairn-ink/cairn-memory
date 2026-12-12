import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { coreDigest } from "../../src/index.mjs";
import { createMemoryService } from "../../src/service/index.mjs";

export const scope = { owner: "fixture-owner", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const sha256Hex = text => createHash("sha256").update(text).digest("hex");

export function redactionService(storage, config = {}, dimensions = 1) {
  const sends = [];
  let output;
  let now = 10_000;
  let events = 0;
  const vector = Float32Array.from({ length: dimensions }, (_, index) => Number(index === 0));
  const service = createMemoryService({
    storage, config,
    clock: { nowMs: () => now++, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: {
      model: "test", contextWindow: 32_768, countTokens: () => 1,
      async call(stage) {
        assert.equal(stage, "extract");
        return output;
      },
    },
    embedder: { model: "test", dimensions, async embed(texts) {
      sends.push(...texts);
      return texts.map(() => vector.slice());
    } },
  });
  const read = id => storage.uow.run(scope.owner, { readOnly: true }, tx => storage.memories.get(tx, scope, id));
  const visible = id => storage.uow.run(scope.owner, { readOnly: true }, async tx =>
    (await storage.fence.assertVisible(tx, { owner: scope.owner, namespaces: [null] },
      [{ type: "memory", id, namespace: null }], "read")).length > 0);
  async function capture(text, sourceText = "Discuss scheduling for the next shift.", quantities) {
    events++;
    const event = { client: "client", sessionId: `shift-${events}`, eventId: `capture-${events}` };
    output = { items: [{ content: text, sourceIndices: [0], kind: "fact", confidence: 0.9 }],
      ...(quantities && { quantities }) };
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [{
      id: `turn-${events}`, content: sourceText, role: "user", occurredAtMs: now++,
    }] })).status, "accepted");
    const finished = await service.runCapture(scope, event);
    assert.equal(finished.status, "done", finished.code);
    assert.deepEqual(await service.runCapture(scope, event), finished);
    for (const memory of finished.result.memories) {
      assert.deepEqual(Object.keys(memory).sort(), ["id", "outcome", "revision"]);
    }
    return finished.result.memories;
  }
  return { service, sends, capture, read, visible, save: text => service.save(scope, text, source),
    correct: (item, text) => service.correct(scope, item.id, item.revision, text, source),
    forget: id => service.forget(scope, id, source),
    async seedLegacy(text) {
      const { value } = await coreDigest(text);
      return storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + value, source, kind: "fact", origin: "explicit", confidence: 1,
        embedding: { model: "test", vector },
      }, [], now++));
    },
  };
}

export const crossoverPaths = ["capture", "save", "correct"];

export async function checkCrossover(storage, path, legacy, dimensions) {
  const f = redactionService(storage, {}, dimensions);
  const text = "Send calendar reminders to scheduler@example.net on weekdays.";
  const masked = "Send calendar reminders to [REDACTED] on weekdays.";
  const target = path === "correct" ? (await f.save("Use the north entrance for deliveries.")).item : null;
  let memory;
  if (legacy) {
    // The unmasked row uses core-next's persisted hash. The engine writes the
    // forget fact from that stored row using the unchanged fact derivation.
    memory = await f.seedLegacy(text);
    assert.equal((await f.read(memory.id)).text, text);
  } else if (path === "capture") {
    [memory] = await f.capture(text);
  } else if (path === "save") {
    const result = await f.save(text);
    assert.equal(result.status, "saved");
    memory = result.item;
    assert.equal(memory.text, masked);
  } else {
    const result = await f.correct((await f.save("The loading door needs a new handle.")).item, text);
    assert.equal(result.status, "saved");
    memory = result.item;
    assert.equal(memory.text, masked);
  }
  if (!legacy) assert.equal((await f.read(memory.id)).text, masked);
  assert.equal((await f.forget(memory.id)).status, "forgotten");
  assert.equal(await f.visible(memory.id), false);

  if (path === "capture") {
    assert.deepEqual(await f.capture(text, text), []);
    assert.deepEqual(await f.capture(text), []);
  } else if (path === "save") {
    assert.equal((await f.save(text)).status, "suppressed");
  } else {
    assert.equal((await f.correct(target, text)).status, "suppressed");
    assert.equal((await f.read(target.id)).text, target.text);
  }
}
