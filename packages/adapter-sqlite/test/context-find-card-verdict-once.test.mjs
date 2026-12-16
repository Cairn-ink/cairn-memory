import { DatabaseSync } from "node:sqlite";
import { queryObjects } from "node:v8";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { coreDigest, coreFingerprintLabels, factIncarnationBody, legacyExactMac, userFingerprintKey } from "../../core/src/index.mjs";
import { buildDocumentCard } from "../../core/src/routing/card.mjs";
import { fetchForAssembly } from "../../core/src/service/context-read-assembly-evidence.mjs";
import { contextCardVerdict } from "../../core/src/service/context-read-evidence.mjs";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { readContextMethod } from "../../core/src/service/context-read.mjs";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "reader", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const query = { query: "petrel", types: ["memory", "card"], intent: "current", semantic: true, deadlineMs: 5000 };
const compact = { ...query, representation: "context-compact-v2", raw: false, includeCardFetchRefs: true };
const embedding = { model: "fixture", vector: Float32Array.of(1, 0) };
const session = { client: "fixture", sessionId: "observations" };
const now = () => 1000;
const clock = { ...assemblyClock(() => 0), nowMs: now };
const options = { now, monotonicMs: clock.monotonicMs,
  capabilities: { contextRead: true, documentCards: true, semanticRetrieval: true, rawArchive: true } };
const content = text => ({ text, textHash: "sha256:" + sha256(text), embedding, kind: "fact", origin: "explicit",
  confidence: 1, source: { kind: "mcp", client: null, sessionId: null } });
const write = (store, fn) => store.uow.run(scope.owner, { pauseLock: true }, fn);

async function variant(name, rewrite) {
  const url = new URL("../../core/src/service/context-read-find.mjs?" + name, import.meta.url);
  const hooks = registerHooks({ load(id, context, next) {
    const result = next(id, context);
    return id === url.href ? { ...result, source: rewrite(Buffer.from(result.source).toString()) } : result;
  } });
  try { return (await import(url.href)).findCandidatesMethod; }
  finally { hooks.deregister(); }
}

async function fixture(t, memory = false, count = 2) {
  const file = memory ? null : scratch();
  const db = memory ? createMemoryAdapter({ ...options, documentCardSearch: true, capabilities: { ...options.capabilities, fingerprintKey: true } })
    : await openSqliteAdapter(file.path, options);
  t.after(async () => {
    await db.close?.();
    file?.remove();
  });
  const ids = [];
  const linked = await write(db, async tx => {
    async function archive(id, content) {
      const message = { id, content, role: "user", occurredAtMs: now() };
      const key = { ...session, scope, eventId: id, payloadDigest: sha256(content) };
      assert.equal((await db.raw.archive(tx, key, [message])).archived, 1);
      return message;
    }
    const anchor = await archive("anchor", "Petrel sightings near the lighthouse.");
    await db.memories.insert(tx, scope, content(anchor.content), [{ ...session, messageId: anchor.id,
      role: anchor.role, excerpt: anchor.content, occurredAtMs: now() }], now());
    const source = await db.memories.insert(tx, scope, content("The colony lives on the island."), [], now());
    for (let i = 0; i < count; ++i) {
      const body = "Petrel observation " + i + " near the lighthouse.";
      const message = await archive("turn-" + i, body);
      const canonicalSessionKey = memory ? session.sessionId : db.hashSessionKey(scope, session.client, session.sessionId);
      const { card: { id } } = await buildDocumentCard(message, { scope, client: session.client, canonicalSessionKey });
      ids.push(id);
      const card = { id, scope, title: "Petrel", body, date: now(), contentHash: sha256(body), origin: "router",
        sourceMessage: { ...session, messageId: message.id }, sentences: [], stale: [],
        sourceMemories: [{ id: source.id, revision: source.revision }] };
      assert.equal((await db.documentCards.put(tx, scope, card, embedding)).status, "inserted");
    }
    return source;
  });
  async function change(kind, writer = db) {
    if (kind === "forget") return seedFact(writer, { ...scope, kind: "identity", origin: "forget",
      actionId: "forget", memoryId: linked.id });
    if (kind === "fence") return write(writer, tx => writer.raw.fenceSession(tx, scope, session));
    const fact = { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "edit",
      sourceMemory: { id: linked.id, createdAtMs: now() },
      text: { digests: [await coreDigest("The colony lives on the island.")] } };
    return write(writer, async tx => {
      await writer.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
      await writer.memories.replaceContent(tx, scope, linked.id, linked.revision, content("The colony moved inland."), null, 2000);
    });
  }
  return { db, ids, change, file };
}

function reader({ db }, factory = findCandidatesMethod, hooks = {}) {
  const ranks = [], proofs = [], hydrated = [], attempts = new Map();
  const storage = { ...db, contextRead: { ...db.contextRead,
    async evidence(tx, set, refs, ...rest) {
      hydrated.push(...refs.filter(ref => ref.type === "card").map(ref => ref.id));
      return db.contextRead.evidence(tx, set, refs, ...rest);
    },
    async observeIndex(tx, set, selection, ...rest) {
      const rank = { types: selection.types, checks: [], vectors: [] };
      ranks.push(rank);
      attempts.set(tx, rank);
      return db.contextRead.observeIndex(tx, set, selection, ...rest);
    },
    async cardVector(tx, ...args) {
      const rank = attempts.get(tx);
      await hooks.between?.(rank);
      const result = await db.contextRead.cardVector(tx, ...args);
      rank.vectors = result.rows.map(row => row.ref.id);
      return result;
    },
  }, documentCards: { ...db.documentCards,
    async visibilityInputs(tx, scope, refs, options) {
      const rank = attempts.get(tx);
      (rank?.checks ?? proofs).push(...refs.map(ref => ref.id));
      const inputs = await db.documentCards.visibilityInputs(tx, scope, refs, options);
      return rank && hooks.inputs ? hooks.inputs(inputs, rank, scope) : inputs;
    },
  }, uow: { ...db.uow, async run(owner, options, body) {
    const run = () => db.uow.run(owner, options, body);
    const result = await run();
    if (result?.embed) await hooks.yielded?.();
    if (hooks.retry && result?.result?.items) return run();
    return result;
  } } };
  const methods = factory({ storage, clock: hooks.clock ?? clock,
    embedQuery: { async embedQuery() { return hooks.embedding ?? embedding; } } });
  const read = readContextMethod({ storage, clock, sessionLinkedCards: true, startEmbedding: methods.startAssemblyEmbedding,
    counter: { count: fixtureCount }, format: formatAssembly, fetch: fetchForAssembly(storage),
    async find(...args) {
      await hooks.before?.(args[1].types);
      const result = await methods.findForAssembly(...args);
      await hooks.after?.(args[1].types, result);
      return result;
    } });
  return { ranks, proofs, hydrated, methods, compact: () => read(set, compact), find: extra => methods.findCandidates(set, { ...query, ...extra }) };
}

function counts(rank, ids) {
  assert.deepEqual(rank.vectors.toSorted(), ids.toSorted());
  return ids.map(id => rank.checks.filter(value => value === id).length);
}

test("compact session ranking checks each visible card once per transaction", async t => {
  const f = await fixture(t);
  const r = reader(f);
  const first = await r.compact();
  const mixed = r.ranks.at(-1);
  assert.deepEqual(r.ranks.map(rank => rank.types), [["memory"], ["memory", "card"]]);
  assert.deepEqual(r.ranks[0].checks, []);
  assert.deepEqual(counts(mixed, f.ids), [1, 1]);
  assert.deepEqual(r.proofs.toSorted(), [...f.ids, ...f.ids].sort());
  assert.equal(first.diagnostics.items.filter(item => item.ref.type === "card").length, 2);
  const result = await r.compact();
  assert.deepEqual(counts(r.ranks.at(-1), f.ids), [1, 1]);
  const factory = await disabled();
  const control = reader(f, factory);
  assert.deepEqual(result, await control.compact());
  assert.deepEqual(counts(control.ranks.at(-1), f.ids), [2, 2]);
});

const disabled = () => variant("disabled", source => source.replace("cardsEnabled ? new Set() : undefined", "undefined"));

for (const failure of ["throw", "deny", "timeout"]) {
  test("a first " + failure + " leaves the card eligible for a second check", async t => {
    const f = await fixture(t, false, 1);
    const r = reader(f, findCandidatesMethod, { inputs(inputs, rank) {
      if (rank.checks.length > 1) return inputs;
      if (failure === "deny") return [{ ...inputs[0], sourceWithheld: true }];
      throw failure === "throw" ? new Error("reader failure") : new DOMException("deadline", "TimeoutError");
    } });
    const result = await r.find();
    assert.deepEqual(counts(r.ranks[0], f.ids), [2]);
    assert.ok(result.items.some(({ ref }) => ref.id === f.ids[0]));
  });
}

test("a retry of one ranking callback uses a fresh set", async t => {
  const f = await fixture(t);
  const r = reader(f, findCandidatesMethod, { retry: true });
  await r.find();
  assert.deepEqual(r.ranks.map(rank => counts(rank, f.ids)), [[1, 1], [1, 1]]);
});

test("cursor validation independently checks the returned card", async t => {
  const f = await fixture(t);
  const r = reader(f);
  const first = await r.find({ types: ["card"], limit: 1 });
  assert.ok(first.nextCursor);
  const page = await r.find({ types: ["card"], limit: 1, cursor: first.nextCursor });
  const rank = r.ranks.at(-1);
  assert.deepEqual(rank.checks, [...rank.vectors, page.items[0].ref.id]);
});

for (const memory of [false, true]) {
  test((memory ? "memory" : "Postgres-shaped") + " inputs without a declaration are never reused", async t => {
    const f = await fixture(t, memory);
    const r = reader(f, findCandidatesMethod, { inputs(rows) {
      if (memory) return rows;
      return rows.map(({ snapshotOnly, ...evidence }) => ({ ...evidence, maskedTextKeys: async () => ({ fingerprintKey: null }) }));
    } });
    const result = await r.find();
    assert.equal(result.items.filter(({ ref }) => ref.type === "card").length, 2);
    assert.deepEqual(counts(r.ranks[0], f.ids), [2, 2]);
  });
}

for (const field of ["fingerprintKey", "legacyFingerprint"]) {
  test("declared input with " + field + " is checked in both channels and reported unsafe to reuse", async t => {
    const f = await fixture(t, false, 0);
    const card = { id: "bird", scope, origin: "manual", title: "Petrel", body: "The petrel nests on cliffs.",
      contentHash: "bird", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await write(f.db, tx => f.db.documentCards.put(tx, scope, card, embedding));
    const legacy = field === "legacyFingerprint";
    const labels = legacy ? Object.freeze({
      keyIdDomain: "fixture-key", legacyExactPrefix: "fixture-exact:", shingleKeyPrefix: "fixture-shingles:",
    }) : coreFingerprintLabels;
    const key = await userFingerprintKey("synthetic fixture", scope.owner, labels);
    const digest = legacy ? { alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id,
      value: await legacyExactMac("unrelated text", key, labels) } : await coreDigest("unrelated text", key);
    const fact = { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "edit", text: { digests: [digest] } };
    let keyless, keyed, lexicalChecks;
    const r = reader(f, findCandidatesMethod, {
      between(rank) { lexicalChecks = rank.checks.length; },
      inputs([input]) {
        keyless = { ...input, snapshotOnly: true, textFacts: [fact] };
        keyed = { ...keyless, [field]: legacy ? { key, labels } : key };
        return [keyed];
      },
    });
    const result = await r.find();
    const ref = { type: "card", scope, id: card.id };
    assert.ok(result.items.some(item => item.ref.id === ref.id));
    const [checks] = counts(r.ranks[0], [card.id]);
    let snapshotOnly;
    const verdict = input => contextCardVerdict({ visibilityInputs: async () => [input] }, null, ref,
      undefined, undefined, undefined, undefined, safe => { snapshotOnly = safe; });
    assert.equal(await verdict(keyless), null);
    assert.ok((await verdict(keyed))?.visible);
    assert.deepEqual({ lexicalChecks, semanticChecks: checks - lexicalChecks, snapshotOnly },
      { lexicalChecks: 1, semanticChecks: 1, snapshotOnly: false });
  });
}

test("a signer ring change between channels reloads masked-text keys", async t => {
  const f = await fixture(t, true, 1);
  await f.db.harness.seedFact(scope.owner, { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "mask",
    text: { digests: [await coreDigest("unrelated text")], maskedSpans: 1 } });
  async function run(factory, next, declare) {
    const loads = [];
    let changed = false;
    const r = reader(f, factory, {
      async between() {
        await f.db.harness.setFingerprintSecret(next);
        changed = true;
      },
      inputs(rows) {
        // Also exercise the independent key guard with an erroneous declaration.
        return rows.map(input => ({ ...input, snapshotOnly: declare, async maskedTextKeys() {
          const keys = await input.maskedTextKeys();
          loads.push([changed, !!keys.fingerprintKey]);
          return keys;
        } }));
      },
    });
    const result = await r.find();
    assert.deepEqual(counts(r.ranks[0], f.ids), [2]);
    assert.deepEqual(loads, [[false, true], [true, true]]);
    assert.ok(result.items.some(({ ref }) => ref.id === f.ids[0]));
    return result;
  }
  await reader(f).find();
  const control = await run(await disabled(), "fixture-two", undefined);
  assert.deepEqual(await run(findCandidatesMethod, "fixture-three", undefined), control);
  assert.deepEqual(await run(findCandidatesMethod, "fixture-four", true), control);
});

test("the full qualified ref and intent distinguish checks in one rank", async t => {
  const f = await fixture(t, false, 1);
  // Owner and intent cannot vary naturally within a find. Inject additional calls
  // at the lexical site, leaving the real visibility function and loader intact.
  const probe = await variant("qualification", source => source.replace("accepted.push(row);", `{
    accepted.push(row);
    if (row.ref.type === "card") {
      const ref = row.qualified;
      const check = (other, mode = intent) => visibleCard(tx, readSet, other, mode, generations, visible, cardOptions);
      await check(Object.fromEntries(Object.entries(ref).reverse()));
      await check({...ref, scope: {...ref.scope, owner: "other"}});
      await check({...ref, scope: {...ref.scope, namespace: "other"}});
      await check({...ref, id: "other"});
      await check({...ref, revision: 2});
      await check({...ref, bodyRevision: 2});
      await check({...ref, extra: {revision: 1}});
      await check(ref, "history");
    }
  }`));
  const calls = [];
  const cards = f.db.documentCards;
  const db = { ...f.db, documentCards: { ...cards, visibilityInputs(tx, scope, refs, options) {
    calls.push([scope.owner, scope.namespace, refs[0].id]);
    if (scope.owner !== tx.owner) return Promise.resolve([null]);
    return cards.visibilityInputs(tx, scope, refs, options);
  } } };
  await reader({ db }, probe).find();
  const same = ["reader", null, f.ids[0]];
  assert.deepEqual(calls, [same, ["other", null, f.ids[0]], ["reader", "other", f.ids[0]],
    ["reader", null, "other"], same, same, same, same]);
});

test("a visible answer past its card deadline is not remembered", async t => {
  const f = await fixture(t, false, 1);
  // Retry with a live budget in this body. Normally the expired loop stops.
  const probe = await variant("expired", source => source.replace("accepted.push(row);", `{
    accepted.push(row);
    if (row.ref.type === "card") await visibleCard(tx, readSet, row.qualified, intent, generations, visible, portOptions);
  }`));
  let time = 0;
  const r = reader(f, probe, { clock: { ...clock, monotonicMs: () => time },
    inputs(rows) { time = 250; return rows; } });
  await r.find();
  assert.deepEqual(r.ranks[0].checks, [f.ids[0], f.ids[0]]);
});

for (const throws of [false, true]) {
  test("the ranking set is unreachable after " + (throws ? "throw" : "return"), async t => {
    const f = await fixture(t);
    class RankingSet extends Set {}
    let allocated = 0;
    const probe = await variant("lifetime-" + throws, source => source
      .replace("cardsEnabled ? new Set() : undefined", "cardsEnabled ? storage.allocate() : undefined")
      .replace("const fusionStarted =", (throws ? 'throw new Error("stop rank"); ' : "") + "const fusionStarted ="));
    const db = { ...f.db, allocate() { allocated++; return new RankingSet(); } };
    const r = reader({ db }, probe);
    if (throws) await assert.rejects(r.find());
    else await r.find();
    assert.equal(allocated, 1);
    await setImmediate();
    assert.equal(queryObjects(RankingSet, { format: "count" }), 0);
    assert.ok(r.methods.findCandidates);
  });
}

async function twin(t, f) {
  // Preserve store identity, IDs and token signing material for field-by-field comparisons.
  const file = scratch();
  const source = new DatabaseSync(f.file.path);
  try { source.prepare("VACUUM INTO ?").run(file.path); }
  finally { source.close(); }
  const db = await openSqliteAdapter(file.path, options);
  t.after(async () => {
    try { await db.close(); }
    finally { file.remove(); }
  });
  return { db, ids: f.ids, change: kind => f.change(kind, db) };
}

async function compare(t, scenario) {
  const f = await fixture(t, false, 1);
  await reader(f).compact();
  const copy = await twin(t, f);
  const control = await scenario(copy, await disabled(), 2);
  assert.deepEqual(await scenario(f, findCandidatesMethod, 1), control);
}

for (const kind of [undefined, "forget", "fence", "edit"]) {
  test("embedding gap checks afresh after " + (kind ?? "yield"), t => compare(t, async (f, factory, n) => {
    const pending = Promise.withResolvers();
    const r = reader(f, factory, { embedding: pending.promise, async yielded() {
      assert.deepEqual(r.ranks.map(rank => rank.checks), [[]]);
      if (kind) await f.change(kind);
      pending.resolve(embedding);
    } });
    const call = { deadlineAtMs: 5000 };
    const memo = r.methods.startAssemblyEmbedding(set, query, call);
    const result = await r.methods.findForAssembly(set, query, call, memo);
    assert.equal(r.ranks.length, 2);
    assert.deepEqual(r.ranks[0].checks, []);
    if (!kind) assert.deepEqual(counts(r.ranks[1], f.ids), [n]);
    else assert.ok(!result.result.items.some(({ ref }) => ref.type === "card"));
    return result;
  }));
}

for (const [point, kind] of [["between", "forget"], ["after", "forget"], ["before", "forget"],
  ["before", "fence"], ["before", "edit"]]) {
  test(kind + " committed " + (point === "between" ? "between channels" : point + " mixed ranking"), t => compare(t, async (f, factory, n) => {
    // Register the write outside the reader's async context. SQLite's UoW
    // acquires its separate writer connection while the reader stays pinned.
    const trigger = Promise.withResolvers();
    const commit = trigger.promise.then(() => f.change(kind));
    let committed = false, ranked;
    async function change() {
      trigger.resolve();
      await commit;
      committed = true;
    }
    const r = reader(f, factory, {
      async between(rank) {
        if (point === "between") {
          assert.deepEqual(rank.checks, f.ids);
          await change();
        }
      },
      async before(types) {
        if (point === "before" && types.includes("card")) await change();
      },
      async after(types, { result }) {
        if (!types.includes("card")) return;
        if (point === "after") await change();
        ranked = result.items.filter(({ ref }) => ref.type === "card").map(({ ref }) => ref.id);
      },
    });
    const result = await r.compact().catch(error => {
      assert.equal(error.code, "snapshot_stale");
      return { code: error.code };
    });
    assert.ok(committed);
    assert.deepEqual(r.ranks[0].checks, []);
    const mixed = r.ranks.find(rank => rank.types.includes("card"));
    assert.ok(mixed);
    assert.deepEqual(ranked, point === "before" ? [] : f.ids);
    if (point !== "before") {
      assert.deepEqual(counts(mixed, f.ids), [n]);
      assert.deepEqual(r.hydrated, f.ids);
    }
    assert.ok(!result.diagnostics?.items.some(({ ref }) => ref.type === "card"));
    return result;
  }));
}
