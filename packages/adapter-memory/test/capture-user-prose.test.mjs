import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "../../core/test/helpers/service-fake.mjs";

const event = { client: "client", sessionId: "session", eventId: "event" };
const content = "Garden work plan\n\n" + "Volunteers will check the paths before the garden opens. ".repeat(16).trimEnd();
const messages = [{ id: "message", role: "user", content, occurredAtMs: 100 }];

function fixture(cardOptions) {
  const { deps } = serviceFake({ writes: true, capture: true, hasKey: false });
  const storage = createMemoryAdapter({ capabilities: { documentCards: true } });
  const service = createMemoryService({
    ...deps, storage, config: { documentCards: { enabled: true, ...cardOptions } },
    model: { ...deps.model, async call() { return { items: [] }; } },
  });
  const cards = () => storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope));
  return { service, cards };
}

test("ordinary capture saves the same pasted prose only with the user prose option on", async () => {
  for (const [options, expected] of [[{ userProse: true }, [content]], [{ userProse: false }, []], [{}, []]]) {
    const { service, cards } = fixture(options);
    assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
    assert.equal((await service.runCapture(scope, event)).status, "done");
    assert.deepEqual((await cards()).map(({ body }) => body), expected);
  }
});

test("userProse accepts booleans and rejects the same non-booleans as amendments", () => {
  for (const field of ["amendments", "userProse"]) {
    for (const value of ["true", 1, null, {}]) {
      assert.throws(() => fixture({ [field]: value }), { code: "invalid_input" });
    }
    for (const value of [true, false]) assert.doesNotThrow(() => fixture({ [field]: value }));
  }
});
