import assert from "node:assert/strict";
import test from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { cachedRawTokenRows } from "../src/context-raw-read.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const contextSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const address = id => ({ client: "fixture", sessionId: id, messageId: id });
const hidden = "The kiln contact is fixture@example.net.";
const control = "The kiln contact works at the front desk.";
const masked = "The kiln contact is [REDACTED].";
const cachedIds = adapter => cachedRawTokenRows(adapter.contextRead.raw).map(key => JSON.parse(JSON.parse(key)[4])).sort();

async function open(t) {
  const file = scratch();
  /** @type {any} */
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  let time = 100;
  adapter = createSqliteAdapter(storage, { now: () => ++time,
    capabilities: { contextRead: true, contextRawRead: true, documentCards: true, placement: true } });
  const read = work => adapter.uow.run(scope.owner, { readOnly: true }, work);
  const write = work => adapter.uow.run(scope.owner, { pauseLock: true }, work);
  const archive = (id, content, occurredAtMs) => write(tx => adapter.raw.archive(tx,
    { ...address(id), scope, eventId: id, payloadDigest: "a".repeat(64) },
    [{ id, role: "user", content, occurredAtMs }]));
  const search = async () => (await read(tx => adapter.contextRead.raw.search(tx, contextSet, "kiln", { limit: 20 })))
    .turns.map(turn => turn.messageId).sort();
  const mask = async () => seedFact(adapter, { ...scope, actionId: "passage", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(masked)], maskedSpans: 1 } });
  // An exact fact over the whole text, with no masked spans, withholds the row before any mask verdict is awaited.
  const withhold = async () => seedFact(adapter, { ...scope, actionId: "whole", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(hidden)] } });
  return { adapter, archive, search, mask, withhold };
}

test("a Raw row masked after a search counted it leaves the token cache on the next search", async t => {
  const { adapter, archive, search, mask } = await open(t);
  await archive("hidden", hidden, 1);
  await archive("control", control, 2);
  assert.deepEqual(await search(), ["control", "hidden"]);
  assert.deepEqual(cachedIds(adapter), ["control", "hidden"]);
  await mask();
  // The cached tokens still match the masked row's text; only its mask check keeps it out of the result and the cache.
  assert.deepEqual(await search(), ["control"]);
  assert.deepEqual(cachedIds(adapter), ["control"]);
  assert.deepEqual(await search(), ["control"]);
  assert.deepEqual(cachedIds(adapter), ["control"]);
});

test("a row masked before the first search is never cached", async t => {
  const { adapter, archive, search, mask } = await open(t);
  await archive("hidden", hidden, 1);
  await archive("control", control, 2);
  await mask();
  assert.deepEqual(await search(), ["control"]);
  assert.deepEqual(cachedIds(adapter), ["control"]);
});

test("a row an exact fact withholds before any mask verdict leaves the token cache on the next search", async t => {
  const { adapter, archive, search, withhold } = await open(t);
  await archive("hidden", hidden, 1);
  await archive("control", control, 2);
  assert.deepEqual(await search(), ["control", "hidden"]);
  assert.deepEqual(cachedIds(adapter), ["control", "hidden"]);
  await withhold();
  assert.deepEqual(await search(), ["control"]);
  assert.deepEqual(cachedIds(adapter), ["control"]);
});
