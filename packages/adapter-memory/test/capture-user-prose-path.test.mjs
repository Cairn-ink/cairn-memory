import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "../../core/test/helpers/service-fake.mjs";

const sentence = "The garden opens after sunrise. ";
const prose = sentence.repeat(24) + "The garden opens after noontime.";
const longProse = sentence.repeat(75).trimEnd();
const enabled = { enabled: true };
const optedIn = { ...enabled, userProse: true };

function fixture(register, model = {}) {
  const { deps: { config: _, ...deps } } = serviceFake({ writes: true, capture: true, hasKey: false });
  const storage = createMemoryAdapter({ capabilities: { documentCards: true }, now: () => 100 });
  const service = createMemoryService(register({
    ...deps, storage,
    model: { ...deps.model, async call() { return { items: [] }; }, ...model },
  }));
  return {
    async capture(content = prose, index = 0) {
      const event = { client: "client", sessionId: String(index), eventId: String(index) };
      const messages = [{ id: "message", role: "user", content, occurredAtMs: 100 + index }];
      const admission = await service.enqueueCapture(scope, { ...event, messages });
      assert.deepEqual(admission, { status: "accepted" });
      const run = await service.runCapture(scope, event);
      assert.equal(run.status, "done");
      const cards = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope));
      return { admission, run, cards };
    },
  };
}

const config = input => deps => ({ ...deps, config: input });
const cards = input => config({ documentCards: input });

function withInheritedConfig(value, create) {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "config");
  Object.defineProperty(Object.prototype, "config", { value, enumerable: true, configurable: true, writable: true });
  try {
    return create();
  } finally {
    if (previous) Object.defineProperty(Object.prototype, "config", previous);
    else Reflect.deleteProperty(Object.prototype, "config");
  }
}

async function assertDefaultCapture(service) {
  assert.deepEqual(await service.capture(), {
    admission: { status: "accepted" },
    run: { status: "done", result: {
      indexRevision: 0, memories: [], suppressedCount: 0, duplicateCount: 0, counters: { nearSkippedUnembedded: 0 },
    } },
    cards: [],
  });
}

test("baseline repro 1: capture ignores a hidden userProse under inherited documentCards", async () => {
  const documentCards = Object.defineProperty({ ...enabled }, "userProse", { value: true });
  await assertDefaultCapture(fixture(config(Object.create({ documentCards }))));
});

test("baseline repro 2: capture ignores a hidden userProse under inherited registration config", async () => {
  const documentCards = Object.defineProperty({ ...enabled }, "userProse", { value: true });
  const service = withInheritedConfig({ documentCards }, () => fixture(deps => deps));
  await assertDefaultCapture(service);
});

for (const [name, register] of [
  ["an accessor config", deps => Object.defineProperty(deps, "config", {
    enumerable: true, get: () => ({ documentCards: optedIn }),
  })],
  ["inherited documentCards", config(Object.create({ documentCards: optedIn }))],
  ["non-enumerable documentCards", config(Object.defineProperty({}, "documentCards", { value: optedIn }))],
  ["an accessor documentCards", config({ get documentCards() { return optedIn; } })],
  ["non-enumerable userProse", cards(Object.defineProperty({ ...enabled }, "userProse", { value: true }))],
  ["a non-boolean userProse under inherited documentCards", config(Object.create({
    documentCards: { ...enabled, userProse: undefined },
  }))],
  ["inherited userProse", cards(Object.assign(Object.create({ userProse: true }), enabled))],
  ["missing userProse", cards(enabled)],
]) {
  test(`capture ignores user prose opt-in through ${name}`, async () => {
    await assertDefaultCapture(fixture(register));
  });
}

test("capture ignores an inherited config with an enumerable userProse", async () => {
  const service = withInheritedConfig({ documentCards: optedIn }, () => fixture(deps => deps));
  await assertDefaultCapture(service);
});

test("a non-enumerable registration config still uses the inherited fallback", async () => {
  const service = withInheritedConfig({ documentCards: optedIn }, () =>
    fixture(deps => Object.defineProperty(deps, "config", { value: { documentCards: { enabled: false } } })));
  await assertDefaultCapture(service);
  const { cards: stored } = await service.capture(longProse, 1);
  assert.deepEqual(stored.map(({ body }) => body), [longProse]);
});

test("capture does not call an own enumerable userProse getter", async () => {
  let reads = 0;
  const service = fixture(cards({ ...enabled, get userProse() { reads++; return true; } }));
  await assertDefaultCapture(service);
  assert.equal(reads, 0);
});

test("plain registration opts in only with a true boolean userProse", async () => {
  const { cards: stored } = await fixture(cards(optedIn)).capture();
  assert.deepEqual(stored.map(({ body }) => body), [prose]);
  await assertDefaultCapture(fixture(cards({ ...enabled, userProse: false })));
  for (const userProse of [undefined, null, 1, "true", {}]) {
    assert.throws(() => fixture(cards({ ...enabled, userProse })), { code: "invalid_input" });
  }
});

test("characterization: inherited, hidden and accessor enabled and amendments retain their values", async () => {
  for (const options of [
    fields => Object.create(fields),
    fields => Object.defineProperties({}, {
      enabled: { value: fields.enabled }, amendments: { value: fields.amendments },
    }),
    fields => ({ get enabled() { return fields.enabled; }, get amendments() { return fields.amendments; } }),
  ]) {
    for (const [enabled, amendments, detected] of [[true, true, 1], [true, false, 0], [false, true, 0]]) {
      let calls = 0;
      const service = fixture(cards(options({ enabled, amendments })), {
        async detectChanges() { calls++; return { changes: [] }; },
        async verifyChange() { assert.fail("no change candidate should reach verification"); },
      });
      const { cards: initial } = await service.capture(longProse);
      const { cards: after } = await service.capture("The garden opens an hour later.", 1);
      assert.deepEqual(initial.map(({ body }) => body), enabled ? [longProse] : []);
      assert.deepEqual(after, initial);
      assert.equal(calls, detected);
    }
    assert.throws(() => fixture(cards(options({ enabled: "true" }))), { code: "invalid_input" });
    assert.throws(() => fixture(cards(options({ enabled: true, amendments: "true" }))), { code: "invalid_input" });
  }
});
