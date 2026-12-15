import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const contextSet = { ...selection, accessGenerations: [1] };
const unavailable = "The kiln contact is fixture@example.net.";
const clear = "The kiln guide lives by the office.";
const overflow = "The kiln order update. " + Array.from({ length: 95 }, (_, i) => `Order ${4100 + i} is $24.50.`).join(" ");
const instrumentation = Symbol.for("sqlite.masked-reader.instrumentation");
const masked = "The kiln contact is [REDACTED].";

async function modules(t) {
  const state = { text: 0, passage: 0, scan: 0, throwFor: null, rawRows: 0, firstResolution: null, cardChecks: 0 };
  globalThis[instrumentation] = state;
  const privacy = new URL("../privacy/", import.meta.resolve("@cairn-ink/core/routing"));
  const instrument = new Map([
    ["withholds", ["export async function readTimeMaskedTextWithholding(scope, textFacts, loadKeys, options) {", "text"]],
    ["legacy-passages", ["export function readTimeMaskedPassageWithholding(scope, facts, options) {", "passage"]],
    ["text", ["export function maskedComparisonTexts(text, wholeSpellings, workLimit) {", "scan"]],
  ].map(([file, operation]) => [new URL(`${file}.mjs`, privacy).href, operation]));
  instrument.set(new URL("../src/raw-rows.mjs", import.meta.url).href,
    ["export function decodeRawRow(row) {", "rawRows"]);
  instrument.set(new URL("../src/context-lexical.mjs", import.meta.url).href,
    ["export async function visibleSqliteCardRows(loadCards, tx, scope, candidates, stopped, forVectors = false, originalOnly = false) {", "cardChecks"]);
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const operation = instrument.get(url);
      if (!operation) return loaded;
      const [anchor, counter] = operation;
      const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
      assert.ok(source.includes(anchor), url);
      const probe = `const probe = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(instrumentation))})];
        ${counter === "cardChecks" ? "if (!originalOnly) probe.cardChecks += candidates.length;" : `probe.${counter}++;`}
        ${counter === "text" ? "probe.firstResolution ??= probe.rawRows;" : ""}
        ${counter === "scan" ? 'if (text === probe.throwFor) throw new Error("Unavailable comparison");' : ""}`;
      return { ...loaded, source: source.replace(anchor, anchor + probe) };
    },
  });
  try {
    const { createSqliteAdapter } = await import("../src/adapter.mjs");
    const { openStorage } = await import("../src/schema/open.mjs");
    const { scratch, seedFact, sha256 } = await import("./storage-fixtures.mjs");
    const { hostedV1Digest } = await import("../../core/src/privacy/fingerprint.mjs");
    const { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } = await import(new URL("text.mjs", privacy).href);
    const file = scratch();
    let adapter;
    t.after(async () => {
      try { await adapter?.close(); }
      finally { file.remove(); }
    });
    const store = await openStorage(file.path);
    adapter = createSqliteAdapter(store, { capabilities: { contextRead: true, contextRawRead: true, documentCards: true } });
    state.text = state.passage = state.scan = 0;
    const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
    const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
    const fact = async marked => seedFact(adapter, { ...scope, kind: "text", origin: "forget", mode: "exact",
      actionId: marked ? "marked" : "unmarked",
      text: { digests: [await hostedV1Digest(masked)], ...(marked && { maskedSpans: 1 }) } });
    const address = id => ({ client: "fixture", sessionId: id, messageId: id });
    const archive = (id, content) => write(tx => adapter.raw.archive(tx,
      { ...address(id), scope, eventId: id, payloadDigest: sha256(id) }, [{ id, role: "user", content, occurredAtMs: 1 }]));
    const list = () => read(tx => adapter.raw.listRaw(tx, selection, { limit: 20, cursor: null }));
    const persisted = () => read(tx => store.port(tx, scope.owner, {}, db => ({
      raw: db.prepare("SELECT * FROM cairn_raw_messages ORDER BY session_key").all(),
      denials: db.prepare("SELECT * FROM cairn_legacy_denials ORDER BY fingerprint").all(),
    })));
    return { adapter, port: store.port, read, write, fact, address, archive, list, persisted, state, sha256,
      maskedComparisonTexts, KEYLESS_MASK_WORK_UNITS };
  } finally {
    hooks.deregister();
  }
}

test("Context Raw bounds its first scan and fills the inventory past masked rows", async t => {
  const { adapter, port, read, write, fact, state } = await modules(t);
  const { rawWriter } = await import("../src/raw-rows.mjs");
  const cap = 4096;
  const insert = (prefix, count, content) => write(tx => port(tx, scope.owner, { write: true }, db => {
    const append = rawWriter(db, scope, { client: "fixture", sessionId: "inventory" });
    for (let i = 0; i < count; i++) {
      append({ id: `${prefix}-${String(i).padStart(5, "0")}`, role: "user", content, occurredAtMs: i });
    }
  }));
  const inventory = () => read(tx => adapter.contextRead.raw.search(tx, contextSet, "kiln", { limit: cap }));
  await insert("visible", cap + 4, clear);
  const unmasked = (await inventory()).turns.map(({ messageId }) => messageId);
  assert.equal(unmasked.length, cap);
  await insert("hidden", 12, unavailable);
  await fact(true);
  state.rawRows = 0;
  state.firstResolution = null;
  const { turns } = await inventory();
  await t.test("the first resolution starts within the cap", () => {
    assert.ok(state.firstResolution > 0 && state.firstResolution <= cap,
      `first resolution began after ${state.firstResolution} Raw rows`);
  });
  await t.test("the resumed inventory matches the unmasked visible inventory in order", () => {
    assert.equal(turns.length, cap);
    assert.deepEqual(turns.map(({ messageId }) => messageId), unmasked);
  });
});

test("Context Read qualifies only the ranked card prefix needed at the requested depth", async t => {
  const { adapter, port, read, write, fact, state, sha256 } = await modules(t);
  const { rawWriter } = await import("../src/raw-rows.mjs");
  const { buildDocumentCard } = await import("../../core/src/routing/index.mjs");
  const cardCount = 32, hiddenCount = 4, depth = 3;
  const session = { client: "fixture", sessionId: "cards" };
  const messageId = i => `card-${String(i).padStart(2, "0")}`;
  const ids = [];
  await write(async tx => {
    await port(tx, scope.owner, { write: true }, db => {
      const append = rawWriter(db, scope, session);
      for (let i = 0; i < cardCount; i++) {
        append({ id: messageId(i), role: "user", content: i < hiddenCount ? unavailable : clear, occurredAtMs: i });
      }
    });
    for (let i = 0; i < cardCount; i++) {
      const body = i < hiddenCount ? "Kiln kiln kiln." : "Kiln opening hours at the office.";
      const result = await buildDocumentCard({ id: messageId(i), role: "user", content: body },
        { scope, client: session.client, canonicalSessionKey: adapter.hashSessionKey(scope, session.client, session.sessionId) });
      const card = { id: result.card.id, scope, origin: "router", title: "Kiln guide", body, contentHash: sha256(body), date: null,
        sourceMessage: { ...session, messageId: messageId(i) }, sourceMemories: [], sentences: [], stale: [] };
      assert.equal((await adapter.documentCards.put(tx, scope, card)).status, "inserted");
      ids.push(card.id);
    }
  });
  const selected = { types: ["card"], intent: "current" };
  const prepare = () => adapter.contextRead.prepareLexical(contextSet, selected, {});
  const search = depth => read(tx => adapter.contextRead.lexical(tx, contextSet, selected, "kiln", depth, {}));
  await prepare();
  assert.deepEqual((await search(hiddenCount)).rows.map(({ ref }) => ref.id).sort(), ids.slice(0, hiddenCount).sort());
  await fact(true);
  await prepare();
  const all = await search(cardCount);
  assert.equal(all.rows.length, cardCount - hiddenCount);
  state.cardChecks = 0;
  const top = await search(depth);
  await t.test("qualification stops when enough visible cards are found", () => {
    assert.equal(state.cardChecks, hiddenCount + depth);
  });
  await t.test("bounded qualification returns the exhaustive top rows and scores", () => {
    assert.deepEqual(top.rows, all.rows.slice(0, depth));
  });
});

test("an omitted receipt mode applies masking while explicit original-only stays synchronous", async t => {
  const { adapter, port, read, fact } = await modules(t);
  const { createRawLineage } = await import("../src/raw-lineage.mjs");
  const { createReceiptReadSafety } = await import("../src/receipt-read-safety.mjs");
  const { receiptIdentityKey } = await import("../src/receipt-identity.mjs");
  const { scopedSuppression } = await import("../src/suppressions.mjs");
  const hash = adapter.hashSessionKey;
  const check = createReceiptReadSafety(hash, createRawLineage("a".repeat(64), hash));
  await fact(true);
  const { hidden, visible, original } = await read(tx => port(tx, scope.owner, {}, db => {
    const policy = scopedSuppression(db, scope, hash);
    const receipt = { client: "fixture", sessionId: "receipt", messageId: "message", role: "user", occurredAtMs: 1 };
    const matching = { ...receipt, excerpt: unavailable }, control = { ...receipt, excerpt: clear };
    return { hidden: check(db, scope, policy, matching, receiptIdentityKey(matching), undefined),
      visible: check(db, scope, policy, control, receiptIdentityKey(control), undefined),
      original: check(db, scope, policy, matching, receiptIdentityKey(matching), undefined,
        undefined, undefined, undefined, undefined, undefined, false) };
  }));
  assert.equal(original, true);
  assert.equal(await visible, true);
  assert.equal(await hidden, false);
});

test("keyless exhaustion and thrown masking comparisons hide rows without any writes", async t => {
  const f = await modules(t);
  const { adapter, read, archive, list, state } = f;
  assert.equal(f.maskedComparisonTexts(overflow, undefined, f.KEYLESS_MASK_WORK_UNITS), null);
  await archive("overflow", overflow);
  await archive("throw", unavailable);
  await archive("control", clear);
  assert.equal((await list()).items.length, 3);
  await f.fact(true);
  state.throwFor = unavailable;
  const { buildDocumentCard } = await import("../../core/src/routing/index.mjs");
  const sourceMessage = f.address("overflow");
  const body = "Kiln opening hours.";
  const { card } = await buildDocumentCard({ id: sourceMessage.messageId, role: "user", content: body },
    { scope, client: sourceMessage.client, canonicalSessionKey: adapter.hashSessionKey(scope, sourceMessage.client, sourceMessage.sessionId) });
  await f.write(tx => adapter.documentCards.put(tx, scope, {
    id: card.id, origin: "router", scope, title: "Kiln hours", body, contentHash: f.sha256(body), date: null,
    sourceMessage, sourceMemories: [], sentences: [], stale: [],
  }));
  const before = await f.persisted();
  await t.test("ordinary and Context Raw reads fail closed", async () => {
    assert.deepEqual((await list()).items.map(({ messageId }) => messageId), ["control"]);
    const raw = await read(tx => adapter.contextRead.raw.search(tx, contextSet, "kiln", { limit: 20 }));
    assert.deepEqual(raw.turns.map(({ messageId }) => messageId), ["control"]);
  });
  await t.test("the card source preserves the unavailable disposition", async () => {
    const [input] = await read(tx => adapter.documentCards.visibilityInputs(tx, scope,
      [{ type: "card", id: card.id, namespace: null }]));
    assert.equal(input.sourceWithheld, false);
    assert.equal(await input.sourceDisposition(), "unavailable");
    assert.equal(await read(tx => adapter.documentCards.get(tx, scope, card.id)), null);
  });
  await t.test("cap and failure comparisons leave original storage intact", async () => {
    assert.deepEqual(await f.persisted(), before);
    assert.equal((await archive("replayed", unavailable)).archived, 1);
    assert.deepEqual((await f.persisted()).denials, before.denials);
  });
  state.throwFor = null;
});

test("unmarked facts perform zero masked reader calls or masked spelling scans", async t => {
  const f = await modules(t);
  const { adapter, read, write, archive, list, state } = f;
  await archive("turn", unavailable);
  await f.fact(false);
  const { id, revision } = await write(tx => adapter.memories.insert(tx, scope, {
    text: clear, textHash: "sha256:" + f.sha256(clear.toLowerCase()),
    source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit", kind: "fact", confidence: 1, embedding: null,
  }, [{ ...f.address("receipt"), role: "user", excerpt: unavailable, occurredAtMs: 1 }], 1));
  const search = () => read(tx => adapter.raw.raw(tx, selection, "kiln", "search", { limit: 10 }));
  assert.equal((await search()).segments.length, 1);
  const { items: [row] } = await list();
  assert.ok(row);
  assert.equal((await read(tx => adapter.fence.readVisibleRawApplied(tx, selection, [f.address("turn")]))).length, 1);
  assert.equal((await read(tx => adapter.contextRead.raw.search(tx, contextSet, "kiln", { limit: 10 }))).turns.length, 1);
  assert.equal((await read(tx => adapter.inspect.item(tx, scope, id, { limit: 10 }))).item.memory.receiptCount, 1);
  const [context] = await read(tx => adapter.contextRead.evidence(tx, contextSet, [{ type: "memory", scope, id, revision }], "current"));
  assert.equal(context.receipts.length, 1);
  assert.deepEqual([state.text, state.passage, state.scan], [0, 0, 0]);
  await archive("control", clear);
  await f.fact(true);
  assert.deepEqual((await search()).segments.map(row => row.messageId), ["control"]);
  assert.ok(state.text > 0 && state.passage > 0 && state.scan > 0);
});
