import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryService } from "../src/service/index.mjs";
import { fixture, request } from "./helpers/context-read-compact-fill.mjs";
import { readSet } from "./helpers/context-read-compact.mjs";

const input = { ...request, semantic: false, representation: "context-compact-v2",
  types: ["memory", "card"], includeCardFetchRefs: true };
const english = n => "telescope" + "a".repeat(349 - 9) + "🌙" + "b".repeat(n - 353) + "🌙";
const middle = english(5999);
const large = english(6001);
const chinese = "望遠鏡".repeat(2000);
const cards = result => result.assembly.items.filter(item => item.ref);

function reader(documentCardBody, bodies, count = text => text.length, now = () => 0, order) {
  return fixture({ count }, { size: order ? 2 : 1, withLinkedCard: true, now, createService(deps) {
    const { documentCards: store, contextRead } = deps.storage;
    const { get, cardsForMemories, visibilityInputs } = store;
    const { evidence } = contextRead;
    const original = ref => ref.type === "memory" ? ref : { ...ref, id: "field-notes" };
    const parent = id => "observation-" + id;
    const variant = (card, id) => ({ ...card, id, body: bodies[Number(id)] ?? card.body,
      ...(order && { title: "Log " + id,
        ...(card.sourceMemories && { sourceMemories: [{ ...card.sourceMemories[0], id: parent(id) }] }) }),
    });
    store.cardsForMemories = async (...args) => order
      ? bodies.map((_, i) => ({ memoryId: parent(i), cardId: String(i) }))
      : (await cardsForMemories(...args)).flatMap(({ memoryId }) =>
        bodies.map((_, i) => ({ memoryId, cardId: String(i) })));
    store.get = async (tx, scope, id) => variant(await get(tx, scope, "field-notes"), id);
    store.visibilityInputs = async (tx, scope, refs) =>
      (await visibilityInputs(tx, scope, refs.map(original))).map((row, i) =>
        ({ ...row, sourceWithheld: false, card: variant(row.card, refs[i].id),
          ...(order && { memoryStates: new Map([[parent(refs[i].id), row.memoryStates.get(parent(0))]]) }),
        }));
    contextRead.evidence = async (tx, set, refs) =>
      (await evidence(tx, set, refs.map(original))).map((row, i) => row.type === "card"
        ? { ...row, item: { ...variant(row.item, refs[i].id), ref: refs[i],
          ...(order && { triggerMemoryRefs: [{ ...row.item.triggerMemoryRefs[0], id: parent(refs[i].id) }] }) } }
        : order && row.ref.id === parent(0)
          ? { ...row, receipts: [{ ...row.receipts[0], occurredAtMs: Date.UTC(2026, 0, 2) }] } : row);
    return createMemoryService({ ...deps, contextReadOrder: order, documentCardBody });
  } });
}

const read = (mode, ...args) => reader(mode, ...args).service.readContext(readSet, input);

test("A1 default and excerpt match the pass-one reference byte for byte", async () => {
  for (const bodies of [[undefined], [middle, large], [chinese]]) {
    const { service, reference } = reader(undefined, bodies);
    const actual = await service.readContext(readSet, input);
    const expected = await reference(actual, 1, input);
    assert.equal(JSON.stringify(actual.assembly), JSON.stringify(expected.assembly));
    assert.equal(JSON.stringify((await read("excerpt", bodies)).assembly), JSON.stringify(expected.assembly));
    if (bodies[0]) assert.equal(cards(actual)[0].excerpt, "Card excerpt.");
  }
});

test("A2 whole threshold, title, Unicode boundaries and redeemable ref", async () => {
  for (const body of [middle, chinese, large]) {
    const [before] = cards(await read("excerpt", [body]));
    assert.equal(before.excerpt, "Card excerpt.");
    assert.ok(before.body.isWellFormed());
    const { service } = reader("whole", [body]);
    const [after] = cards(await service.readContext(readSet, input));
    assert.equal(after.ref, before.ref);
    if (body === large) assert.deepEqual(after, before);
    else {
      assert.equal(after.excerpt, undefined);
      assert.equal(after.body, "Field Notes\n" + body);
    }
    assert.equal((await service.fetchEvidence(readSet, { ref: after.ref })).page.text, body);
  }
});

test("A2 extra budget preserves the card set and order", async () => {
  const bodies = [middle, chinese];
  const before = cards(await read("excerpt", bodies));
  const after = cards(await read("whole", bodies));
  assert.equal(before.length, 2);
  assert.deepEqual(after.map(c => c.ref), before.map(c => c.ref));
  assert.equal(after[0].body, "Field Notes\n" + middle);
  assert.deepEqual(after[1], before[1]);
});

test("A2 byte limit keeps the first excerpt and still tries the second", async () => {
  const bodies = ["界".repeat(24000), middle];
  const after = cards(await read("whole", bodies, text => Math.ceil(text.length / 5)));
  assert.equal(after[0].excerpt, "Card excerpt.");
  assert.equal(after[1].body, "Field Notes\n" + middle);
});

test("A2 deadline during the second trial rolls back both swaps", async () => {
  let time = 0;
  const bodies = [middle, chinese];
  const before = await read("excerpt", bodies);
  const after = await read("whole", bodies, text => {
    if (text === chinese) time = 100000;
    return text.length;
  }, () => time);
  assert.ok(time);
  assert.deepEqual(after, before);
});

test("invalid document body mode is rejected", () => {
  assert.throws(() => reader("unknown", [middle]), { code: "invalid_input" });
});

for (const order of ["date", "rank"]) {
  for (const size of [2, 1]) test(`whole ${order} order redeems ${size} linked cards`, async () => {
    const bodies = ["a", "b"].slice(0, size).map(letter => "telescope\n" + letter.repeat(4200));
    const { service } = reader("whole", bodies, text => Math.ceil(text.length / 2), undefined, order);
    const result = await service.readContext(readSet, input);
    assert.match(result.assembly.items[0].body, order === "rank" ? /observation 0/ : /observation 1/);
    assert.equal(cards(result).length, size);
    for (const item of cards(result)) {
      const { title, page } = await service.fetchEvidence(readSet, { ref: item.ref });
      assert.ok(item.body === title + "\n" + page.text, "whole body must match redeemed " + title);
    }
  });
}

test("rejected notice trial preserves the accepted snapshot room", async () => {
  const first = "telescope\n" + "─".repeat(10000);
  const trial = n => read("whole", [first, "telescope\n" + "界".repeat(n), "omitted"],
    text => Math.ceil(text.length / 5));
  // Locate the first three-byte increment that no longer fits with the notice.
  // The plain variant still fits there, but not another 100 characters later.
  let low = 9000, high = 12000;
  assert.equal(cards(await trial(low))[1].excerpt, undefined);
  assert.equal(cards(await trial(high))[1].excerpt, "Card excerpt.");

  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (cards(await trial(mid))[1].excerpt) high = mid;
    else low = mid;
  }
  assert.equal((await trial(low)).snapshot, null);
  const accepted = await trial(high + 100);
  const boundary = await trial(high);
  assert.ok(boundary.assembly.omissions);
  assert.equal(cards(boundary)[0].body, "Field Notes\n" + first);
  assert.equal(cards(boundary)[1].excerpt, "Card excerpt.");
  assert.deepEqual(boundary.assembly, accepted.assembly);
  assert.ok(accepted.snapshot);
  assert.ok(boundary.snapshot, "accepted pack still has room for its snapshot");
});
