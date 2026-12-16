import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";

// Only bypass proof lookups. Keep the other tables, SQL and visibility code intact.
// Observe the connection attachment directly, including after a thrown port body.
const hook = registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url === new URL("../src/raw-lineage.mjs", import.meta.url).href) {
    const source = Buffer.from(loaded.source).toString();
    return { ...loaded, source: 'import { probe } from "./read-memo.mjs";\n' + source
      .replace("const input = JSON.stringify(parts);", `
        if (parts[0] === "raw-lineage-content") probe.serializations++;
        const input = JSON.stringify(parts);`)
      .replace('createHmac("sha256", secret)', `(
        parts[0] === "raw-lineage-content" && probe.hashes++, createHmac("sha256", secret))`)
      .replace("db ? memoReadContentTag(", `probe.previous
        ? tag(["raw-lineage-content", messageTag, content], db)
        : db ? memoReadContentTag(`) };
  }
  if (url !== new URL("../src/read-memo.mjs", import.meta.url).href) return loaded;
  const start = /function memoRead(?:Content|Proof)Tag\([^)]*\) \{/g;
  const source = Buffer.from(loaded.source).toString();
  assert.match(source, start);
  return { ...loaded, source: source.replace(start, "$&" + "\n  probe.entries++;\n  if (probe.off) return compute();") +
    "\nexport const probe = { activeMemos, entries: 0, hashes: 0, serializations: 0, previous: false, off: false };" };
} });
const [{ probe, attachReadMemo, memoReadProofTag }, { createRawLineage }, { createSqliteAdapter }, { openStorage },
  { scratch, sha256, seedFact }] = await Promise.all([
  import("../src/read-memo.mjs"), import("../src/raw-lineage.mjs"), import("../src/adapter.mjs"),
  import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"),
]).finally(() => hook.deregister());

const { receiptSourceDenier } = await import("../src/raw-purge.mjs");
const scope = { owner: "one", namespace: null };
const root = { ...scope, namespace: "project\0origin" };
const session = { client: "fixture", sessionId: "leaf" };
const message = (id, content) => ({ id, content, role: "user", occurredAtMs: 100 });
const turn = message("shared", "West dome observation. ".repeat(3000));
const now = () => 100, monotonicMs = () => 0;
const ref = id => ({ type: "card", namespace: null, id });

function countTags(t) {
  const calls = [];
  const original = crypto.createHmac;
  const mock = t.mock.method(crypto, "createHmac", function (...args) {
    const hmac = original.apply(this, args);
    const update = hmac.update;
    hmac.update = function (input, ...rest) {
      if (typeof input === "string" && input.startsWith('["raw-lineage-')) calls.push(input);
      return update.call(this, input, ...rest);
    };
    return hmac;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}

async function fixture(t, target = scope, file = scratch()) {
  const backend = await openStorage(file.path);
  const storage = createSqliteAdapter(backend, { now, monotonicMs,
    capabilities: { documentCards: true, contextRead: true, rawArchive: true } });
  t.after(async () => {
    try { await storage.close(); } finally { file.remove(); }
  });
  const write = fn => storage.uow.run(target.owner, { pauseLock: true }, fn);
  const read = fn => storage.uow.run(target.owner, { readOnly: true }, fn);
  const port = (tx, fn) => backend.port(tx, tx.owner, {}, fn);
  const lineage = createRawLineage(backend.sessionHashKey, storage.hashSessionKey);
  async function archive(tx, where, messages, sessionId = session.sessionId) {
    const key = { ...session, sessionId, scope: where, eventId: messages[0].id, payloadDigest: sha256(JSON.stringify(messages)) };
    assert.equal((await storage.raw.archive(tx, key, messages)).archived, messages.length);
    await storage.raw.recordLineage(tx, key, messages);
  }
  async function put(tx, id, sourceId, links = [], routed = null, embedding) {
    const body = routed?.body ?? "West dome notebook " + id;
    const source = { ...session, messageId: sourceId };
    const result = await storage.documentCards.put(tx, target, { id, scope: target, title: "West dome", body,
      contentHash: sha256(body), date: 100, origin: routed ? "router" : "manual",
      sourceMessage: routed ? { ...session, messageId: routed.messageId } : null, sourceMemories: links,
      sentences: [{ start: 0, end: 4, source }], stale: [] }, embedding);
    assert.equal(result.status, "inserted");
  }
  const check = (tx, refs, options) => storage.documentCards.visibilityInputs(tx, target, refs, options);
  const forget = (tx, where, address, id) => backend.port(tx, where.owner, { write: true }, db =>
    receiptSourceDenier(db, where, true)(address, id));
  return { storage, read, write, port, lineage, archive, put, check, forget };
}

async function compactFixture(t) {
  const f = await fixture(t);
  const { storage, write, archive, put } = f;
  const text = "The west dome houses the telescope.";
  const ids = [];
  await write(async tx => {
    for (const where of [scope, root]) {
      await archive(tx, where, [turn], where === root ? "origin" : "leaf");
      await storage.raw.fenceSession(tx, where, { ...session, sessionId: "unrelated" });
    }
    await archive(tx, scope, [message("memory", text)]);
    const memory = await storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
      embedding: null, source: { kind: "mcp", client: null, sessionId: null },
    }, [{ ...session, messageId: "memory", role: "user", excerpt: text, occurredAtMs: 100 }], 100);
    for (const name of ["east", "north", "south", "forgotten", "masked", "suppressed"]) {
      const body = name === "masked" ? "West dome\nContact fixture@example.net." : "West dome\nThe " + name + " window opens at dusk.";
      const row = message(name, body);
      await archive(tx, scope, [row]);
      const { card } = await buildDocumentCard(row, { scope, client: session.client,
        canonicalSessionKey: storage.hashSessionKey(scope, session.client, session.sessionId) });
      ids.push(card.id);
      await put(tx, card.id, turn.id, name === "north" ? [] : [memory], { body, messageId: name });
      if (name === "forgotten") {
        assert.ok(await f.forget(tx, scope, session, row.id));
      }
    }
  });
  for (const name of ["masked", "suppressed"]) {
    const body = "West dome\nThe " + name + " window opens at dusk.";
    const digest = name === "masked" ? await hostedV1Digest("West dome\nContact [REDACTED].") : await coreDigest(body);
    await seedFact(storage, { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: name,
      text: { digests: [digest], ...(name === "masked" && { maskedSpans: 1 }) } });
  }
  function compact(bySession) {
    const api = createMemoryService({ storage,
      config: {}, gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
      clock: { ...assemblyClock(monotonicMs), nowMs: now },
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
      ...(bySession && { contextReadLinkedCards: "session" }) });
    return api.readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
      { query: "west dome", types: ["memory", "card"], intent: "current", semantic: false, raw: false,
        representation: "context-compact-v2", includeCardFetchRefs: true });
  }
  return { ...f, compact, ids };
}

test("compact memory and session picks, fetch refs, omissions and diagnostics match without proof reuse", async t => {
  const { compact, ids, read, storage } = await compactFixture(t);
  const visible = await read(tx => Promise.all(ids.map(id => storage.documentCards.get(tx, scope, id))));
  assert.deepEqual(visible.map(Boolean), [true, true, true, false, false, false]);
  for (const bySession of [false, true]) {
    await compact(bySession); // Publish the lexical index before either comparison.
    probe.off = true;
    let before;
    try { before = await compact(bySession); } finally { probe.off = false; }
    const after = await compact(bySession);
    assert.deepEqual(after, before);
    // Restore the original serialized lookup in the loaded module on the same store.
    if (!bySession) {
      probe.previous = true;
      try { assert.deepEqual(await compact(bySession), after); } finally { probe.previous = false; }
    }
    const cards = after.diagnostics.items.filter(item => item.ref.type === "card");
    assert.equal(cards.length, 2);
    assert.equal(after.assembly.items.filter(item => typeof item.ref === "string").length, 2);
    assert.ok(cards.every(item => item.linkedFrom && ids.slice(0, 3).includes(item.ref.id)));
    if (bySession) assert.equal(after.assembly.omissions, "Some items were omitted.");
    else assert.deepEqual(new Set(cards.map(item => item.ref.id)), new Set([ids[0], ids[2]]));
  }
});

test("repeated card checks hash each input once per read, writers hash again and a later fence wins", async t => {
  const { read, write, check, archive, put, storage } = await fixture(t);
  await write(async tx => {
    await archive(tx, root, [turn], "origin");
    await archive(tx, scope, [turn]);
    await put(tx, "a", turn.id);
    await put(tx, "b", turn.id);
  });
  const calls = countTags(t);
  // The visibility reader already coalesces repeated sources within one call.
  const checkBoth = tx => check(tx, [ref("a"), ref("b")]);
  probe.off = true;
  try {
    await read(async tx => { await checkBoth(tx); await checkBoth(tx); });
  } finally { probe.off = false; }
  const baseline = calls.splice(0);
  assert.equal(baseline.length, 4);
  const first = await read(async tx => {
    const result = await checkBoth(tx);
    assert.ok(result.every(Boolean));
    assert.deepEqual(await checkBoth(tx), result);
    return result;
  });
  assert.equal(calls.length, 2, "one id and one content digest across both cards and ports");
  const distinct = calls.splice(0);
  assert.deepEqual(distinct, [...new Set(baseline)]);
  assert.deepEqual(await read(checkBoth), first);
  assert.deepEqual(calls.splice(0), distinct, "a new read recomputes both proof tags");
  await write(async tx => {
    probe.entries = 0;
    await checkBoth(tx);
    await checkBoth(tx);
    assert.deepEqual(calls, [...distinct, ...distinct], "writer rehashes on each check");
    assert.equal(probe.entries, 0, "writer visibility bypasses the proof memo");
    await storage.raw.fenceSession(tx, root, { ...session, sessionId: "origin" });
  });
  assert.deepEqual(await read(checkBoth), [null, null]);
});

test("an unfenced import hashes the session without entering the proof memo", async t => {
  const { write, storage } = await fixture(t);
  const calls = countTags(t);
  probe.entries = 0;
  const result = await write(tx => storage.raw.importArchive(tx, scope, session, [turn]));
  assert.deepEqual(result, { archived: 1, existing: 0, withheld: 0 });
  assert.ok(calls.includes(JSON.stringify(["raw-lineage-session", scope.owner, session.client, session.sessionId])));
  assert.equal(probe.entries, 0, "unfenced import bypasses the proof memo");
});

test("deferred arrival refusal checks vector sources without entering the proof memo", async t => {
  const legacy = await import("./legacy/fixtures.mjs");
  const { prepareInput, createLegacyBackup, coreScope, personal } = await import("./migration-fixtures.mjs");
  const { migrateLegacyStore } = await import("../src/migrate/index.mjs");
  const directory = legacy.scratch(t);
  const input = prepareInput(directory, await legacy.fixture(directory, 29, { localPrivacy: true }));
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const target = coreScope(personal);
  const { write, archive, put, storage } = await fixture(t, target, { path: input.destination, remove() {} });
  const blocked = { ...session, sessionId: "blocked" };
  await write(async tx => {
    await storage.raw.fenceSession(tx, target, blocked);
    await archive(tx, target, [turn]);
    await put(tx, "visible", turn.id, [], null, { model: "fixture", vector: new Float32Array([1, 0]) });
  });
  const batch = [message("fresh", "Fresh arrival")];
  const key = { ...blocked, scope: target, eventId: "fresh", payloadDigest: sha256(JSON.stringify(batch)) };
  const calls = countTags(t);
  probe.entries = 0;
  await assert.rejects(write(tx => storage.capture.admit(tx, key, batch)), { code: "lineage_fenced" });
  // Only the refusal cleanup after the port unwinds checks the unrelated vector source.
  assert.ok(calls.includes(JSON.stringify(["raw-lineage-id", target.owner, session.client, turn.id])));
  assert.equal(probe.entries, 0, "deferred refusal bypasses the proof memo");
});

test("same store and message, different owners have separate transactions and distinct memo keys", async t => {
  const { storage, port, archive } = await fixture(t);
  const calls = countTags(t);
  const keys = [];
  for (const owner of ["one", "two"]) {
    const target = { ...scope, owner };
    await storage.uow.run(owner, { pauseLock: true }, tx => archive(tx, target, [turn]));
    calls.length = 0;
    await storage.uow.run(owner, { readOnly: true }, async tx => {
      const key = { ...session, scope: target, eventId: turn.id, payloadDigest: sha256(JSON.stringify([turn])) };
      for (let i = 0; i < 2; i++) assert.deepEqual(await storage.capture.eligible(tx, key, [turn]), [0]);
      await port(tx, db => {
        keys.push([...probe.activeMemos.get(db).get(memoReadProofTag).keys()][0]);
      });
    });
    assert.equal(calls.splice(0).length, 3, "each owner computes its own pair and session tag");
  }
  assert.ok(keys[0] !== keys[1], "the message tag memo key distinguishes owners");
});

test("the same read distinguishes secrets and changed content at the same id", async t => {
  const { read, port, lineage, storage } = await fixture(t);
  const other = createRawLineage("ab".repeat(32), storage.hashSessionKey);
  const calls = countTags(t);
  const [[id, content], [otherId], [, changed]] = await read(tx => port(tx, db => {
    const proof = (source, row) => source.proofs(scope.owner, session.client, [row], db)[0];
    return [proof(lineage, turn), proof(other, turn), proof(lineage, message(turn.id, turn.content + "!"))];
  }));
  assert.notEqual(otherId, id, "different secrets require distinct message tags");
  assert.notEqual(changed, content, "the last character changes the content proof");
  assert.equal(calls.length, 5);
});

test("equal content under two ids preserves the forgotten root denial and delivers its live twin", async t => {
  const { read, write, archive, check, put, forget } = await fixture(t);
  const twin = message("twin", turn.content);
  await write(async tx => {
    await archive(tx, scope, [turn, twin]);
    await archive(tx, root, [turn], "origin");
    await put(tx, "forgotten", turn.id);
    await put(tx, "live", twin.id);
    assert.ok(await forget(tx, root, { ...session, sessionId: "origin" }, turn.id));
  });
  const calls = countTags(t);
  const result = await read(tx => check(tx, [ref("forgotten"), ref("live")]));
  assert.deepEqual(result.map(item => item?.card.id ?? null), [null, "live"], "only the forgotten id is refused");
  assert.equal(calls.length, 4, "each message id needs its own pair of tags");
});

test("a throwing port detaches its memo and the next read computes again", async t => {
  const { read, port, lineage } = await fixture(t);
  const calls = countTags(t), connections = [];
  const run = fail => read(tx => port(tx, db => {
    connections.push(db);
    assert.ok(probe.activeMemos.has(db));
    lineage.proofs(scope.owner, session.client, [turn], db);
    if (fail) throw new Error("injected port failure");
  }));
  await assert.rejects(run(true));
  assert.equal(calls.length, 2);
  await run(false);
  assert.equal(calls.length, 4);
  for (const db of connections) assert.equal(probe.activeMemos.has(db), false);
});

for (const clone of [false, true]) test("nested reader from " + (clone ? "new card clone" : "ref accessor"), async t => {
  const outer = await fixture(t);
  // SQLite serializes readers per store. A second store gives us another live
  // read port. Replay the identical pure input there to expose ambient caches.
  const inner = await fixture(t, { ...scope, owner: "two" });
  await outer.write(async tx => {
    await outer.archive(tx, scope, [turn]);
    await outer.put(tx, "a", turn.id);
  });
  const calls = countTags(t);
  const ready = Promise.withResolvers(), done = Promise.withResolvers();
  const held = inner.read(async tx => {
    ready.resolve({ tx, enter: AsyncLocalStorage.snapshot() });
    await done.promise;
  });
  const { tx, enter } = await ready.promise;
  let nested, count;
  function reenter() {
    const start = calls.length;
    nested = enter(() => inner.port(tx, db => {
      for (let i = 0; i < 2; i++) {
        inner.lineage.proofs(tx.owner, session.client, [turn], db);
        outer.lineage.proofs(scope.owner, session.client, [turn], db);
      }
    }));
    count = calls.length - start;
    return "card";
  }
  const middle = clone ? ref("new") : { ...ref("a"), get type() { return reenter(); } };
  const options = clone ? { newCard: { card: { id: "new", scope, origin: "manual" }, get value() { return reenter(); } } } : {};
  try {
    const result = await outer.read(async current => {
      const inputs = await outer.check(current, [ref("a"), middle, ref("a")], options);
      await outer.check(current, [ref("a")]);
      return inputs;
    });
    await nested;
    assert.equal(count, 4, "the nested port must hash both its own and the identical probe pair");
    assert.equal(calls.length, 6, "the outer check still reuses its own pair");
    assert.ok(result.every(Boolean));
  } finally { done.resolve(); await held; }
});

test("content proofs match direct tags on first use and repeat", () => {
  const lineage = createRawLineage("ab".repeat(32), sha256);
  const db = {};
  const detach = attachReadMemo(db, new Map());
  try {
    for (const content of ["", "plain", "繁體中文", "🌒𝄞𐐷", '"quoted"\\path\n', "x".repeat(20 * 1024)]) {
      const rows = [message("same", content)];
      const direct = lineage.proofs(scope.owner, session.client, rows);
      assert.deepEqual(lineage.proofs(scope.owner, session.client, rows, db), direct);
      assert.deepEqual(lineage.proofs(scope.owner, session.client, rows, db), direct);
    }
  } finally { detach(); }
});

test("content proof keys separate message, content, store and purpose", () => {
  const db = {};
  const detach = attachReadMemo(db, new Map());
  const key = "ab".repeat(32), otherKey = "cd".repeat(32);
  const lineage = createRawLineage(key, sha256);
  const other = createRawLineage(otherKey, sha256);
  const proof = (id, content, source = lineage) =>
    source.proofs(scope.owner, session.client, [message(id, content)], db)[0];
  try {
    const idInput = JSON.stringify(["raw-lineage-id", scope.owner, session.client, "a"]);
    const [tag, first] = proof("a", idInput);
    assert.notEqual(first, tag, "serialized id input as content has its own purpose");
    assert.notEqual(proof("b", idInput)[1], first, "same content under another message tag");
    assert.notEqual(proof("a", "changed")[1], first, "different content under one message tag");
    assert.equal(proof("a", idInput)[1], first, "a hit returns the requested content's proof");

    // Hold the message tag fixed so it cannot mask a missing store key.
    memoReadProofTag(db, otherKey, idInput, () => tag);
    const [sameTag, second] = proof("a", idInput, other);
    assert.equal(sameTag, tag);
    assert.notEqual(second, first, "different stores with identical message tag and content");
  } finally { detach(); }
});

test("content proof lifetime counts HMACs and serializations per read on one connection", () => {
  const lineage = createRawLineage("ab".repeat(32), sha256);
  const db = {};
  const pair = () => lineage.proofs(scope.owner, session.client, [turn, turn], db);
  const counts = [];
  for (const memo of [new Map(), new Map(), undefined]) {
    const detach = memo && attachReadMemo(db, memo);
    probe.hashes = probe.serializations = 0;
    try { pair(); } finally { detach?.(); }
    counts.push([probe.hashes, probe.serializations]);
  }
  assert.deepEqual(counts, [[1, 1], [1, 1], [2, 2]]);
});

test("content proof hits add zero serializations", () => {
  const lineage = createRawLineage("ab".repeat(32), sha256);
  const db = {};
  const detach = attachReadMemo(db, new Map());
  probe.serializations = 0;
  try {
    lineage.proofs(scope.owner, session.client, [turn], db);
    assert.equal(probe.serializations, 1);
    lineage.proofs(scope.owner, session.client, [turn, turn], db);
    assert.equal(probe.serializations, 1, "hits must skip JSON.stringify");
  } finally { detach(); }
});
