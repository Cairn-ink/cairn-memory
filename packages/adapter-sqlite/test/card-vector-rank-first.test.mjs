import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { coreDigest, factIncarnationBody } from "@cairn-ink/core";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createContextCardVector } from "../src/context-read.mjs";
import { encodeCardVector, putCardVector } from "../src/document-card-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const model = "fixture";
const options = { now: () => 1, capabilities: { documentCards: true, contextRead: true } };

async function fixture(t, create = createContextCardVector) {
  const file = scratch();
  const backend = await openStorage(file.path);
  const store = createSqliteAdapter(backend, options);
  t.after(async () => {
    await store.close();
    file.remove();
  });
  const write = work => store.uow.run(scope.owner, {}, work);
  const source = await write(tx => store.memories.insert(tx, scope, {
    text: "Wind", textHash: "sha256:" + sha256("wind"), kind: "fact", origin: "explicit", confidence: 1,
    source: { kind: "import", client: null, sessionId: null }, embedding: null,
  }, [], 1));
  const leaders = [];
  function forget(fact = { ...scope, kind: "identity", origin: "forget", actionId: "forget", memoryId: source.id }) {
    return write(async tx => {
      await store.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
      // Forget may erase source vectors. Leave a stale nearest neighbour for the proof to reject.
      await backend.port(tx, scope.owner, { write: true }, db => {
        for (const { id, hash, vector } of leaders) putCardVector(db, scope, id, hash, vector);
      });
    });
  }
  const edit = work => write(tx => backend.port(tx, scope.owner, { write: true }, work));
  async function put(id, y, { target = scope, linked = false, body = "Petrel " + id } = {}) {
    if (linked && y !== null) leaders.push({ id, hash: sha256(body), vector: encodeCardVector({ model, vector: [1, y] }) });
    await store.uow.run(target.owner, {}, tx => store.documentCards.put(tx, target, {
      id, scope: target, origin: "manual", title: "Bird", body, contentHash: sha256(body), date: null,
      sourceMessage: null, sourceMemories: linked ? [source] : [], sentences: [], stale: [],
    }, y === null ? undefined : { model, vector: Float32Array.of(1, y) }));
  }
  let time = 0, tick = 0, step = 0;
  const visits = [];
  let during;
  const api = create(backend.port, async (tx, target, refs, call) => {
    visits.push(refs.map(ref => ref.id));
    time += refs.length;
    if (during) {
      const commit = during;
      during = undefined;
      await commit();
    }
    const inputs = await store.documentCards.visibilityInputs(tx, target, refs, call);
    tick = step;
    return inputs;
  }, () => time += tick);
  function search({ depth = 1, rankFirst = true, readSet = set, query = [1, 0], budget, tickAfterLoad = 0 } = {}) {
    tick = 0;
    step = tickAfterLoad;
    return store.uow.run(scope.owner, { readOnly: true }, tx =>
      api.cardVector(tx, readSet, query, model, depth, { rankFirst, ...(budget && { deadlineAtMs: time + budget }) }));
  }
  await put("next", 1);
  await put("last", 2);
  return { put, search, forget, edit, visits, interrupt() {
    // Register outside the reader context to commit on the separate WAL writer connection.
    const trigger = Promise.withResolvers();
    const commit = trigger.promise.then(forget);
    during = () => { trigger.resolve(); return commit; };
  } };
}

function only(result, ...ids) {
  assert.deepEqual(result.rows.map(row => row.ref.id), ids);
  assert.deepEqual(result.coverage, { eligible: ids.length, embedded: ids.length, complete: true });
  assert.doesNotMatch(JSON.stringify(result), /secret/);
}

for (const reason of ["forgotten source", "masked forget", "withheld payload", "superseded source",
  "other namespace", "other owner", "hidden gap", "tie", "hidden batch"]) {
  test("ranked privacy: " + reason, async t => {
    const f = await fixture(t);
    const depth = reason === "hidden batch" ? 2 : 1;
    const control = await f.search({ depth });
    f.visits.length = 0;
    const target = reason === "other namespace" ? { ...scope, namespace: "other" }
      : reason === "other owner" ? { ...scope, owner: "other" } : scope;
    await f.put("secret", reason === "hidden gap" ? null : reason === "tie" ? 1 : 0,
      { target, linked: target === scope, ...(reason === "masked forget" && { body: "Petrel fixture@example.net." }) });
    if (reason === "hidden batch") await f.put("secret2", 0, { linked: true });
    if (reason === "superseded source") {
      await f.edit(db => db.exec("UPDATE cairn_memories SET historical = 1"));
    } else if (reason === "withheld payload" || reason === "masked forget") {
      const masked = reason === "masked forget";
      await f.forget({ ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "hide",
        text: { digests: [await coreDigest(masked ? "Petrel [REDACTED]." : "Bird\n\nPetrel secret")],
          ...(masked && { maskedSpans: 1 }) } });
    } else if (target === scope) await f.forget();
    const result = await f.search({ depth });
    assert.deepEqual(result, control);
    if (reason === "hidden batch") {
      only(result, "next", "last");
      assert.deepEqual(f.visits[0].sort(), ["secret", "secret2"]);
    } else only(result, "next");
    if (target !== scope) assert.deepEqual(f.visits, [["next"]]);
    else assert.ok(f.visits.flat().includes("secret"));
  });
}

for (const during of [false, true]) {
  test("second connection forget " + (during ? "during proof" : "between reads"), async t => {
    const f = await fixture(t);
    await f.put("secret", 0, { linked: true });
    if (during) f.interrupt();
    assert.equal((await f.search()).rows[0].ref.id, "secret");
    if (!during) await f.forget();
    only(await f.search(), "next");
    only(await f.search(), "next");
    assert.equal(f.visits.flat().filter(id => id === "next").length, 2);
  });
}

test("interrupted proof discards the entire batch", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.search({ depth: 2, budget: 2 }),
    { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
  assert.deepEqual(f.visits, [["next", "last"]]);
  // Stop at every later clock reading, including the one between the two verdicts.
  const complete = new Set();
  for (let budget = 3; budget < 12; budget++) {
    const result = await f.search({ depth: 2, budget, tickAfterLoad: 1 });
    complete.add(result.coverage.complete);
    if (result.coverage.complete) only(result, "next", "last");
    else assert.deepEqual(result, { rows: [], coverage: { eligible: 0, embedded: 0, complete: false } });
  }
  assert.deepEqual(complete, new Set([false, true]));
});

test("full and ranked agree across namespaces, ties, inactive rows and gaps", async t => {
  const f = await fixture(t);
  const target = { ...scope, namespace: "other" };
  await f.put("next", 1, { target });
  await f.put("first", 0, { target });
  await f.put("inactive", null);
  await f.edit(db => db.exec("UPDATE cairn_document_cards SET state='hidden', hidden_reason='hidden' WHERE id='inactive'"));
  const args = { depth: 4, readSet: { ...set, namespaces: [null, "other"], accessGenerations: [1, 1] } };
  const ranked = await f.search(args);
  only(ranked, "first", "next", "next", "last");
  assert.deepEqual(ranked, await f.search({ ...args, rankFirst: false }));
  f.visits.length = 0;
  assert.deepEqual(await f.search(args), ranked);
  assert.deepEqual(f.visits, []);
  await f.put("gap", null);
  const incomplete = await f.search(args);
  assert.deepEqual(incomplete, { rows: [], coverage: { eligible: 1, embedded: 0, complete: false } });
  assert.equal((await f.search({ ...args, rankFirst: false })).coverage.complete, false);
});

test("finished walk above cache cap ranks again without proving the tail", async t => {
  const url = new URL("../src/context-read.mjs?tiny", import.meta.url).href;
  const hook = registerHooks({ load(specifier, context, next) {
    const result = next(specifier, context);
    return specifier !== url ? result : { ...result, source: String(result.source).replace("64 * 1024 * 1024", "1") };
  } });
  const reader = await import(url).finally(() => hook.deregister());
  const f = await fixture(t, reader.createContextCardVector);
  const walk = await f.search({ rankFirst: false });
  f.visits.length = 0;
  assert.deepEqual((await f.search()).rows, walk.rows);
  assert.deepEqual(f.visits, [["next"]]);
});

test("hidden gaps do not change the count of a visible gap", async t => {
  const results = [];
  for (const hidden of [0, 31]) {
    const f = await fixture(t);
    for (let i = 0; i < hidden; i++) await f.put("a" + String(i).padStart(2, "0"), null, { linked: true });
    await f.forget();
    for (const id of ["b1", "b2"]) await f.put(id, null);
    results.push(await f.search());
  }
  assert.deepEqual(results[0], { rows: [], coverage: { eligible: 1, embedded: 0, complete: false } });
  assert.deepEqual(results[1], results[0]);
});

test("a ranked read in another snapshot drops the kept walk", async t => {
  const f = await fixture(t);
  await f.search({ rankFirst: false });
  f.visits.length = 0;
  await f.search();
  assert.deepEqual(f.visits, []);
  await f.search({ readSet: { ...set, accessGenerations: [2] } });
  f.visits.length = 0;
  await f.search();
  assert.deepEqual(f.visits, [["next"]]);
});

test("unusable query still checks gaps", async t => {
  const f = await fixture(t);
  for (const query of [[0, 0], [Infinity, 0]]) only(await f.search({ query }));
  await f.put("gap", null);
  assert.equal((await f.search({ query: [0, 0] })).coverage.complete, false);
});
