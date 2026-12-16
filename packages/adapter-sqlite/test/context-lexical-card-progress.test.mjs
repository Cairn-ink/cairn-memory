import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const mixed = { query: "petrel", types: ["memory", "card"], intent: "current" };
const ids = Array.from({ length: 8 }, (_, i) => `card-${i}`);

async function fixture(t, cost, { long = false, excluded = false, cards = ids } = {}) {
  const file = scratch();
  t.after(file.remove);
  let time = 0;
  const clock = {};
  const monotonicMs = () => time;
  function traceCandidates(db) {
    return { prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("SELECT id, revision, title, body FROM cairn_document_cards")) return statement;
      return { *iterate(...args) {
        for (const row of statement.iterate(...args)) {
          clock.reads.push([row.id, time]);
          time += clock.rowCost;
          yield row;
        }
        time += clock.endCost;
      } };
    } };
  }
  async function open(path) {
    const backend = await openStorage(path);
    const storage = createSqliteAdapter({ ...backend, async port(tx, owner, options, work) {
      const result = await backend.port(tx, owner, options, clock.reads ? db => work(traceCandidates(db)) : work);
      // Charge each visibility input before the loader checks for cancellation again.
      if (!tx.readOnly && Array.isArray(result)) {
        for (const row of result) {
          if (!row?.input?.card) continue;
          time += cost;
          clock.abort?.abort();
        }
      }
      return result;
    } }, { monotonicMs, now: () => 1, capabilities: { contextRead: true, documentCards: true } });
    const snapshot = () => storage.uow.run(scope.owner, { readOnly: true }, tx =>
      backend.port(tx, scope.owner, {}, db => ({
        documents: db.prepare("SELECT id, revision, token_length FROM cairn_context_documents ORDER BY id").all(),
        terms: db.prepare("SELECT id, term, frequency FROM cairn_context_terms ORDER BY id, term").all(),
        cursors: db.prepare("SELECT phase, last_id, checkpoint, published FROM cairn_context_publications ORDER BY projection").all(),
      })));
    return { storage, snapshot };
  }
  const seed = await open(file.path);
  try {
    const { storage } = seed;
    const linked = await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
      const put = (id, body, sourceMemories = [], target = scope) => storage.documentCards.put(tx, target, {
        id, scope: target, origin: "manual", title: "Bird notes", body, contentHash: sha256(body),
        date: null, sourceMessage: null, sourceMemories, sentences: [], stale: [],
      });
      for (const id of cards) await put(id, id + " petrel".repeat(long ? 2800 : 2));
      if (!excluded) return;
      const memory = await storage.memories.insert(tx, scope, {
        text: "Wind", textHash: "sha256:" + sha256("wind"), kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "import", client: null, sessionId: null }, embedding: null,
      }, [], 1);
      await put("hidden", "A hidden nest", [memory]);
      await storage.documentCards.hideWhere(tx, scope, { sourceMemoryId: memory.id }, "forget", { retainText: true });
      await put("card-3-forgotten", "A forgotten nest", [memory]);
      await put("outside", "Another nest", [], { ...scope, namespace: "other" });
      return memory;
    });
    if (linked) await seedFact(storage, { ...scope, kind: "identity", origin: "forget", actionId: "forget", memoryId: linked.id });
  } finally { await seed.storage.close(); }

  if (excluded) {
    const copy = scratch();
    t.after(copy.remove);
    copyFileSync(file.path, copy.path);
    const reference = await open(copy.path);
    try {
      await reference.storage.contextRead.prepareLexical(readSet, mixed, {});
      clock.reference = await reference.snapshot();
    } finally { await reference.storage.close(); }
  }
  const { storage, snapshot } = await open(file.path);
  t.after(() => storage.close());
  const api = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(monotonicMs),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const prepare = signal => storage.contextRead.prepareLexical(readSet, mixed,
    { background: true, deadlineAtMs: time + 75, signal });
  function timedPrepare(background, set = readSet) {
    return storage.contextRead.prepareLexical(set, background ? mixed : { ...mixed, types: ["card"] },
      { background, deadlineAtMs: time + (background ? 75 : 150) });
  }
  return { cards, clock, snapshot, prepare, timedPrepare, find: (selection = mixed) => api.findCandidates(readSet, selection) };
}

async function publish(f, selection = mixed, perRead) {
  let checkpoint = 0;
  for (let read = 1; read <= f.cards.length + 2; read++) {
    const { coverage } = await f.find(selection);
    const next = coverage.maintenance.progress?.checkpoint ?? 0;
    assert.ok(next > checkpoint, `checkpoint stalled on read ${read}`);
    checkpoint = next;
    if (perRead) assert.equal((await f.snapshot()).documents.length, Math.min(read * perRead, f.cards.length));
    if (coverage.status === "complete") {
      assert.equal(coverage.byType.card.indexed, f.cards.length);
      return;
    }
  }
  assert.fail("card index did not publish");
}

test("mixed reads checkpoint cards when a page exceeds the slice", async t => {
  await publish(await fixture(t, 80), mixed, 2);
});

test("mixed reads finish one card even when its check exceeds the slice", async t => {
  await publish(await fixture(t, 300, { cards: ids.slice(0, 3) }), mixed, 1);
});

test("background slices shorter than one visibility check progress until publication", async t => {
  const f = await fixture(t, 100);
  for (let read = 1; read <= f.cards.length + 2; read++) {
    assert.equal((await f.prepare()).progressed, 1);
    const { documents, cursors } = await f.snapshot();
    assert.equal(documents.length, Math.min(read, ids.length));
    if (cursors.length === 2 && cursors.every(row => row.published)) {
      assert.deepEqual(documents.map(row => row.id), ids);
      return;
    }
  }
  assert.fail("background did not publish");
});

test("abort before entry or during the first visibility check leaves cards untouched", async t => {
  const f = await fixture(t, 10);
  const before = await f.snapshot();
  assert.deepEqual(await f.prepare(AbortSignal.abort()), { progressed: 0 });
  assert.deepEqual(await f.snapshot(), before);
  f.clock.abort = new AbortController();
  const result = await f.prepare(f.clock.abort.signal);
  assert.ok(f.clock.abort.signal.aborted);
  assert.equal(result.transformed, 0);
  assert.equal(result.progressed, 1); // Only the memory projection published.
  const after = await f.snapshot();
  assert.deepEqual(after.documents, []);
  assert.deepEqual(after.terms, []);
  assert.equal(after.cursors.length, 1);
  assert.equal(after.cursors[0].published, 1);
});

test("deadline checkpoints preserve the unlimited visible projection", async t => {
  const f = await fixture(t, 80, { excluded: true });
  await publish(f);
  const { documents, terms } = await f.snapshot();
  assert.deepEqual(documents.map(row => row.id), ids);
  assert.deepEqual(documents, f.clock.reference.documents);
  assert.deepEqual(terms, f.clock.reference.terms);
});

test("finite card-only reads publish long cards across interrupted chunks", async t => {
  await publish(await fixture(t, 110, { long: true }), { ...mixed, types: ["card"] });
});

for (const background of [true, false]) {
  const mode = background ? "background" : "card-only foreground";

  for (const namespaces of [[null], [null, "other"]]) {
    test(`${mode} checkpoints one expired empty page per call across ${namespaces.length} namespaces`, async t => {
      const f = await fixture(t, 0, { cards: [] });
      Object.assign(f.clock, { reads: [], rowCost: 0, endCost: 80 });
      const set = { ...readSet, namespaces, accessGenerations: namespaces.map(() => 1) };
      let before = (await f.snapshot()).cursors;
      for (let phase = 1; phase <= namespaces.length + 1; phase++) {
        const result = await f.timedPrepare(background, set);
        const { cursors } = await f.snapshot();
        if (background) assert.equal(result.progressed, 1);
        assert.notDeepEqual(cursors, before);
        assert.equal(cursors.length, 2);
        if (phase <= namespaces.length) {
          const card = cursors.find(row => !row.published);
          assert.equal(card?.phase, phase);
          assert.equal(card.checkpoint, phase);
        } else assert.ok(cursors.every(row => row.published));
        before = cursors;
      }
      const idle = await f.timedPrepare(background, set);
      if (background) assert.equal(idle.progressed, 0);
      assert.deepEqual((await f.snapshot()).cursors, before);
    });
  }

  test(`${mode} stops before reading a second row after expiry`, async t => {
    const f = await fixture(t, 0, { cards: ["a", "b"] });
    Object.assign(f.clock, { reads: [], rowCost: 80, endCost: 0 });
    await f.timedPrepare(background);
    assert.deepEqual(f.clock.reads, [["a", 0]]);
    assert.deepEqual((await f.snapshot()).documents.map(row => row.id), ["a"]);
    await f.timedPrepare(background);
    assert.deepEqual(f.clock.reads, [["a", 0], ["b", 80]]);
    assert.deepEqual((await f.snapshot()).documents.map(row => row.id), ["a", "b"]);
  });
}
