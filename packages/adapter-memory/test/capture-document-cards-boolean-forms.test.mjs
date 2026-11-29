import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "../../core/test/helpers/service-fake.mjs";

const event = { client: "client", sessionId: "session", eventId: "event" };
// Below the any-role length rule, so only the opt-in user prose rule could make it a card.
const prose = "Garden work plan\n\n" + "Volunteers will check the paths before the garden opens. ".repeat(16).trimEnd();
// At the any-role length rule, which applies with or without the opt-in.
const long = "Garden handbook\n\n" + "Volunteers will check the paths before the garden opens. ".repeat(30).trimEnd();

/** @param {boolean} capability @param {unknown} documentCards */
function fixture(capability, documentCards) {
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const storage = createMemoryAdapter({ capabilities: { documentCards: capability } });
  const service = createMemoryService({
    ...deps, storage, config: { documentCards },
    model: { ...deps.model, async call() { return { items: [] }; } },
  });
  const cards = () => capability
    ? storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope))
    : Promise.resolve([]);
  return { service, cards };
}

/** @param {ReturnType<typeof fixture>} f @param {string} content */
async function capture({ service, cards }, content) {
  const messages = [{ id: "message", role: "user", content, occurredAtMs: 100 }];
  assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
  assert.equal((await service.runCapture(scope, event)).status, "done");
  return (await cards()).map(({ body }) => body);
}

test("a boolean documentCards service option is still rejected as before", () => {
  for (const value of [true, false]) {
    assert.throws(() => fixture(true, value), { code: "invalid_input" });
  }
});

test("a boolean documentCards storage capability keeps the prior routing without userProse", async () => {
  assert.deepEqual(await capture(fixture(true, { enabled: true }), prose), []);
  assert.deepEqual(await capture(fixture(true, { enabled: true }), long), [long]);
  assert.deepEqual(await capture(fixture(true, { enabled: true, amendments: false }), prose), []);
  assert.deepEqual(await capture(fixture(false, { enabled: true }), long), []);
});
