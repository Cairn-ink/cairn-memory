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
  const { enqueue, deps: { clock } } = setup();
  const { sha256Hex } = clock;
  const hashed = [];
  clock.sha256Hex = value => {
    hashed.push(value);
    return sha256Hex(value);
  };
  assert.deepEqual(await enqueue([area]), { status: "accepted" });
  assert.deepEqual(await enqueue([converted(area)]), { status: "duplicate" });
  assert.deepEqual(await enqueue([area]), { status: "duplicate" });
  // Another text for the same event is also compared under the digest of earlier versions.
  hashed.length = 0;
  await assert.rejects(() => enqueue([{ ...area, content: "這間 30 m²。" }]), { code: "event_payload_conflict" });
  assert.equal(hashed.length, 2);
  assert.ok(hashed.every(value => value.includes("30 m2") && !value.includes("m²")));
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

const title = "倉庫保養（20 m²）";
const steps = Array(14).fill("- 每天早上８點開門，檢查 ① 號閥門。");
function cards(fake) {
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
  return puts;
}

test("a card is written with both texts", async () => {
  const body = [title, "", ...steps].join("\n");
  // A queued event can meet a store that declares the capability only at one of its two ends.
  for (const [admitted, run] of [[true, true], [true, false], [false, true], [false, false]]) {
    const fake = setup({ originalText: admitted });
    const puts = cards(fake);
    const service = createMemoryService(fake.deps);
    assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages: [user("plan", body)] }), { status: "accepted" });
    fake.storage.capabilities.originalText = run;
    assert.equal((await service.runCapture(scope, selection)).status, "done");
    assert.deepEqual(puts.map(card => [card.title, card.body, card.original]),
      [[title.normalize("NFKC"), body.normalize("NFKC"), admitted && run ? { title, body } : undefined]]);
    assert.equal(Object.hasOwn(puts[0], "original"), admitted && run);
    const embedded = fake.calls.filter(([method]) => method === "embed").flatMap(([, texts]) => texts);
    assert.notEqual(embedded.length, 0);
    assert.deepEqual(embedded, embedded.map(text => text.normalize("NFKC")));
  }
});

test("a receipt excerpt comes from the converted text", async () => {
  const fake = setup(), excerpts = [];
  const puts = cards(fake);
  fake.storage.suppressions.receiptWithheld = async (_tx, _scope, { excerpt }) => { excerpts.push(excerpt); return false; };
  // An excerpt of this length keeps the space at its end only when the text is already converted.
  const body = [title, ...steps].join(" ").padEnd(798, "人") + " ";
  const service = createMemoryService(fake.deps);
  await service.enqueueCapture(scope, { ...selection, messages: [user("plan", body)] });
  assert.equal((await service.runCapture(scope, selection)).status, "done");
  assert.equal(puts.length, 1);
  assert.deepEqual([...new Set(excerpts)], [body.normalize("NFKC")]);
});

test("an import hands over both texts", async () => {
  const fake = setup();
  const lone = user("lone", "一\ud800，二");
  // An import ignores a text as written that the caller claims.
  const claimed = [{ ...plain, id: "claimed plain" }, { ...area, id: "claimed area" }].map(message => ({ ...message, original: "Another text." }));
  assert.equal((await fake.service.importRawMessages(scope, [{
    client: "archive", sessionId: "old", messages: [area, plain, secret, lone, ...claimed],
  }])).imported, 6);
  const archived = fake.archived(scope.owner);
  assert.deepEqual(archived.slice(0, 2), [stored(area), plain]);
  assert.equal(Object.hasOwn(archived[2], "original"), false);
  assert.deepEqual([archived[3].content, archived[3].original], ["一\ufffd,二", cleanContent(lone.content)]);
  assert.deepEqual(archived.slice(4), [{ ...plain, id: "claimed plain" }, stored({ ...area, id: "claimed area" })]);
});
