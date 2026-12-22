import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryService } from "../src/service/index.mjs";
import { fixture, request } from "./helpers/context-read-compact-fill.mjs";
import { readSet } from "./helpers/context-read-compact.mjs";

const input = { ...request, semantic: false, representation: "context-compact-v2",
  types: ["memory", "card"], includeCardFetchRefs: true };
const body = "Telescope observations. " + "west ".repeat(900) + "The amber shutter closes at midnight.";
const full = "Field Notes\n" + body;

async function reader(options = {}, withLinkedCard = true) {
  let store;
  const { service } = fixture({ count: text => text.length }, { size: 1, withLinkedCard, createService(deps) {
    store = deps.storage.documentCards;
    return createMemoryService({ ...deps, ...options });
  } });
  // The fixture shares this card between evidence, visibility and delivery.
  if (withLinkedCard) {
    (await store.get(null, null, "field-notes")).body = body;
    const { visibilityInputs } = store;
    store.visibilityInputs = async (...args) => (await visibilityInputs(...args))
      .map(row => ({ ...row, sourceWithheld: false }));
  }
  return { read: (query = input.query) => service.readContext(readSet, { ...input, query }) };
}

test("direct library reads default to excerpt bytes for a mid-size linked card", async () => {
  const actual = await (await reader()).read();
  const whole = await (await reader({ documentCardBody: "whole" })).read();
  const excerpt = await (await reader({ documentCardBody: "excerpt" })).read();
  assert.equal(whole.assembly.items[1].body, full);
  assert.equal(whole.assembly.items[1].excerpt, undefined);
  assert.equal(excerpt.assembly.items[1].excerpt, "Card excerpt.");
  assert.ok(excerpt.assembly.items[1].ref);
  assert.ok(!JSON.stringify(excerpt).includes("amber shutter"));
  assert.equal(JSON.stringify(actual), JSON.stringify(excerpt));
  assert.notEqual(JSON.stringify(actual), JSON.stringify(whole));
});

test("without linked cards all modes return identical bytes across queries", async () => {
  const defaults = await reader({}, false);
  const excerpt = await reader({ documentCardBody: "excerpt" }, false);
  const whole = await reader({ documentCardBody: "whole" }, false);
  for (const query of ["telescope", "observation 0", "west dome"]) {
    const result = await defaults.read(query);
    assert.equal(result.assembly.items.length, 1);
    assert.equal(JSON.stringify(result), JSON.stringify(await excerpt.read(query)));
    assert.equal(JSON.stringify(result), JSON.stringify(await whole.read(query)));
  }
});
