import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanContent } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const selection = { client: "client", sessionId: "session", eventId: "event" };
const user = (id, content) => ({ id, role: "user", content, occurredAtMs: 100 });
const converted = message => ({ ...message, content: message.content.normalize("NFKC") });
const stored = message => ({ ...converted(message), original: message.content });
const area = user("area", "這間 20 m²，一共 10² 盒。");
const plain = user("plain", "Water the orchids on Mondays.");
const secret = user("secret", `金鑰是 sk-${"a1B2c3D4".repeat(4)}，不要外傳`);

function setup({ originalText = true } = {}) {
  const fake = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: {} });
  Object.assign(fake.storage.capabilities, { fingerprintKey: true, ...(originalText && { originalText }) });
  fake.hooks.eligible = batch => batch.map((_, position) => position);
  const service = createMemoryService(fake.deps);
  return { ...fake, service, enqueue: (messages, event = selection) => service.enqueueCapture(scope, { ...event, messages }),
    admitted: () => fake.calls.findLast(([method]) => method === "capture.admit")[2] };
}

test("admission hands over the converted text, and the text as it was written beside it", async () => {
  const { enqueue, admitted } = setup();
  assert.deepEqual(await enqueue([area, plain, secret]), { status: "accepted" });
  assert.deepEqual(admitted().slice(0, 2), [stored(area), plain]);
  assert.deepEqual(Object.keys(admitted()[2]).sort(), ["content", "id", "occurredAtMs", "role"]);
  assert.match(admitted()[2].content, /\[REDACTED\]/u);
});

test("a store that does not declare the capability receives only the converted text", async () => {
  const { service, enqueue, admitted, archived } = setup({ originalText: false });
  assert.deepEqual(await enqueue([area]), { status: "accepted" });
  assert.deepEqual(admitted(), [converted(area)]);
  await service.importRawMessages(scope, [{ client: "archive", sessionId: "old", messages: [area] }]);
  assert.deepEqual(archived(scope.owner), [converted(area)]);
});

test("the text as it was written does not change what an event is", async () => {
  const { enqueue } = setup();
  assert.deepEqual(await enqueue([area]), { status: "accepted" });
  assert.deepEqual(await enqueue([converted(area)]), { status: "duplicate" });
  assert.deepEqual(await enqueue([area]), { status: "duplicate" });
});

test("a caller cannot hand over a text as written of its own", async () => {
  const { enqueue, calls } = setup();
  await assert.rejects(() => enqueue([{ ...plain, original: "Another text." }]), { code: "invalid_input" });
  assert.equal(calls.some(([method]) => method === "capture.admit"), false);
});

test("a message that is refused at admission loses both texts", async () => {
  const { service, enqueue, admitted } = setup();
  const saved = await service.save(scope, area.content, { kind: "mcp", client: null, sessionId: null });
  assert.equal((await service.forget(scope, saved.item.id, { kind: "mcp", client: null, sessionId: null })).status, "forgotten");
  assert.deepEqual(await enqueue([area, plain]), { status: "accepted" });
  assert.deepEqual(admitted(), [{ ...area, content: "" }, plain]);
  assert.equal(JSON.stringify(admitted()).includes("m²"), false);
});

test("the model reads the converted text, and the archive receives both", async () => {
  const fake = setup();
  await fake.enqueue([area]);
  fake.hooks.model = () => ({ items: [{ content: "The flat has 20 m².", kind: "fact", confidence: 0.9, sourceIndices: [0] }] });
  assert.equal((await fake.service.runCapture(scope, selection)).status, "done");
  const requests = fake.calls.filter(([method]) => method === "model.call").map(([, , request]) => request);
  assert.deepEqual(requests.map(({ input }) => input), [{ messages: [{ index: 0, role: "user", content: converted(area).content }] }]);
  assert.equal(JSON.stringify(requests).includes("m²"), false);
  assert.deepEqual(fake.archived(scope.owner), [stored(area)]);
  const [item] = fake.mutations.find(({ method }) => method === "capture.finish").args[1];
  assert.equal(JSON.stringify(item).includes("²"), false, "a memory and its excerpt keep the converted text");
});

test("a card is written with both texts", async () => {
  const title = "倉庫保養（20 m²）";
  const body = [title, "", ...Array(14).fill("- 每天早上８點開門，檢查 ① 號閥門。")].join("\n");
  for (const originalText of [true, false]) {
    const fake = setup({ originalText });
    const puts = [];
    fake.storage.capabilities.documentCards = true;
    fake.storage.documentCards = {
      async get() { return null; },
      async put(_tx, _scope, card) { puts.push(card); return { status: "inserted" }; },
      async visibilityInputs(_tx, _scope, refs, { newCard } = {}) {
        return refs.map(() => ({ ...newCard, requestedScope: scope, memoryStates: new Map(), sourceWithheld: false }));
      },
    };
    fake.deps.config = { documentCards: { enabled: true } };
    fake.hooks.model = () => ({ items: [] });
    const service = createMemoryService(fake.deps);
    assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [user("plan", body)] }), { status: "accepted" });
    assert.equal((await service.runCapture(scope, selection)).status, "done");
    assert.deepEqual(puts.map(card => [card.title, card.body, card.original]),
      [[title.normalize("NFKC"), body.normalize("NFKC"), originalText ? { title, body } : undefined]]);
    assert.equal(Object.hasOwn(puts[0], "original"), originalText);
  }
});

test("an import hands over both texts", async () => {
  const fake = setup();
  const lone = user("lone", "一\ud800，二");
  assert.equal((await fake.service.importRawMessages(scope, [{ client: "archive", sessionId: "old", messages: [area, plain, secret, lone] }])).imported, 4);
  const archived = fake.archived(scope.owner);
  assert.deepEqual(archived.slice(0, 2), [stored(area), plain]);
  assert.equal(Object.hasOwn(archived[2], "original"), false);
  assert.deepEqual([archived[3].content, archived[3].original], ["一\ufffd,二", cleanContent(lone.content)]);
});
