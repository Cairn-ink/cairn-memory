import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { allDigests, factIncarnationBody } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { recheckCardVectors, requireCardVectorCheck } from "../src/document-card-rows.mjs";
import { MIGRATION_SCHEMA } from "../src/migrate/layout.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

// After a forget or a correction, a saved turn checks only the stored card vectors that it can hide.
// Every case runs the same steps on two stores. The second one checks every vector on every turn. Both must keep the
// same vectors, and an ordinary turn on the first one must not go through all of them.
const owner = "owner", client = "claude-code", hand = { kind: "mcp", client: null, sessionId: null };
const now = Date.UTC(2026, 11, 1), day = 86_400_000, early = now - 10 * day;
const vector = Float32Array.from([0.1289, 0.9925, -0.358, -0.7138, 0.0214, 0.539]);

/** @type {string[] | undefined} */
let ran;
// This comes before the first statement, because the adapter keeps the methods that it finds then.
for (const name of ["all", "get", "run", "iterate"]) {
  const method = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...values) {
    ran?.push(this.sourceSQL);
    return Reflect.apply(method, this, values);
  };
}

/** `moved`: a store that was moved over from the earlier engine, with its forgotten time windows.
 * `slow`: a message has time to check eight pages. Otherwise it has time for all of them.
 * @param {import("node:test").TestContext} t
 * @param {{ full?: boolean, moved?: boolean, slow?: boolean, windows?: Array<[number, number]> }} [options] */
async function open(t, { full = false, moved = false, slow = false, windows = [] } = {}) {
  const { path, remove } = scratch();
  const personal = { owner, namespace: moved ? "personal\0" : null }, project = { owner, namespace: moved ? "project\0workspace" : "workspace" };
  let time = now, turns = 0, clock = 0, pace = slow ? 12.5 : 0;
  let adapter;
  t.after(async () => { try { await adapter?.close(); } finally { remove(); } });
  if (moved) {
    await (await openStorage(path)).close();
    const db = new DatabaseSync(path);
    db.exec(MIGRATION_SCHEMA);
    db.prepare("INSERT INTO cairn_migration VALUES (1, 'moved', 1, ?, 3, ?, ?)").run(sha256("source"), JSON.stringify({ legacyRawHashing: true,
      scopedCaptureControls: true, localRawPrivacy: true, consent: [], rawControls: [], episodeControls: [] }), sha256("attestation"));
    db.close();
  }
  const store = await openStorage(path);
  adapter = createSqliteAdapter(store, { now: () => time, monotonicMs: () => clock += pace,
    capabilities: { contextRead: true, contextRawRead: true, documentCards: true, supersession: true } });
  const write = work => adapter.uow.run(owner, { pauseLock: true }, work);
  const access = (tx, work) => store.port(tx, owner, { write: true }, work);
  const storage = { ...adapter, raw: { ...adapter.raw, async recordLineage(tx, key, messages) {
    if (full) await access(tx, db => requireCardVectorCheck(db, owner));
    return adapter.raw.recordLineage(tx, key, messages);
  } } };
  /** @type {object[]} */
  let items = [];
  const service = createMemoryService({ storage, clock: { ...assemblyClock(), nowMs: () => time },
    config: { explicitWindowFence: { enabled: true } }, contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    documentCardSessionKey: ({ client, sessionId }) => adapter.hashSessionKey(personal, client, sessionId),
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", contextWindow: 32_768, countTokens: fixtureCount, async call() { return { items }; } },
    embedder: { model: "fixture", dimensions: 3, async embed(texts) { return texts.map(() => new Float32Array([1, 0, 0])); } } });
  await write(tx => access(tx, db => {
    for (const body of windows) db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, '', 'window', '', ?)")
      .run(...scopeKey(personal), JSON.stringify(body));
  }));
  const keyOf = (scope, sessionId, id) => ({ scope, client, sessionId, eventId: `${sessionId}/${id}`, payloadDigest: sha256(sessionId + id) });
  const message = (id, content, occurredAtMs) => ({ id, role: "user", content, occurredAtMs });
  const row = content => ({ text: content, kind: "fact", origin: "explicit", confidence: 1, textHash: `sha256:${sha256(content)}`,
    source: { kind: "import", client: null, sessionId: null }, embedding: null });
  const receipt = (sessionId, id, occurredAtMs) => [{ client, sessionId, messageId: id, role: "user", occurredAtMs }];
  const pageId = (name, scope) => scope === project ? `project:${name}` : name;
  const f = {
    path, storage, service, personal, project, memories: new Map(),
    wait(ms) { time += ms; },
    /** The work has all the time it needs. */
    async unhurried(work) {
      const before = pace;
      pace = 0;
      try { return await work(); } finally { pace = before; }
    },
    sessionHash: sessionId => adapter.hashSessionKey(personal, client, sessionId),
    access: work => write(tx => access(tx, work)),
    /** The pages that have a vector. The page "base" always has one. */
    stored: () => f.access(db => db.prepare("SELECT card_id FROM cairn_document_card_vectors WHERE card_id != 'base' ORDER BY card_id")
      .all().map(row => row.card_id)),
    /** A finished turn. With `memory`, the model takes the message's own text as a memory. */
    async capture(sessionId, id, content, { scope = personal, memory = false, at = early } = {}) {
      items = memory ? [{ content, kind: "fact", confidence: 0.9, sourceIndices: [0] }] : [];
      const { eventId } = keyOf(scope, sessionId, id);
      const { status } = await service.enqueueCapture(scope, { client, sessionId, eventId, messages: [message(id, content, at)] });
      if (status !== "accepted") return status;
      const run = await service.runCapture(scope, { client, sessionId, eventId });
      if (run.result?.memories.length) f.memories.set(`${sessionId}/${id}`, run.result.memories[0].id);
      return run.status;
    },
    /** The two halves of an admission. */
    admission: (sessionId, id, content) => write(tx => storage.capture.admit(tx, keyOf(personal, sessionId, id), [message(id, content, early)])),
    admit: (sessionId, id, content, { scope = personal, at = early } = {}) => write(tx =>
      storage.raw.recordLineage(tx, keyOf(scope, sessionId, id), [message(id, content, at)])),
    archive: (sessionId, id, content, { scope = personal, at = early } = {}) => write(tx =>
      storage.raw.archive(tx, keyOf(scope, sessionId, id), [message(id, content, at)])),
    /** One event with several messages. */
    archiveAll: (sessionId, texts) => write(tx =>
      storage.raw.archive(tx, keyOf(personal, sessionId, "all"), Object.entries(texts).map(([id, content]) => message(id, content, early)))),
    importText: (sessionId, id, content, { scope = personal, at = early, withheld = false } = {}) => write(tx =>
      storage.raw.importArchive(tx, scope, { client, sessionId }, [message(id, content, at)], { withheld: withheld ? [0] : [] })),
    /** The page of a long message, with a vector. */
    page: (sessionId, id, scope = personal) => f.put({ id: pageId(`${sessionId}/${id}`, scope), scope, origin: "router",
      sourceMessage: { client, sessionId, messageId: id } }),
    /** A page that quotes a message in one of its sentences. */
    quote: (name, sessionId, id, scope = personal) => f.put({ id: pageId(name, scope), scope, origin: "manual", sourceMessage: null,
      sentences: [{ start: 0, end: 4, source: { client, sessionId, messageId: id } }] }),
    /** A page that is linked to a memory. */
    linked: (id, name) => f.put({ id, scope: personal, origin: "manual", sourceMessage: null, sourceMemories: [{ id: f.memories.get(name), revision: 1 }] }),
    put: card => write(tx => storage.documentCards.put(tx, card.scope, { title: "Notes", body: "What the page is about.",
      contentHash: `hash-${card.id}`, date: null, sourceMemories: [], sentences: [], stale: [], ...card }, { model: "model", vector })),
    /** A memory saved by hand. With `from`, it has a receipt for that message. */
    async save(name, content, from) {
      const result = await service.save(personal, content, hand, "fact",
        from && { receipt: { client, sessionId: from[0], eventId: from[1], role: "user", occurredAtMs: early } });
      if (result.item) f.memories.set(name, result.item.id);
      return result.status;
    },
    /** A memory that no finished turn wrote, with a receipt for a message. */
    cite: (name, content, sessionId, id, at = early) => write(async tx => {
      f.memories.set(name, (await storage.memories.insert(tx, personal, row(content), receipt(sessionId, id, at), time)).id);
    }),
    /** New words for a memory saved by hand, with a receipt for a message and without a rule about the old words. */
    reword: (name, content, sessionId, id) => write(tx =>
      storage.memories.replaceContent(tx, personal, f.memories.get(name), 1, row(content), receipt(sessionId, id, early), time)),
    async forget(name) { return (await service.forget(personal, f.memories.get(name), hand)).status; },
    async correct(name, content) {
      const id = f.memories.get(name);
      const row = await adapter.uow.run(owner, { readOnly: true }, tx => adapter.memories.get(tx, personal, id));
      return row ? (await service.correct(personal, id, row.revision, content, hand)).status : "gone";
    },
    replace: name => write(tx => storage.supersession.markHistorical(tx, personal, f.memories.get(name), time)),
    /** A newer memory takes the place of an older one. */
    supersede: (older, newer) => write(async tx => {
      const [previous, replacement] = [older, newer].map(name => ({ id: f.memories.get(name), revision: 1 }));
      await storage.supersession.record(tx, personal, { previous, replacement }, [], time);
      await storage.supersession.markHistorical(tx, personal, previous.id, time);
    }),
    /** An earlier version of the program does the work: it neither checks at a correction nor knows about the check mark. */
    async asEarlierVersion(work) {
      const tables = ["cairn_document_card_vectors", "cairn_context_raw_checkpoints"];
      const before = await f.access(db => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all()));
      await work();
      await f.access(db => tables.forEach((table, i) => {
        db.prepare(`DELETE FROM ${table}`).run();
        for (const row of before[i]) db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`)
          .run(...Object.values(row));
      }));
    },
    deleteConversation: (sessionId, scope = personal) => write(tx => storage.raw.deleteConversation(tx, scope, { client, sessionId })),
    /** A message nobody has seen, in a conversation of its own. Returns how often it looked for the next page to check. */
    turn: () => counted(t, async () => assert.equal(await f.capture("elsewhere", `ordinary-${++turns}`, "Nothing of note."), "done")),
  };
  return f;
}

/** @param {import("node:test").TestContext} t @param {() => Promise<unknown>} work */
async function counted(t, work) {
  const prepare = DatabaseSync.prototype.prepare;
  let checks = 0;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (sql.includes("FROM cairn_document_card_vectors v WHERE v.owner_id = ?")) checks++;
    return Reflect.apply(prepare, this, [sql]);
  });
  try { await work(); } finally { mock.mock.restore(); }
  return checks;
}

const text = "The lantern belongs to the old market.", other = "The harbour opens at nine.";
/** Each step runs on both stores and is followed by an ordinary turn: [step, the pages that still have a vector after it,
 * whether the ordinary turn went through every vector on the first store]. */
const cases = {
  "ordinary turns": [
    [async f => { await f.archive("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.capture("s", "n", other, { memory: true }), ["s/m"], 0],
    [f => f.capture("new", "o", other), ["s/m"], 0],
  ],
  "a memory from a turn is forgotten": [
    [async f => {
      await f.capture("s", "m", text, { memory: true }); await f.page("s", "m");
      await f.capture("t", "n", other, { memory: true }); await f.page("t", "n");
    }, ["s/m", "t/n"], 0],
    [async f => assert.equal(await f.forget("s/m"), "forgotten"), ["t/n"], 0],
  ],
  "a turn repeats a forgotten sentence": [
    [async f => { await f.archive("s", "m", other); await f.page("s", "m"); await f.save("fact", text); }, ["s/m"], 0],
    [async f => assert.equal(await f.forget("fact"), "forgotten"), ["s/m"], 0],
    [f => f.capture("t", "n", text), ["s/m"], 0],
    [f => f.archive("t", "o", text), ["s/m"], 0],
  ],
  "a message that was cited before brings a forgotten sentence": [
    [async f => {
      await f.cite("first", other, "s", "m"); await f.linked("admitted", "first");
      await f.cite("second", "The ferry leaves at ten.", "t", "n"); await f.linked("archived", "second");
      await f.save("fact", text); await f.forget("fact");
    }, ["admitted", "archived"], 0],
    [f => f.admission("s", "m", text), ["archived"], 0],
    [f => f.archive("t", "n", text), [], 0],
  ],
  "a message links a copy to a forgotten conversation": [
    [async f => { await f.archive("root", "m", text); await f.archive("copy", "m", text, { scope: f.project }); await f.page("copy", "m", f.project); }, ["project:copy/m"], 0],
    [f => f.deleteConversation("root"), ["project:copy/m"], 0],
    [f => f.admit("root", "m", text), [], 0],
  ],
  "a message links the sentence of a page to a forgotten conversation": [
    [async f => { await f.archive("root", "m", text); await f.archive("copy", "m", text); await f.quote("note", "copy", "m"); }, ["note"], 0],
    [f => f.deleteConversation("root"), ["note"], 0],
    [f => f.admit("root", "m", text), [], 0],
  ],
  "an old message of a forgotten conversation arrives late": [
    [async f => {
      await f.capture("root", "m", text, { scope: f.project });
      await f.archive("copy", "late", other); await f.page("copy", "late"); await f.deleteConversation("root", f.project);
    }, ["copy/late"], 0],
    [f => f.admit("root", "late", other, { scope: f.project }), [], 0],
  ],
  "a copy whose first conversation is forgotten": [
    [async f => { await f.capture("root", "m", text, { scope: f.project }); await f.importText("copy", "m", text); await f.page("copy", "m"); }, ["copy/m"], 1],
    [f => f.deleteConversation("root", f.project), [], 0],
  ],
  "a branch saves the same message": [
    [async f => { await f.capture("root", "m", text); await f.page("root", "m"); }, ["root/m"], 0],
    [f => f.capture("branch", "m", text), [], 0],
    [f => f.capture("branch", "n", other), [], 0],
  ],
  "the same conversation is saved in another namespace": [
    [async f => { await f.capture("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.admit("s", "m", text, { scope: f.project }), [], 0],
  ],
  "an imported conversation goes on": [
    [async f => { await f.importText("s", "m", text); await f.page("s", "m"); }, ["s/m"], 1],
    [f => f.capture("s", "n", other), ["s/m"], 0],
  ],
  "the first text of a conversation that was cited before": [
    [async f => { await f.cite("fact", text, "s", "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.capture("s", "n", other), [], 0],
  ],
  "a memory has three messages, and a branch saves one of them": [
    [async f => {
      for (const id of ["m", "n", "o"]) await f.capture("s", id, text, { memory: true });
      await f.page("s", "n");
    }, ["s/n"], 0],
    [f => f.admit("branch", "o", text), [], 0],
  ],
  "a turn repeats a known fact in a copy of a forgotten message": [
    [async f => {
      await f.capture("root", "m", text, { at: now }); await f.capture("copy", "n", other);
      await f.save("fact", text); await f.linked("note", "fact"); await f.save("ferry", "The ferry leaves at ten.");
    }, ["note"], 0],
    [async f => assert.equal(await f.correct("ferry", "The ferry leaves at noon."), "saved"), ["note"], 0],
    [f => f.capture("copy", "m", text, { memory: true }), [], 0],
  ],
  "a message that was cited before is saved": [
    [async f => { await f.cite("fact", text, "s", "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.capture("s", "m", text), [], 0],
  ],
  "a text is imported into a conversation that was cited before": [
    [async f => { await f.cite("fact", text, "s", "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.importText("s", "n", other), [], 1],
  ],
  "one ID with two texts": [
    [async f => { await f.archive("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.archive("s", "m", "The lantern belongs to Vera."), [], 0],
  ],
  "one ID with two texts, next to a forgotten sentence": [
    [async f => { await f.archive("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.archiveAll("s", { m: "The lantern belongs to Vera.", n: "The kettle is green." }), [], 0],
  ],
  "another text is imported for a saved message": [
    [async f => { await f.archive("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.importText("s", "m", "The lantern belongs to Vera."), [], 1],
  ],
  "a memory saved by hand is corrected": [
    [async f => { f.wait(day); await f.save("fact", text); await f.capture("s", "m", other, { at: now + day }); await f.page("s", "m"); }, ["s/m"], 0],
    [async f => assert.equal(await f.correct("fact", "The lantern belongs to Vera."), "saved"), [], 0],
  ],
  "a memory saved by hand comes up in a turn, and is corrected": [
    [async f => { await f.save("fact", text); await f.capture("s", "m", text, { memory: true }); await f.page("s", "m"); }, ["s/m"], 0],
    [async f => assert.equal(await f.correct("fact", "The lantern belongs to Vera."), "saved"), [], 0],
  ],
  "a memory from a turn is corrected": [
    [async f => { await f.capture("s", "m", text, { memory: true }); await f.page("s", "m"); }, ["s/m"], 0],
    [async f => assert.equal(await f.correct("s/m", "The lantern belongs to Vera."), "saved"), [], 0],
  ],
  "the pages that are linked to a corrected memory": [
    [async f => {
      f.wait(day);
      await f.save("fact", text); await f.linked("by hand", "fact");
      await f.capture("s", "m", other, { memory: true }); await f.linked("from a turn", "s/m");
    }, ["by hand", "from a turn"], 0],
    [async f => assert.equal(await f.correct("fact", "The lantern belongs to Vera."), "saved"), ["from a turn"], 0],
    [async f => assert.equal(await f.correct("s/m", "The harbour opens at ten."), "saved"), [], 0],
  ],
  "an earlier version of the program corrects a memory": [
    [async f => { await f.capture("s", "m", text, { memory: true }); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.asEarlierVersion(() => f.correct("s/m", "The lantern belongs to Vera.")), [], 1],
  ],
  "a memory that no turn wrote cites a saved message": [
    [async f => { await f.capture("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.cite("fact", "The market sells lanterns.", "s", "m"), [], 0],
  ],
  "a memory gets other words, with a saved message": [
    [async f => { await f.capture("s", "m", other); await f.page("s", "m"); await f.save("fact", text); }, ["s/m"], 0],
    [f => f.reword("fact", "The lantern belongs to Vera.", "s", "m"), [], 0],
  ],
  "a memory is saved again, with a saved message": [
    [async f => { await f.capture("s", "m", other); await f.page("s", "m"); await f.save("fact", text); }, ["s/m"], 0],
    [async f => assert.equal(await f.save("again", text, ["s", "m"]), "duplicate"), [], 0],
  ],
  "a memory with a page is saved again, with a message that is not there": [
    [async f => { await f.capture("s", "m", other); await f.save("fact", text); await f.linked("note", "fact"); }, ["note"], 0],
    [async f => assert.equal(await f.save("again", text, ["s", "gone"]), "duplicate"), [], 0],
  ],
};

/** @param {import("node:test").TestContext} t @param {typeof cases[string]} steps @param {Parameters<typeof open>[1]} [options] */
async function compare(t, steps, options) {
  const fast = await open(t, options), full = await open(t, { ...options, full: true });
  for (const f of [fast, full]) {
    await f.put({ id: "base", scope: f.personal, origin: "manual", sourceMessage: null });
    await f.save("kettle", "The kettle is green.");
    assert.equal(await f.forget("kettle"), "forgotten");
  }
  for (const [index, [step, left, checks]] of steps.entries()) {
    for (const f of [fast, full]) await step(f);
    const used = await fast.turn();
    assert(await full.turn() > 0, "the second store checks every vector on every turn");
    const kept = await fast.stored(), label = `step ${index + 1}`;
    assert.deepEqual(kept, await full.stored(), label);
    assert.deepEqual(kept, left, label);
    assert.equal(used > 0, checks > 0, label);
  }
}

for (const [name, steps] of Object.entries(cases)) test(name, t => compare(t, steps));

// The forgotten time window lies between the first messages and the time of the test.
const window = [now - 5 * day, now - 5 * day + 3_600_000];
/** @type {typeof cases} */
const movedCases = {
  "ordinary turns": cases["ordinary turns"],
  "a memory from a turn is forgotten": cases["a memory from a turn is forgotten"],
  "a message without a time": [
    [async f => { await f.archive("s", "m", text); await f.page("s", "m"); }, ["s/m"], 0],
    [f => f.admit("s", "n", other, { at: null }), [], 0],
  ],
  "a conversation goes on after a forgotten time window": [
    [async f => { await f.cite("fact", text, "s", "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.admit("s", "n", other, { at: now }), [], 0],
  ],
  "the first conversation of a copy goes on after a forgotten time window": [
    [async f => { await f.capture("root", "m", text); await f.importText("copy", "m", text); await f.page("copy", "m"); }, ["copy/m"], 1],
    [f => f.admit("root", "n", other, { at: now }), [], 0],
  ],
  "an import whose message is withheld": [
    [async f => { await f.cite("fact", text, "s", "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.importText("s", "n", other, { at: now, withheld: true }), [], 1],
  ],
  "a conversation under its two names": [
    [async f => { await f.cite("fact", text, `legacy-raw:${f.sessionHash("s")}`, "m"); await f.linked("note", "fact"); }, ["note"], 0],
    [f => f.capture("s", "n", other), ["note"], 0],
    [f => f.admit("s", "o", other, { at: now }), [], 0],
  ],
  "a conversation whose text is stored under its old name": [
    [async f => { await f.importText(`legacy-raw:${f.sessionHash("s")}`, "m", text); await f.page("s", "m"); }, ["s/m"], 1],
    [f => f.capture("s", "n", other), ["s/m"], 0],
    [f => f.admit("s", "o", other, { at: now }), [], 0],
  ],
};
for (const [name, steps] of Object.entries(movedCases)) test(`a store that was moved over: ${name}`, t => compare(t, steps, { moved: true, windows: [window] }));

/** A store with 19 pages and an unfinished check of them. A message has time for eight.
 * The page "first" is the first one to be checked, and "zebra" the last one. A text for conversation `t` or `u` hides them.
 * @param {import("node:test").TestContext} t @param {Parameters<typeof open>[1]} [options] */
async function openLong(t, options) {
  const f = await open(t, { ...options, slow: true });
  await f.archive("s", "m", other);
  for (let i = 0; i < 17; i++) await f.quote(`note ${String(i).padStart(2, "0")}`, "s", "m");
  await f.cite("one", text, "t", "m");
  await f.linked("first", "one");
  await f.cite("two", "The ferry leaves at ten.", "u", "m");
  await f.linked("zebra", "two");
  await f.save("kettle", "The kettle is green.");
  assert.equal(await f.forget("kettle"), "forgotten");
  assert.equal(await f.turn(), 0);
  await f.importText("elsewhere", "imported", other);
  const has = async id => (await f.stored()).includes(id);
  return { ...f, has };
}

test("a check of many pages goes on from turn to turn", async t => {
  const f = await openLong(t);
  await f.importText("u", "n", other);
  for (const [checks, left] of [[8, true], [8, true], [4, false], [0, false]]) {
    assert.equal(await f.turn(), checks);
    assert.equal(await f.has("zebra"), left);
  }
  assert.equal((await f.stored()).length, 18);
});

test("a check of many pages does another round after another import", async t => {
  const f = await openLong(t);
  assert.equal(await f.turn(), 8);
  await f.importText("t", "n", other);
  for (const [checks, left] of [[8, true], [8, false], [8, false], [8, false], [0, false]]) {
    assert.equal(await f.turn(), checks);
    assert.equal(await f.has("first"), left);
  }
});

test("a check of many pages gets to the last one, also when every turn asks for another round", async t => {
  const f = await openLong(t);
  await f.importText("u", "n", other);
  for (const [i, left] of [true, true, false].entries()) {
    await f.importText("elsewhere", `imported ${i}`, other);
    assert.equal(await f.turn(), 8);
    assert.equal(await f.has("zebra"), left);
  }
});

test("a check of many pages starts again when an earlier version of the program forgets", async t => {
  const f = await openLong(t);
  await f.save("fact", "The telescope is broken.");
  assert.equal(await f.turn(), 8);
  await f.asEarlierVersion(async () => assert.equal(await f.forget("fact"), "forgotten"));
  for (const checks of [8, 8, 4, 0]) assert.equal(await f.turn(), checks);
});

test("a check of many pages keeps its place when a turn repeats a forgotten sentence", async t => {
  const f = await openLong(t);
  assert.equal(await f.turn(), 8);
  assert.equal(await counted(t, () => f.capture("new", "said again", "The kettle is green.")), 8);
  assert.equal(await counted(t, () => f.archive("new", "said once more", "The kettle is green.")), 4);
  assert.equal(await f.turn(), 0);
});

/** The pages that each way of reading finds.
 * @param {Awaited<ReturnType<typeof open>>} f @param {string[]} ids */
async function readable({ storage, service, personal }, ids) {
  const readSet = { owner, namespaces: [null], accessGenerations: [1] };
  const query = { types: ["card"], intent: "current", query: "What the page is about" };
  const read = work => storage.uow.run(owner, { readOnly: true }, work), opened = [], got = [];
  for (const id of ids) {
    if ((await service.readCard(personal, id)).status === "found") opened.push(id);
    if (await read(tx => storage.documentCards.get(tx, personal, id))) got.push(id);
  }
  return {
    opened, got,
    listed: (await read(tx => storage.documentCards.list(tx, personal))).map(card => card.id),
    near: (await read(tx => storage.contextRead.cardVector(tx, readSet, vector, "model", 100, {}))).rows.map(({ ref }) => ref.id),
    found: (await service.findCandidates(readSet, { ...query, limit: 20 })).items.map(({ ref }) => ref.id),
    assembled: (await service.readContext(readSet, { ...query, budget: { maxItems: 20 } })).assembly.items.map(({ ref }) => ref.id),
  };
}

/** A program was killed during a check of 19 pages. It had checked eight of them for the message before.
 * An earlier version had corrected the memory of the page "zebra", and left the page's vector for the check.
 * @param {import("node:test").TestContext} t */
async function openKilled(t) {
  const f = await open(t, { slow: true });
  await f.archive("s", "m", other);
  for (let i = 0; i < 17; i++) await f.quote(`note ${String(i).padStart(2, "0")}`, "s", "m");
  await f.capture("t", "m", text, { memory: true });
  await f.quote("zebra", "t", "m");
  await f.capture("u", "m", "The ferry leaves at ten.", { memory: true });
  await f.quote("ferry", "u", "m");
  const pages = await f.stored();
  /** Every way of reading finds every page except these. */
  async function hidden(...names) {
    for (const [way, ids] of Object.entries(await f.unhurried(() => readable(f, pages)))) {
      assert.deepEqual(ids.sort(), pages.filter(id => !names.includes(id)), way);
    }
  }
  await hidden();
  await f.asEarlierVersion(async () => assert.equal(await f.correct("t/m", "The lantern belongs to Vera."), "saved"));
  // The program saves one message, and is killed while it checks the fourth page for the next one.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openSqliteAdapter } from ${JSON.stringify(new URL("../src/adapter.mjs", import.meta.url).href)};
    let looks = 0;
    const store = await openSqliteAdapter(process.argv[1], { capabilities: { contextRead: true, documentCards: true }, monotonicMs() {
      if (++looks === 13) process.kill(process.pid, "SIGKILL");
      return looks * 12.5;
    } });
    for (const id of ["saved", "lost"]) await store.uow.run("owner", { pauseLock: true }, tx => store.raw.recordLineage(tx,
      { scope: { owner: "owner", namespace: null }, client: "claude-code", sessionId: "elsewhere", eventId: id, payloadDigest: "0".repeat(64) },
      [{ id, role: "user", content: "Nothing of note.", occurredAtMs: null }]));
  `, f.path], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  return { ...f, hidden, has: async id => (await f.stored()).includes(id) };
}

test("a program is killed during a check of many pages, and the next turn goes on with it", async t => {
  const f = await openKilled(t);
  for (const [checks, left] of [[8, true], [4, false], [0, false]]) {
    await f.hidden("zebra");
    assert.equal(await f.turn(), checks);
    assert.equal(await f.has("zebra"), left);
  }
});

test("a program is killed during a check of many pages, and a forget checks all of them", async t => {
  const f = await openKilled(t);
  assert.equal(await f.has("zebra"), true);
  assert.equal(await f.forget("u/m"), "forgotten");
  await f.hidden("ferry", "zebra");
  assert.equal(await f.has("zebra"), false);
  assert.equal(await f.turn(), 0);
});

test("a turn erases the vectors of the pages that it hides before a long check ends", async t => {
  const f = await openLong(t, { moved: true, windows: [window] });
  // The two names of one conversation.
  const names = ["v", `legacy-raw:${f.sessionHash("v")}`];
  await f.importText(names[1], "orchard", "The orchard is closed.");
  await f.quote("zoo", names[0], "orchard");
  await f.quote("zoom", names[1], "orchard");
  await f.archive("root", "lantern", text);
  await f.deleteConversation("root");
  await f.archive("copy", "lantern", text);
  await f.quote("zulu", "copy", "lantern");
  await f.importText("elsewhere", "imported again", other);
  const has = async () => [await f.has("zulu"), await f.has("zoo"), await f.has("zoom")];
  assert.deepEqual(await has(), [true, true, true]);
  await f.admit("root", "lantern", text);
  assert.deepEqual(await has(), [false, true, true]);
  await f.importText("elsewhere", "imported once more", other);
  await f.admit("v", "n", other, { at: now });
  assert.deepEqual(await has(), [false, false, false]);
});

test("a message that hides many pages erases their vectors in several turns", async t => {
  const f = await open(t, { slow: true });
  await f.archive("root", "lantern", text);
  await f.archive("copy", "lantern", text);
  for (let i = 0; i < 19; i++) await f.quote(`note ${i}`, "copy", "lantern");
  await f.deleteConversation("root");
  assert.equal(await f.turn(), 0);
  assert.equal((await f.stored()).length, 19);
  await f.admit("root", "lantern", text);
  for (const left of [11, 3, 0]) {
    assert.equal((await f.stored()).length, left);
    assert.equal(await f.turn(), 0);
  }
});

const listed = (from, count) => Array.from({ length: count }, (_, i) => ({ namespace_key: "null", card_id: `gone ${from + i}` }));

test("a check of many pages goes on while every turn lists others", async t => {
  const f = await openLong(t);
  await f.importText("u", "n", other);
  assert.equal(await f.turn(), 8);
  for (const [i, [checks, left]] of [[8, true], [4, false], [0, false]].entries()) {
    await f.access(db => recheckCardVectors(db, owner, () => listed(i * 20, 20)));
    assert.equal(await f.turn(), checks);
    assert.equal(await f.has("zebra"), left);
  }
});

test("a check of many pages comes back to the pages that a later memory hides", async t => {
  const f = await openLong(t);
  assert.equal(await f.turn(), 8);
  assert.equal((await f.stored()).length, 19);
  await f.cite("late", "The market sells lanterns.", "s", "m");
  for (let i = 0; i < 3; i++) await f.turn();
  assert.deepEqual(await f.stored(), ["first", "zebra"]);
});

test("a long list becomes a check of all pages", async t => {
  const f = await openLong(t);
  for (const checks of [8, 8, 4, 0]) assert.equal(await f.turn(), checks);
  await f.access(db => recheckCardVectors(db, owner, () => listed(0, 200)));
  await f.access(db => recheckCardVectors(db, owner, () => listed(100, 156)));
  assert.equal(await f.turn(), 0);
  await f.access(db => recheckCardVectors(db, owner, () => listed(300, 257)));
  for (const checks of [8, 8, 4, 0]) assert.equal(await f.turn(), checks);
});

// The files that decide whether a stored page is hidden, and the start of their SHA-256.
const rules = {
  "adapter-sqlite/src/document-card-visibility": "89c664807b0f",
  "adapter-sqlite/src/migrate/raw-privacy": "01f86bbfd1e6",
  "adapter-sqlite/src/placement-visibility": "ab6a4323075f",
  "adapter-sqlite/src/raw-facts": "7782f86bfa5b",
  "adapter-sqlite/src/raw-lineage": "1e13913ec63d",
  "adapter-sqlite/src/receipt-identity": "3176801b813f",
  "adapter-sqlite/src/receipt-read-safety": "72787fa71858",
  "adapter-sqlite/src/suppressions": "9c1d491a6031",
  "core/src/privacy/fact-match": "ec9dcb0ec6dd",
  "core/src/privacy/fingerprint": "2c18d4cccae2",
  "core/src/privacy/legacy-passages": "fd46c90bf0aa",
  "core/src/privacy/text": "79818854cee6",
  "core/src/privacy/withholds": "3994c6651f8f",
};
test("the check mark stands for the current rules", () => {
  const current = Object.fromEntries(Object.keys(rules).map(name => [name,
    sha256(readFileSync(new URL(`../../${name}.mjs`, import.meta.url), "utf8").replace(/\r\n?/gu, "\n")).slice(0, 12)]));
  assert.deepEqual(current, rules, "A hiding rule changed. If a page that was visible can now be hidden, raise the version in " +
    "vectorCheckKey (document-card-rows.mjs), so that every store checks its vectors once more. Then update the value here.");
});

/** The statements that the work runs, in order.
 * @param {() => Promise<unknown>} work */
async function statements(work) {
  /** @type {string[]} */
  const sql = ran = [];
  try { await work(); } finally { ran = undefined; }
  return sql;
}

const fullCheck = /FROM cairn_document_card_vectors v WHERE v\.owner_id = \?/u;
/** Changes other than those of the check, which erases vectors and writes its mark. */
const changes = sql => /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/u.test(sql) && !/cairn_document_card_vectors|cairn_context_raw_checkpoints/u.test(sql);
/** Each write runs one check: [write, the pages that still have a vector after it, the change that shows something again].
 * The check comes after the last change, or before the change that shows something again.
 * @type {Record<string, [(f: Awaited<ReturnType<typeof open>>) => Promise<unknown>, string[], RegExp?]>} */
const hidingWrites = {
  "a memory from a turn is forgotten": [f => f.forget("s/m"), ["fact", "t/n"]],
  "a memory saved by hand is forgotten": [f => f.forget("fact"), ["page of s/m", "s/m", "t/n"]],
  "a memory from a turn is corrected": [f => f.correct("s/m", "The lantern belongs to Vera."), ["fact", "t/n"]],
  "a memory saved by hand is corrected": [f => f.correct("fact", "The ferry leaves at noon."), ["page of s/m", "s/m", "t/n"],
    /^UPDATE cairn_memories SET revision = \?, updated_at_us = \?, text_hash = \?/u],
  "a conversation is deleted": [f => f.deleteConversation("s"), ["fact", "t/n"]],
  "a memory is forgotten, and an older one comes back": [f => f.forget("newer"), ["fact", "page of s/m", "t/n"],
    /^UPDATE cairn_memories SET historical = 0/u],
};
for (const [name, [work, left, shows]] of Object.entries(hidingWrites)) test(`one check in a write: ${name}`, async t => {
  const f = await open(t);
  await f.save("fact", "The ferry leaves at ten.");
  await f.linked("fact", "fact");
  f.wait(day);
  await f.capture("s", "m", text, { memory: true });
  await f.page("s", "m");
  await f.linked("page of s/m", "s/m");
  await f.capture("t", "n", other, { memory: true });
  await f.page("t", "n");
  if (name.endsWith("comes back")) {
    await f.save("newer", "Vera repairs old boats.");
    await f.supersede("s/m", "newer");
  }
  const run = await statements(() => work(f));
  const checks = run.flatMap((sql, i) => fullCheck.test(sql) ? [i] : []);
  assert.equal(checks.length, 1);
  assert(run.slice(0, checks[0]).some(changes));
  const after = run.slice(checks[0]).filter(changes);
  if (shows) assert(after.some(sql => shows.test(sql)));
  else assert.deepEqual(after, []);
  assert.deepEqual(await f.stored(), left);
});

test("one check in a write: a text is forgotten in each of two namespaces", async t => {
  const f = await open(t);
  for (const scope of [f.personal, f.project]) for (const [name, body] of Object.entries({ lantern: text, harbour: other })) {
    await f.put({ id: scope === f.project ? `project:${name}` : name, scope, origin: "manual", sourceMessage: null, body });
  }
  const facts = await Promise.all([[f.personal, text], [f.project, other]].map(async ([scope, content], i) => ({
    ...scope, actionId: `action-${i}`, kind: "text", origin: "forget", mode: "exact", text: { digests: await allDigests(content), keyId: null } })));
  const run = await statements(() => f.storage.uow.run(owner, { pauseLock: true }, async tx => {
    for (const fact of facts) await f.storage.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
  }));
  assert.equal(run.filter(sql => fullCheck.test(sql)).length, 1);
  assert.deepEqual(await f.stored(), ["harbour", "project:lantern"]);
});

/** Forgets a text. @param {Awaited<ReturnType<typeof open>>} f @param {import("@cairn-ink/core/ports").Tx} tx @param {string} content */
async function forgetText({ storage, personal }, tx, content) {
  const fact = { ...personal, actionId: `forget ${content}`, kind: "text", origin: "forget", mode: "exact",
    text: { digests: await allDigests(content), keyId: null } };
  await storage.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
}
/** Whether the write itself still finds a stored vector. @param {Awaited<ReturnType<typeof open>>} f @param {import("@cairn-ink/core/ports").Tx} tx */
const findsVector = ({ storage, personal }, tx) => storage.contextRead.cardVectorsStored(tx,
  { owner, namespaces: [personal.namespace], accessGenerations: [1] }, {});

test("a write that looks at the stored vectors checks them first, and once more after its next forget", async t => {
  const f = await open(t);
  const page = (id, body) => ({ id, scope: f.personal, origin: "manual", sourceMessage: null, body });
  await f.put(page("lantern", text));
  const run = await statements(() => f.storage.uow.run(owner, { pauseLock: true }, async tx => {
    await forgetText(f, tx, text);
    assert.equal(await findsVector(f, tx), false);
    await f.storage.documentCards.put(tx, f.personal, { title: "Notes", contentHash: "hash-harbour", date: null, sourceMemories: [],
      sentences: [], stale: [], ...page("harbour", other) }, { model: "model", vector });
    assert.equal(await findsVector(f, tx), true);
    await forgetText(f, tx, other);
  }));
  assert.equal(run.filter(sql => fullCheck.test(sql)).length, 2);
  assert.deepEqual(await f.stored(), []);
});

test("a write whose check fails is rolled back, also when only a look at the vectors saw the failure", async t => {
  const f = await open(t);
  await f.put({ id: "lantern", scope: f.personal, origin: "manual", sourceMessage: null, body: text });
  await f.access(db => db.prepare(`CREATE TRIGGER stuck BEFORE DELETE ON cairn_document_card_vectors
    BEGIN SELECT RAISE(ABORT, 'stuck'); END`).run());
  await assert.rejects(f.storage.uow.run(owner, { pauseLock: true }, async tx => {
    await forgetText(f, tx, text);
    await assert.rejects(findsVector(f, tx));
  }));
  assert.equal(await f.access(db => db.prepare("SELECT count(*) AS facts FROM cairn_suppression_facts").get()?.facts), 0);
  assert.deepEqual(await f.stored(), ["lantern"]);
});

test("a write that fails leaves no check to the next one", async t => {
  const f = await open(t);
  await f.archive("s", "m", text);
  await f.page("s", "m");
  await f.save("kettle", "The kettle is green.");
  assert.equal(await f.forget("kettle"), "forgotten");
  await assert.rejects(f.storage.uow.run(owner, { pauseLock: true }, async tx => {
    await f.storage.raw.deleteConversation(tx, f.personal, { client, sessionId: "s" });
    throw new Error("stopped");
  }), /stopped/u);
  assert.equal(await f.turn(), 0);
  assert.deepEqual(await f.stored(), ["s/m"]);
});

test("a refusal that outlives its rollback erases the vectors", async t => {
  const f = await open(t, { moved: true, windows: [window] });
  await f.capture("s", "m", text);
  await f.page("s", "m");
  await f.capture("t", "n", other);
  await f.page("t", "n");
  await assert.rejects(f.capture("s", "o", other, { at: now }), { code: "lineage_fenced" });
  assert.deepEqual(await f.stored(), ["t/n"]);
});

/** @param {number} seed @returns {(n: number) => number} a repeatable random number below n */
function numbers(seed) {
  return n => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return (seed >>> 8) % n;
  };
}

const nouns = ["lantern", "harbour"];
/** One random step, as a function that both stores run.
 * @param {ReturnType<typeof numbers>} pick @param {string[]} names the memories that exist */
function randomStep(pick, names) {
  const session = ["root", "branch", "copy"][pick(3)], other = ["root", "branch", "copy"][pick(3)];
  const noun = nouns[pick(nouns.length)], content = `The ${noun} is kept near the old market.`;
  // Another message with the same words gives a memory another receipt.
  const id = [noun, noun, `${noun} again`][pick(3)];
  const scoped = pick(6) === 0, at = [early, early, early, now, null][pick(5)], name = names[pick(names.length || 1)];
  const pause = [0, 0, 1, 40, 90][pick(5)] * 60_000;
  const scope = f => scoped ? f.project : f.personal;
  /** @type {Array<[string, (f: Awaited<ReturnType<typeof open>>) => Promise<unknown>]>} */
  const steps = [
    ["turn", f => f.capture(session, id, content, { scope: scope(f), at })],
    ["turn with a memory", f => f.capture(session, id, content, { scope: scope(f), at, memory: true })],
    ["turn with a memory", f => f.capture(session, id, content, { scope: scope(f), at, memory: true })],
    ["admission", f => f.admit(session, id, content, { scope: scope(f), at })],
    ["admission", f => f.admit(session, id, content, { scope: scope(f), at })],
    ["text", f => f.archive(session, id, content, { scope: scope(f), at })],
    ["another text", f => f.archive(session, id, `Nobody keeps the ${noun}.`, { scope: scope(f), at })],
    ["import", f => f.importText(session, id, content, { scope: scope(f), at })],
    ["page", f => f.page(session, id, scope(f))],
    ["page", f => f.page(session, id, scope(f))],
    ["quote", f => f.quote(`quote of ${session}/${id}`, session, id, scope(f))],
    ["save by hand", f => f.save(`hand ${noun}`, content)],
    ["citation", f => f.cite(`cited ${session}/${id}`, `${content} So ${session} says.`, session, id, at ?? early)],
    ["conversation deleted", f => f.deleteConversation(other, scope(f))],
    ...(name === undefined ? [] : /** @type {typeof steps} */ ([
      ["linked page", f => f.linked(`page of ${name}`, name)],
      ["linked page", f => f.linked(`page of ${name}`, name)],
      ["forget", f => f.forget(name)],
      ["correction", f => f.correct(name, `The ${noun} was moved to the attic.`)],
    ])),
  ];
  const [kind, run] = steps[pick(steps.length)];
  return { label: `${kind}: ${session}/${id}${scoped ? " in the project" : ""}${name ? `, ${name}` : ""}`,
    run: (/** @type {Awaited<ReturnType<typeof open>>} */ f) => { f.wait(pause); return run(f); } };
}

/** @param {() => Promise<unknown>} work */
async function outcome(work) {
  try {
    const value = await work();
    return typeof value === "string" ? value : "done";
  } catch (error) {
    if (typeof error?.code !== "string" || error.code.startsWith("ERR_")) throw error;
    return error.code;
  }
}

for (const moved of [false, true]) for (const seed of [6, 8]) {
  test(`random steps ${seed}${moved ? " on a store that was moved over" : ""}`, async t => {
    const options = moved ? { moved, windows: [window] } : {};
    const fast = await open(t, options), full = await open(t, { ...options, full: true }), pick = numbers(seed);
    const log = [];
    for (let i = 0; i < 30; i++) {
      const { label, run } = randomStep(pick, [...fast.memories.keys()]);
      const results = [];
      for (const f of [fast, full]) results.push(await outcome(() => run(f)));
      log.push(`${label} -> ${results[0]}`);
      assert.equal(results[0], results[1], log.join("\n"));
      for (const f of [fast, full]) await f.turn();
      assert.deepEqual(await fast.stored(), await full.stored(), log.join("\n"));
    }
  });
}
