import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "../../core/src/routing/card.mjs";
import { fetchForAssembly } from "../../core/src/service/context-read-assembly-evidence.mjs";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { readContextMethod } from "../../core/src/service/context-read.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createContextCardVector } from "../src/context-read.mjs";
import { encodeCardVector, putCardVector } from "../src/document-card-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "reader", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const query = { query: "petrel", types: ["memory", "card"], intent: "current", semantic: true };
const compact = { ...query, representation: "context-compact-v2", raw: false, includeCardFetchRefs: true };
const target = { model: "fixture", dimensions: 2 };
const embedding = { model: target.model, vector: Float32Array.of(1, 0) };
const embedQuery = { async embedQuery() { return embedding; } };
const session = { client: "fixture", sessionId: "observations" };
const cards = result => result.diagnostics.items.filter(item => item.ref.type === "card").map(item => item.ref.id);

async function fixture(t, size = 1, copy) {
  let time = 0;
  const clock = { ...assemblyClock(() => time), nowMs: () => 1000, monotonicMs: () => time };
  const options = { now: clock.nowMs, monotonicMs: clock.monotonicMs,
    capabilities: { contextRead: true, documentCards: true, semanticRetrieval: true, rawArchive: true } };
  const file = scratch();
  if (copy) {
    // Preserve ids, session hashes and fences in the control that never had the hidden card.
    const original = new DatabaseSync(copy);
    try { original.prepare("VACUUM INTO ?").run(file.path); }
    finally { original.close(); }
  }
  const backend = await openStorage(file.path);
  const db = createSqliteAdapter(backend, options);
  t.after(async () => {
    await db.close();
    file.remove();
  });
  const ids = [];
  const write = work => db.uow.run(scope.owner, { pauseLock: true }, work);
  async function archive(tx, id, content) {
    const message = { id, content, role: "user", occurredAtMs: 1000 };
    const key = { ...session, scope, eventId: id, payloadDigest: sha256(content) };
    assert.equal((await db.raw.archive(tx, key, [message])).archived, 1);
    return message;
  }
  async function add(tx, i) {
    const body = "Petrel observation " + i + " near the lighthouse.";
    const message = await archive(tx, "turn-" + i, body);
    const canonicalSessionKey = db.hashSessionKey(scope, session.client, session.sessionId);
    const { card: { id } } = await buildDocumentCard(message, { scope, client: session.client, canonicalSessionKey });
    const card = { id, scope, title: "Petrel", body, date: 1000, contentHash: sha256(body), origin: "router",
      sourceMessage: { ...session, messageId: message.id }, sentences: [], stale: [], sourceMemories: [] };
    const vector = Float32Array.of(1, i + 1);
    assert.equal((await db.documentCards.put(tx, scope, card, { model: target.model, vector })).status, "inserted");
    return id;
  }
  if (!copy) await write(async tx => {
    const text = "Petrel sightings near the lighthouse.";
    const anchor = await archive(tx, "anchor", text);
    await db.memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text), embedding, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null } },
    [{ ...session, messageId: anchor.id, role: anchor.role, excerpt: text, occurredAtMs: 1000 }], 1000);
    for (let i = 0; i < size; i++) ids.push(await add(tx, i));
  });

  const calls = [];
  let stop, proofs, mixed, hidden;
  const vectors = createContextCardVector(backend.port, async (tx, scope, refs, options) => {
    proofs += refs.length;
    if (size > 1) time += refs.length * 5;
    return db.documentCards.visibilityInputs(tx, scope, refs, options);
  }, clock.monotonicMs);
  const ports = { ...db.contextRead, ...vectors };
  const contextRead = Object.fromEntries(Object.entries(ports).map(([name, fn]) =>
    [name, typeof fn !== "function" ? fn : async (...args) => {
      calls.push([name, ...args]);
      const result = await fn(...args);
      if (name === "cardVector" && stop === "vector") time = args.at(-1).deadlineAtMs;
      if (name === "lexical" && args[2].types.includes("card")) {
        // Replay a stale word hit so core must check it even if SQLite already filtered it.
        if (hidden && !result.rows.some(row => row.ref.id === hidden.ref.id)) result.rows.unshift(hidden);
        if (stop === "word") return { ...result, cardTimedOut: true };
      }
      return result;
    }]));
  const storage = { ...db, contextRead };
  const methods = findCandidatesMethod({ storage, clock, embedQuery, memoryQueryTarget: target, cardQueryTarget: target });
  async function read(flag = {}, timeout) {
    calls.length = 0;
    proofs = 0;
    stop = timeout;
    const reader = readContextMethod({ storage, clock, sessionLinkedCards: true, ...flag,
      startEmbedding: methods.startAssemblyEmbedding, counter: { count: fixtureCount }, format: formatAssembly,
      fetch: fetchForAssembly(storage), async find(...args) {
        const found = await methods.findForAssembly(...args);
        if (args[1].types.includes("card")) mixed = found.result;
        return found;
      } });
    const result = await reader(set, compact);
    return { result, mixed, proofs };
  }
  async function hide(include) {
    const id = include && await write(tx => add(tx, -1));
    if (id) hidden = { ref: { type: "card", scope, id, revision: 1, bodyRevision: 1 }, score: 100 };
    await seedFact(db, { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget",
      text: { digests: [await coreDigest("Petrel observation -1 near the lighthouse.")] } });
    // Restore the erased vector so the hidden word hit also ranks first by distance.
    if (id) await write(tx => backend.port(tx, scope.owner, { write: true }, connection =>
      putCardVector(connection, scope, id, sha256("Petrel observation -1 near the lighthouse."), encodeCardVector(embedding))));
    return id;
  }
  return { read, calls, ids, writer: db, path: file.path, hide, clock, methods, storage };
}

const on = { rankCardsFirst: true };
test("large store fits only ranked proofs after external commits and a masked forget", async t => {
  const f = await fixture(t, 100);
  const baseline = await f.read();
  assert.deepEqual(cards(baseline.result), []);
  assert.deepEqual(baseline.mixed.channels.semantic.causes, ["timeout"]);
  for (const step of ["initial", "external", "masked", "repeat"]) {
    if (step === "external" || step === "masked") await seedFact(f.writer, { ...scope, kind: "text", mode: "exact",
      origin: "forget", actionId: step, text: { digests: [await coreDigest(step)], ...(step === "masked" && { maskedSpans: 1 }) } });
    const { result, mixed, proofs } = await f.read(on);
    assert.ok(cards(result).length > 0, step);
    assert.equal(proofs, 24);
    assert.deepEqual(mixed.channels.semantic.causes, []);
    const { embedded, scanned, scannedFraction } = mixed.coverage.byType.card;
    assert.deepEqual([mixed.coverage.omitted.semantic, embedded, scanned, scannedFraction], [null, null, null, null]);
    assert.ok(f.calls.some(([name, ...args]) => name === "cardVector" && args.at(-1).rankFirst));
    assert.ok(!f.calls.some(([name]) => name === "cardVectorsStoredForTarget"));
  }
});

test("a turn saved between two reads does not cost the second its cards", async t => {
  const f = await fixture(t, 100);
  const other = new DatabaseSync(f.path);
  let turns = 0;
  const saves = [
    // The hook saves every turn, and this reader sees the commit of another connection.
    () => f.writer.uow.run(scope.owner, { pauseLock: true }, async tx => {
      const message = { id: "later-" + ++turns, content: "An unrelated question.", role: "user", occurredAtMs: 1000 };
      const key = { client: "fixture", sessionId: "later", scope, eventId: message.id, payloadDigest: sha256(message.id) };
      assert.equal((await f.writer.raw.archive(tx, key, [message])).archived, 1);
    }),
    // Any commit does the same, also one that changes nothing.
    () => other.exec("UPDATE cairn_store SET rowid = rowid"),
  ];
  try {
    for (const save of saves) {
      // Without the option a few reads finish the walk over all cards. The save starts it again.
      for (let reads = 1; !cards((await f.read()).result).length; reads++) assert.ok(reads < 5);
      await save();
      assert.deepEqual(cards((await f.read()).result), []);
      let expected;
      for (let i = 0; i < 3; i++) {
        const { result, mixed, proofs } = await f.read(on);
        assert.ok(cards(result).length > 0);
        assert.deepEqual(cards(result), expected ??= cards(result));
        // The ranking itself finished. Keyword search alone also finds these cards.
        assert.equal(proofs, 24);
        assert.deepEqual(mixed.channels.semantic.causes, []);
        await save();
      }
    }
  } finally {
    other.close();
  }
});

test("vector timeout keeps proven cards, word timeout drops them", async t => {
  const f = await fixture(t);
  const vector = await f.read(on, "vector");
  assert.deepEqual(cards(vector.result), f.ids);
  assert.equal(vector.mixed.coverage.status, "partial");
  assert.deepEqual(vector.result.diagnostics.candidates.channels.semantic.causes, ["timeout"]);
  const word = await f.read(on, "word");
  assert.deepEqual(cards(word.result), []);
  assert.deepEqual(word.mixed.channels.lexical.causes, ["timeout"]);
});

test("hidden word hit leaves no diagnostics after vector timeout", async t => {
  const f = await fixture(t);
  const control = await fixture(t, 1, f.path);
  await control.hide(false);
  const secret = await f.hide(true);
  const before = await control.read(on, "vector");
  const after = await f.read(on, "vector");
  assert.deepEqual(cards(after.result), f.ids);
  assert.ok(!JSON.stringify(after).includes(secret));
  assert.deepEqual(after.result.assembly.items, before.result.assembly.items);
  assert.deepEqual(after.result.diagnostics, before.result.diagnostics);
  assert.deepEqual(after.mixed.channels, before.mixed.channels);
  assert.deepEqual(after.mixed.coverage.byType.card, before.mixed.coverage.byType.card);
  assert.deepEqual(after.mixed.coverage.omitted, before.mixed.coverage.omitted);
});

test("off preserves all context port calls and output, findCandidates never opts in", async t => {
  const f = await fixture(t);
  await f.read();
  const record = async flag => JSON.stringify([await f.read(flag), f.calls], (_, value) =>
    typeof value === "bigint" ? String(value) : value);
  assert.equal(await record(), await record({ rankCardsFirst: false }));
  assert.ok(f.calls.some(([name]) => name === "cardVector"));
  assert.ok(!JSON.stringify(f.calls).includes("rankFirst"));
  f.calls.length = 0;
  await f.methods.findCandidates(set, query);
  assert.ok(f.calls.some(([name]) => name === "cardVector"));
  assert.ok(!JSON.stringify(f.calls).includes("rankFirst"));
});

for (const hosted of [true, false]) {
  test((hosted ? "hosted" : "library") + " service never passes rankFirst", async t => {
    const f = await fixture(t);
    const { storage, clock } = f;
    if (hosted) storage.uow = { ...storage.uow, runContextRead: (owner, signal, work) => storage.uow.run(owner, { readOnly: true }, work) };
    const unused = () => assert.fail("unexpected model call");
    const service = createMemoryService({ storage, clock, config: {}, embedQuery, contextReadLinkedCards: "session",
      model: { model: "fixture", contextWindow: 2048, call: unused, countTokens: unused },
      embedder: { ...target, embed: unused }, gate: { async assertOpen() {} },
      tokens: { countTokens: text => text.length }, contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    for (const request of [{ ...query, raw: false }, compact]) {
      f.calls.length = 0;
      await service.readContext(set, request);
      // Only the library runs the session card pick for a compact read.
      assert.equal(f.calls.some(([name]) => name === "cardVector"), request !== compact || !hosted);
      assert.ok(!JSON.stringify(f.calls).includes("rankFirst"));
    }
  });
}
