import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "../../core/test/helpers/service-fake.mjs";

const event = { client: "client", sessionId: "session", eventId: "event" };
const sentence = "The garden opens after sunrise. ";

function fixture(documentCards) {
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const storage = createMemoryAdapter({ capabilities: { documentCards: true }, now: () => 100 });
  const service = createMemoryService({
    ...deps, storage, config: { documentCards },
    model: { ...deps.model, async call() { return { items: [] }; } },
  });
  return {
    async capture(content) {
      const messages = [{ id: "message", role: "user", content, occurredAtMs: 100 }];
      const admission = await service.enqueueCapture(scope, { ...event, messages });
      assert.deepEqual(admission, { status: "accepted" });
      const run = await service.runCapture(scope, event);
      assert.equal(run.status, "done");
      const cards = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope));
      return { admission, run, cards };
    },
  };
}

test("capture ignores userProse inherited from a documentCards prototype", async () => {
  const options = Object.assign(Object.create({ userProse: true }), { enabled: true });
  const { cards } = await fixture(options).capture(sentence.repeat(25));
  assert.equal(cards.length, 0);
});

test("capture ignores userProse inherited from Object.prototype", async () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "userProse");
  Object.defineProperty(Object.prototype, "userProse", { value: true, configurable: true });
  try {
    const { cards } = await fixture({ enabled: true }).capture(sentence.repeat(25));
    assert.equal(cards.length, 0);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, "userProse", previous);
    else Reflect.deleteProperty(Object.prototype, "userProse");
  }
});

test("an own undefined userProse value is invalid input", () => {
  assert.throws(() => fixture({ enabled: true, userProse: undefined }), { code: "invalid_input" });
});

test("long_any capture results and stored cards are identical across userProse settings", async () => {
  const content = sentence.repeat(50);
  const omitted = await fixture({ enabled: true }).capture(content);
  assert.equal(omitted.cards.length, 1);
  assert.deepEqual(await fixture({ enabled: true, userProse: false }).capture(content), omitted);
  assert.deepEqual(await fixture({ enabled: true, userProse: true }).capture(content), omitted);
});
