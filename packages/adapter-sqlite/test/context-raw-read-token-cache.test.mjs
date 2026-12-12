import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";

// Every text the Raw reader tokenizes is recorded here, so a test can tell a cached row from a fresh one.
const core = JSON.stringify(import.meta.resolve("@cairn-ink/core"));
const observedCore = "data:text/javascript," + encodeURIComponent(`
  export * from ${core};
  import { termFrequencies as frequencies } from ${core};
  export const observation = { texts: [], onText: null };
  export function termFrequencies(text) {
    observation.texts.push(text);
    observation.onText?.(text);
    return frequencies(text);
  }
`);
// Every mask verdict the Raw reader waits for is announced here, so a test can stop a search while it counts.
const maskedRead = JSON.stringify(new URL("../src/masked-read.mjs", import.meta.url).href);
const observedMask = "data:text/javascript," + encodeURIComponent(`
  export * from ${maskedRead};
  import { maskedOutcome as outcome } from ${maskedRead};
  export const maskObservation = { onOutcome: null };
  export async function maskedOutcome(checks) {
    maskObservation.onOutcome?.();
    return outcome(checks);
  }
`);
const rawReader = new URL("../src/context-raw-read.mjs", import.meta.url).href;
const observed = { "@cairn-ink/core": observedCore, "./masked-read.mjs": observedMask };
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(context.parentURL === rawReader && Object.hasOwn(observed, specifier) ? observed[specifier] : specifier,
      context);
  },
});
const { observation } = await import(observedCore);
const { maskObservation } = await import(observedMask);
let createSqliteAdapter, cachedRawTokenRows;
try {
  ({ createSqliteAdapter } = await import("../src/adapter.mjs"));
  ({ cachedRawTokenRows } = await import("../src/context-raw-read.mjs"));
} finally {
  hook.deregister();
}
const { openStorage } = await import("../src/schema/open.mjs");
const { receiptIdentityDenial, receiptIdentityKey } = await import("../src/receipt-identity.mjs");
const { archivedReceiptExcerpt, scopeKey } = await import("../src/storage-values.mjs");
const { scratch, seedFact, sha256 } = await import("./storage-fixtures.mjs");
const { hostedV1Digest } = await import("../../core/src/privacy/fingerprint.mjs");

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const session = { client: "client", sessionId: "thread" };
const source = { kind: "mcp", client: null, sessionId: null };
const write = (adapter, work) => adapter.uow.run(scope.owner, { pauseLock: true }, work);
const message = (id, content) => ({ id, role: "user", content, occurredAtMs: Date.UTC(2025, 0, 2) });
// The message ids of the rows whose tokens a reader keeps (each cached key is the row's encoded primary key).
const cachedIds = adapter => cachedRawTokenRows(adapter.contextRead.raw).map(key => JSON.parse(JSON.parse(key)[4])).sort();

async function open(t, path) {
  const file = path ? null : scratch();
  const storage = await openStorage(path ?? file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { contextRead: true, contextRawRead: true } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await adapter.close(); } };
  t.after(async () => {
    try { await close(); }
    finally { file?.remove(); }
  });
  return { adapter, port: storage.port, path: path ?? file.path, close };
}

async function publish(adapter) {
  for (let i = 0; i < 5; i++) if (await adapter.maintainContextRaw(readSet)) return;
  assert.fail("Raw inventory checkpoint did not publish");
}

// A memory cites the turn, so the turn's receipt identity can be denied while the Raw row stays stored.
async function cite(adapter, tx, turn) {
  const key = { scope, ...session, eventId: turn.id, payloadDigest: sha256(turn.content) };
  assert.equal((await adapter.capture.admit(tx, key, [turn])).status, "admitted");
  const claim = await adapter.capture.claim(tx, key, [turn], { leaseMs: 10_000 });
  assert.equal(claim.status, "claimed");
  await adapter.capture.beginDispatch(tx, claim.token);
  await adapter.capture.assertEligible(tx, key, [0]);
  const content = "A field note about the turn.";
  const result = await adapter.capture.finish(tx, claim.token, [{
    content, kind: "fact", confidence: 0.9, embedding: null, textHash: "sha256:" + sha256(content.toLowerCase()),
    receipts: [{ ...session, messageId: turn.id, role: turn.role, occurredAtMs: turn.occurredAtMs }],
  }]);
  assert.equal(result.memories.length, 1);
}

function denyIdentity({ adapter, port }, turn) {
  const key = receiptIdentityKey({ ...session, messageId: turn.id, role: turn.role, excerpt: archivedReceiptExcerpt(turn.content) });
  return write(adapter, tx => port(tx, scope.owner, { write: true }, db =>
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...scopeKey(scope), receiptIdentityDenial(key))));
}

const storedRows = ({ adapter, port }) => adapter.uow.run(scope.owner, { readOnly: true }, tx => port(tx, scope.owner, {}, db =>
  Number(db.prepare("SELECT COUNT(*) AS n FROM cairn_raw_messages WHERE owner_id = ?").get(scope.owner).n)));
const removeRow = ({ adapter, port }, id) => write(adapter, tx => port(tx, scope.owner, { write: true }, db =>
  db.prepare("DELETE FROM cairn_raw_messages WHERE owner_id = ? AND message_key = ?").run(scope.owner, JSON.stringify(id))));

async function search(adapter, query, options = {}) {
  observation.texts = [];
  const result = await adapter.uow.run(scope.owner, { readOnly: true }, tx =>
    adapter.contextRead.raw.search(tx, readSet, query, { limit: 24, lexicalOnly: true, ...options }));
  return { result, tokenized: observation.texts.splice(0) };
}

const rows = [
  message("marble", "archive marble marble tile slab grain"),
  message("copper", "archive copper"),
  message("gravel", "archive gravel " + "The trail curves along the lakeshore. ".repeat(12).trimEnd()),
  message("cedar", "archive cedar bench by the gate"),
];

async function seeded(t) {
  const fixture = await open(t);
  await write(fixture.adapter, tx => fixture.adapter.raw.importArchive(tx, scope, session, rows));
  await publish(fixture.adapter);
  return fixture;
}

test("a second search reuses each row's tokens and returns what a cold reader returns", async t => {
  const { adapter, path, close } = await seeded(t);
  const first = await search(adapter, "marble copper");
  assert.deepEqual(first.tokenized.sort(), rows.map(({ content }) => content).sort());
  assert.deepEqual(cachedIds(adapter), rows.map(({ id }) => id).sort());

  const again = await search(adapter, "marble copper");
  assert.deepEqual(again.tokenized, []);
  assert.deepEqual(again.result, first.result);

  // Another query on the warm reader matches a reader that has never searched this store.
  const warm = await search(adapter, "gravel lakeshore cedar");
  assert.deepEqual(warm.tokenized, []);
  await close(); // one reader per store at a time
  const { adapter: cold } = await open(t, path);
  const fresh = await search(cold, "gravel lakeshore cedar");
  assert.equal(fresh.tokenized.length, rows.length);
  assert.deepEqual(warm.result.coverage, fresh.result.coverage);
  assert.deepEqual(warm.result.turns.map(({ witness, ...turn }) => turn), fresh.result.turns.map(({ witness, ...turn }) => turn));
});

test("a forgotten Raw row leaves the token cache on the next search", async t => {
  const { adapter } = await seeded(t);
  await search(adapter, "marble copper");
  assert.ok(cachedIds(adapter).includes("gravel"));

  const writer = createMemoryService({ storage: adapter, config: {}, model: null, embedder: null,
    gate: { async assertOpen() {} }, clock: assemblyClock(), tokens: { countTokens: fixtureCount } });
  const saved = await writer.save(scope, rows[2].content, source);
  assert.equal(saved.status, "saved");
  assert.equal((await writer.forget(scope, saved.item.id, source)).status, "forgotten");
  await publish(adapter);

  const after = await search(adapter, "gravel lakeshore");
  assert.deepEqual(after.result.turns, []);
  assert.deepEqual(after.tokenized, []);
  assert.deepEqual(cachedIds(adapter), ["cedar", "copper", "marble"]);
});

test("a Raw row whose receipt is denied, still stored, leaves the token cache on the next search that matches it", async t => {
  const fixture = await seeded(t), { adapter } = fixture;
  const withheld = message("silver", "archive silver spoon");
  await write(adapter, async tx => {
    await adapter.raw.importArchive(tx, scope, session, [withheld]);
    await cite(adapter, tx, withheld);
  });
  await publish(adapter);
  const before = await search(adapter, "silver");
  assert.deepEqual(before.result.turns.map(({ messageId }) => messageId), ["silver"]);
  assert.ok(cachedIds(adapter).includes("silver"));

  // A denied receipt identity withholds the row once the query matches it (the proof step), as without the cache.
  await denyIdentity(fixture, withheld);
  await publish(adapter);
  const after = await search(adapter, "silver");
  assert.deepEqual(after.result, { turns: [], coverage: "included" });
  assert.deepEqual(after.tokenized, []);
  assert.deepEqual(cachedIds(adapter), rows.map(({ id }) => id).sort());
  assert.equal(await storedRows(fixture), rows.length + 1);
});

test("a deleted Raw row leaves the token cache on the next search", async t => {
  const fixture = await seeded(t), { adapter } = fixture;
  await search(adapter, "marble");
  await removeRow(fixture, "cedar");
  await publish(adapter);
  const after = await search(adapter, "cedar bench");
  assert.deepEqual(after.result.turns, []);
  assert.deepEqual(after.tokenized, []);
  assert.deepEqual(cachedIds(adapter), ["copper", "gravel", "marble"]);
});

test("a row deleted and written again under the same identity is tokenized again, so its old words no longer match", async t => {
  const fixture = await seeded(t), { adapter } = fixture;
  await search(adapter, "marble");
  assert.ok(cachedIds(adapter).includes("cedar"));

  // Another process may do both between two searches of this open store.
  await removeRow(fixture, "cedar");
  const replaced = message("cedar", "archive juniper hedge");
  await write(adapter, tx => adapter.raw.importArchive(tx, scope, session, [replaced]));
  await publish(adapter);
  const old = await search(adapter, "bench gate");
  assert.deepEqual(old.result.turns, []);
  assert.deepEqual(old.tokenized, [replaced.content]);
  const current = await search(adapter, "juniper");
  assert.deepEqual(current.result.turns.map(({ messageId }) => messageId), ["cedar"]);
  assert.deepEqual(current.tokenized, []);
});

test("a search stopped while it reads a batch keeps nothing, so the next search tokenizes every row", async t => {
  const { adapter } = await seeded(t);
  const controller = new AbortController();
  let seen = 0;
  observation.onText = () => { if (++seen === 2) controller.abort(); };
  try {
    const stopped = await search(adapter, "marble", { signal: controller.signal });
    assert.deepEqual(stopped.result, { turns: [], coverage: "partial" });
    assert.equal(stopped.tokenized.length, 2);
  } finally {
    observation.onText = null;
  }
  // A row is counted only after its whole batch is read and its mask checks resolve, so none was counted here.
  assert.deepEqual(cachedIds(adapter), []);
  const next = await search(adapter, "marble");
  assert.equal(next.tokenized.length, rows.length);
  assert.deepEqual(cachedIds(adapter), rows.map(({ id }) => id).sort());

  // Stopped before its first row: the warm map from the search before is not kept.
  const none = await search(adapter, "marble", { signal: AbortSignal.abort() });
  assert.deepEqual(none.result, { turns: [], coverage: "partial" });
  assert.deepEqual(cachedIds(adapter), []);
});

test("a search stopped while it counts keeps the rows it counted before the stop", async t => {
  const fixture = await seeded(t);
  // Any stored mask fact gives every row a pending check, so counting waits for each row's verdict in turn.
  await seedFact(fixture.adapter, { ...scope, actionId: "unrelated", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest("A passage that no stored turn contains.")], maskedSpans: 1 } });
  const controller = new AbortController();
  let verdicts = 0;
  maskObservation.onOutcome = () => { if (++verdicts === 2) controller.abort(); };
  let stopped;
  try {
    stopped = await search(fixture.adapter, "marble", { signal: controller.signal });
  } finally {
    maskObservation.onOutcome = null;
  }
  assert.deepEqual(stopped.result, { turns: [], coverage: "partial" });
  assert.equal(stopped.tokenized.length, rows.length);
  // The row whose verdict was pending when the stop came is still counted, as without the cache; the next two are not.
  const kept = cachedIds(fixture.adapter);
  assert.equal(kept.length, 2);
  const idOf = text => rows.find(row => row.content === text).id;
  const next = await search(fixture.adapter, "marble");
  assert.deepEqual(next.tokenized.map(idOf).sort(), rows.map(({ id }) => id).filter(id => !kept.includes(id)).sort());
  assert.deepEqual(cachedIds(fixture.adapter), rows.map(({ id }) => id).sort());
});

test("a search that stops at the text cap keeps the rows it counted, not the row it read past the cap", async t => {
  const fixture = await open(t);
  // Five rows of about 0.9 M text units: the batch reads all five (4.5 M >= the 4 Mi cap), then counts four.
  const big = ["slate", "basalt", "shale", "quartz", "flint"].map(word =>
    message(word, `archive ${word} ` + "pebble ".repeat(128 * 1024)));
  await write(fixture.adapter, tx => fixture.adapter.raw.importArchive(tx, scope, session, big));
  await publish(fixture.adapter);
  const idOf = text => big.find(row => row.content === text).id;
  const first = await search(fixture.adapter, "archive");
  assert.equal(first.result.coverage, "partial");
  assert.equal(first.tokenized.length, 5);
  const counted = first.tokenized.slice(0, 4).map(idOf).sort(), past = idOf(first.tokenized[4]);
  assert.deepEqual(cachedIds(fixture.adapter), counted);
  // The next search reuses the four, reads the fifth again, and again does not keep it.
  const next = await search(fixture.adapter, "archive");
  assert.deepEqual(next.tokenized.map(idOf), [past]);
  assert.deepEqual(cachedIds(fixture.adapter), counted);
  assert.deepEqual(next.result, first.result);
});

test("closing the store drops the token cache", async t => {
  const { adapter, close } = await seeded(t);
  await search(adapter, "marble");
  assert.equal(cachedIds(adapter).length, rows.length);
  await close();
  assert.deepEqual(cachedIds(adapter), []);
});

test("a read that the close is still waiting for keeps nothing", async t => {
  const { adapter, close } = await seeded(t);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const inside = new Promise(resolve => { entered = resolve; });
  let keptDuringClose;
  const pending = adapter.uow.run(scope.owner, { readOnly: true }, async tx => {
    entered();
    await gate;
    const result = await adapter.contextRead.raw.search(tx, readSet, "marble", { limit: 24, lexicalOnly: true });
    keptDuringClose = cachedIds(adapter); // the close cannot finish while this read is open
    return result;
  });
  await inside;
  const closing = close();
  release();
  const [result] = await Promise.all([pending, closing]);
  assert.deepEqual(result.turns.map(({ messageId }) => messageId), ["marble"]);
  assert.deepEqual(keptDuringClose, []);
  assert.deepEqual(cachedIds(adapter), []);
});

test("owners whose keys differ only after a NUL never share a cached entry", async t => {
  const { adapter } = await open(t);
  const owners = [String.fromCharCode(97, 0, 98), String.fromCharCode(97, 0, 99)];
  for (const owner of owners) {
    const written = await adapter.uow.run(owner, { pauseLock: true }, tx =>
      adapter.raw.importArchive(tx, { ...scope, owner }, session, [rows[0]]));
    assert.equal(written.archived, 1);
  }
  for (const owner of owners) {
    const ownSet = { ...readSet, owner };
    assert.equal(await adapter.maintainContextRaw(ownSet), true);
    observation.texts = [];
    const result = await adapter.uow.run(owner, { readOnly: true }, tx =>
      adapter.contextRead.raw.search(tx, ownSet, "marble", { limit: 24, lexicalOnly: true }));
    assert.deepEqual(result.turns.map(turn => turn.scope.owner), [owner]);
    // The second owner's row is tokenized again even though its text matches the first owner's cached row.
    assert.deepEqual(observation.texts.splice(0), [rows[0].content]);
  }
});
