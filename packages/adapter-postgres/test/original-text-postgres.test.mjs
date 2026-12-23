import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";
import { ORIGINAL_TEXT_CASES } from "@cairn-ink/conformance/original-text";
import { CoreError } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A message, a card and a capture that is still waiting keep their text as it was written in columns of their own.
// The database empties those columns with the converted text, because an older version does not know them.
const dbTest = { ...migrationDbTest, timeout: 120_000 };
const cleanups = [];
let pool, uow, migrations, tables;
before(async () => {
  if (migrationDbTest.skip) return;
  const database = await migrationDatabase({ after: fn => cleanups.push(fn) });
  ({ pool, migrations } = database);
  tables = (await pool.query(`SELECT table_name AS name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'user_id' ORDER BY table_name`)).rows.map(({ name }) => name);
  assert.ok(tables.length > 20);
  await pool.query("ALTER TABLE suppressions ADD COLUMN subject_kind text");
  uow = pg.createPostgresUnitOfWork(database.source);
});
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

const ownerRows = async (table, owner, database = pool) =>
  (await database.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE user_id = $1`, [owner])).rows.map(({ row }) => row);

async function open(database = pool, unitOfWork = uow) {
  const lineageSecret = randomUUID();
  const { owner, storage, key, sessionKey } = await raceFixture(database, unitOfWork, true,
    { keepSiblingMemories: true, originalText: true, lineageSecret });
  // The same store in a version of the software that does not know the columns.
  const options = { lineageSecret, nearDuplicate: false, keepSiblingMemories: true, fingerprintKeys: () => [key], hashSessionKey: sessionKey };
  const archive = { ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(archive);
  const older = { ...storage, sessionLineage, raw: { ...raw, ...pg.createPostgresRawReads(options) },
    capture: pg.createPostgresCapturePorts(archive), documentCards: pg.createPostgresDocumentCardStore({ ...options, sessionKey }) };
  return {
    owner, database, older, storage: { ...storage, capabilities: { ...storage.capabilities, originalText: true } },
    rawTexts: async () => (await ownerRows("raw_messages", owner, database)).map(({ session_id, message_id, content, written }) =>
      [session_id, message_id, content, written]),
    everything: async () => JSON.stringify(await Promise.all(tables.map(table => ownerRows(table, owner)))),
  };
}

for (const { title, run } of ORIGINAL_TEXT_CASES) test(`Postgres original text: ${title}`, dbTest, () => run(open));

const client = "test-client";
const author = { kind: "mcp", client: null, sessionId: null };
const said = (id, content) => ({ id, role: "user", content, occurredAtMs: 1_000 });
const converted = text => text.normalize("NFKC");
const seats = "一桌坐 ８ 人，共 ② 桌！", rent = "房租是每坪 ３ 千，含水電。";
const cardTitle = "場地（２０ m²）";
const cardText = [cardTitle, "", ...Array.from({ length: 18 }, (_, n) => `- 第 ${n + 1} 項：檢查 ① 號門，燈開 ½ 就好。`)].join("\n");

function vector(text) {
  const values = new Float32Array(1536);
  values[[...text].reduce((sum, character) => (sum * 31 + character.codePointAt(0)) % values.length, 7)] = 1;
  return values;
}

/** The service on one version of the software. It makes one memory of each short message, after the first `failures` calls. */
function versionOf({ owner, database }, storage, failures = 0) {
  const scope = { owner, namespace: null };
  const service = createMemoryService({
    storage, config: { documentCards: { enabled: true } }, clock: assemblyClock(), gate: { async assertOpen() {} },
    tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call(_, { input }) {
      if (failures-- > 0) throw new CoreError("provider_error");
      return { items: input.messages.filter(({ content }) => content.length < 100).map(({ index, content }) =>
        ({ kind: "fact", content, confidence: 0.9, sourceIndices: [index] })) };
    } },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(vector) },
  });
  const memory = async text => (await ownerRows("memories", owner, database)).find(row => row.text === converted(text));
  const admit = async (sessionId, ...messages) => {
    const event = { client, sessionId, eventId: randomUUID() };
    assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
    return event;
  };
  return {
    scope, service, memory, admit,
    async say(sessionId, ...messages) {
      const event = await admit(sessionId, ...messages);
      assert.equal((await service.runCapture(scope, event)).status, "done");
      return event;
    },
    forget: async text => assert.equal((await service.forget(scope, (await memory(text)).id, author)).status, "forgotten"),
  };
}

const waiting = async ({ owner }, { eventId }) => (await ownerRows("capture_events", owner)).find(row => row.event_id === eventId);

test("an older version that forgets, replaces or corrects empties the texts as they were written", dbTest, async () => {
  const store = await open();
  const newer = versionOf(store, store.storage), older = versionOf(store, store.older);
  await newer.say("talk", said("seats", seats), said("rent", rent));
  await newer.say("notes", said("card", cardText));
  const queued = await newer.admit("later", said("rent-later", rent), said("seats-later", seats));
  assert.deepEqual((await store.rawTexts()).filter(([session]) => session === "talk").map(([, , , written]) => written).sort(), [seats, rent].sort());
  assert.deepEqual((await waiting(store, queued)).written, [rent, seats]);
  const [card] = await ownerRows("document_cards", store.owner);
  assert.deepEqual([card.title, card.written_title, card.body, card.written_body], [converted(cardTitle), cardTitle, converted(cardText), cardText]);

  // The older version forgets one of the two sentences. Only the other one is left, in every column.
  await older.forget(seats);
  const spellings = [seats, converted(seats)].map(text => JSON.stringify(text).slice(1, -1));
  const left = await store.everything();
  for (const text of spellings) assert.equal(left.includes(text), false, text);
  assert.deepEqual((await waiting(store, queued)).written, null);
  assert.deepEqual((await store.rawTexts()).filter(([, id]) => id === "seats" || id === "seats-later"), []);

  // A capture that the newer version admitted is finished by the older one.
  assert.equal((await older.service.runCapture(older.scope, queued)).status, "done");
  assert.deepEqual((await store.rawTexts()).filter(([session]) => session === "later"), [["later", "rent-later", converted(rent), null]]);

  // It replaces the card, and then deletes it.
  const write = run => uow.run(store.owner, { pauseLock: true }, run);
  const { documentCards } = store.older;
  const { amendments: _amendments, ...stored } = await write(tx => documentCards.get(tx, older.scope, card.id));
  assert.equal(Object.hasOwn(stored, "original"), false);
  await write(tx => documentCards.put(tx, older.scope, { ...stored, body: `${stored.body}\nDone.`, contentHash: "sha256:next" }));
  const columns = async () => (await ownerRows("document_cards", store.owner)).map(row => [row.written_title, row.written_body]);
  assert.deepEqual(await columns(), [[cardTitle, null]], "The title did not change");
  await write(tx => documentCards.hideWhere(tx, older.scope, { session: { client, sessionId: "notes" } }, "forgotten", { purge: true }));
  assert.deepEqual(await columns(), [[null, null]]);

  // It corrects a memory and forgets another one. A later version will write this column.
  const other = "花店改到 ９ 點開。";
  await older.say("shop", said("shop", other));
  const setWritten = text => pool.query("UPDATE memories SET written_text = $3 WHERE user_id = $1 AND text = $2 RETURNING id", [store.owner, converted(text), text]);
  const { rows: [{ id }] } = await setWritten(rent);
  await setWritten(other);
  assert.equal((await older.memory(rent)).written_text, rent);
  assert.equal((await older.service.correct(older.scope, id, (await older.memory(rent)).revision, "The rent went up.", author)).status, "saved");
  await older.forget(other);
  assert.deepEqual((await ownerRows("memories", store.owner)).map(row => row.written_text).filter(text => text !== null), []);
});

test("the database keeps a text as it was written only while the stored text stays the same", dbTest, async () => {
  const store = await open();
  const newer = versionOf(store, store.storage);
  const { owner } = store;
  await newer.say("talk", said("seats", seats));
  await newer.say("notes", said("card", cardText));
  await pool.query("UPDATE memories SET written_text = $2 WHERE user_id = $1", [owner, seats]);
  // [table, columns of the text and of the text as it was written, another column, a filter]
  const columns = [["raw_messages", "content", "written", "role = role", `AND message_id = 'seats'`],
    ["document_cards", "title", "written_title", "stale = stale", ""], ["document_cards", "body", "written_body", "stale = stale", ""],
    ["memories", "text", "written_text", "revision = revision + 1", ""]];
  for (const [table, text, written, other, filter] of columns) {
    const change = async set => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`UPDATE ${table} SET ${set} WHERE user_id = $1 ${filter}`, [owner]);
        return (await client.query(`SELECT ${written} AS written, ${text} AS text FROM ${table} WHERE user_id = $1 ${filter}`, [owner])).rows;
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    const [before] = await change(other);
    assert.ok(before.written && before.written !== before.text && converted(before.written) === before.text, `${table}.${written} is kept`);
    assert.deepEqual(await change(`${text} = ${text}`), [before], `${table}.${text} is written again as it is`);
    assert.deepEqual(await change(`${text} = 'x'`), [{ written: null, text: "x" }], `${table}.${text} changes`);
    assert.deepEqual(await change(`${text} = ''`), [{ written: null, text: "" }], `${table}.${text} is emptied`);
    assert.deepEqual(await change(`${text} = '2', ${written} = '②'`), [{ written: "②", text: "2" }], `${table}: both change together`);
    assert.deepEqual(await change(`${written} = NULL`), [{ written: null, text: before.text }], `${table}.${written} alone can be emptied`);
  }
  const [title] = columns.slice(1, 2);
  await pool.query(`UPDATE document_cards SET ${title[1]} = 'x' WHERE user_id = $1`, [owner]);
  assert.deepEqual((await ownerRows("document_cards", owner)).map(row => [row.written_title, row.written_body]), [[null, cardText]], "The two texts of a card are kept apart");
});

test("a waiting capture keeps the texts as they were written until its messages change or it completes", dbTest, async () => {
  const store = await open();
  const newer = versionOf(store, store.storage);
  const { owner } = store;
  // An identifier that jsonb cannot hold makes the whole request one JSON string.
  for (const [id, kind] of [["seats", "object"], ["seats\u0000", "string"]]) {
    const event = await newer.admit("later", said(id, seats), said("plain", "A plain sentence."));
    const row = await waiting(store, event);
    assert.deepEqual([typeof row.raw_request, row.written], [kind, [seats, null]]);
    const request = kind === "string" ? JSON.parse(row.raw_request) : row.raw_request;
    const change = async (set, value) => {
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const { rows } = await connection.query(`UPDATE capture_events SET ${set} WHERE user_id = $1 AND event_id = $2 RETURNING written`,
          [owner, event.eventId, ...(value === undefined ? [] : [JSON.stringify(kind === "string" ? JSON.stringify(value) : value)])]);
        return rows[0].written;
      } finally {
        await connection.query("ROLLBACK");
        connection.release();
      }
    };
    const [first, second] = request.messages;
    const kept = [seats, null];
    assert.deepEqual(await change("raw_request = raw_request"), kept, "Nothing changes");
    assert.deepEqual(await change("raw_request = $3::jsonb", request), kept, "The same request is written again");
    if (kind === "object") assert.deepEqual(await change("raw_request = $3::jsonb", { ...request, title: "Dinner", receipt: { id: 1 } }), kept, "A title joins it");
    assert.equal(await change("raw_request = $3::jsonb", { ...request, messages: [{ ...first, content: "" }, second] }), null, "A message is emptied");
    assert.equal(await change("raw_request = $3::jsonb", { ...request, messages: [first] }), null, "A message is removed");
    assert.equal(await change("raw_request = '{}'::jsonb"), null, "The request is emptied");
    assert.deepEqual(await change("status = 'queued', core_failure_code = 'model_failed'"), kept, "A failed capture can run again");
    assert.equal(await change("status = 'completed'"), null, "The capture completes");
    assert.equal(await change(`status = 'completed', written = '["x"]'::jsonb`), null, "A completed capture cannot take any");
    assert.deepEqual((await uow.run(owner, { readOnly: true }, tx => store.storage.capture.load(tx, { scope: newer.scope, ...event }))).messages
      .map(message => [message.id, message.content, message.original ?? null]), [[id, converted(seats), seats], ["plain", "A plain sentence.", null]]);
  }
});

test("a capture that runs again after a failure still archives the texts as they were written", dbTest, async () => {
  const store = await open(), { service, scope, admit } = versionOf(store, store.storage, 1);
  const event = await admit("talk", said("seats", seats));
  assert.notEqual((await service.runCapture(scope, event)).status, "done");
  assert.deepEqual((await waiting(store, event)).written, [seats]);
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.deepEqual([await store.rawTexts(), (await waiting(store, event)).written], [[["talk", "seats", converted(seats), seats]], null]);
});

test("a text that does not convert to the stored one is never read", dbTest, async () => {
  const store = await open(), { scope, say, admit } = versionOf(store, store.storage);
  const { owner, storage } = store;
  await say("notes", said("card", cardText));
  const event = await admit("later", said("seats", seats), said("rent", rent));
  const read = run => uow.run(owner, { readOnly: true }, run);
  const [{ id }] = await ownerRows("document_cards", owner);
  const originals = async () => [(await read(tx => storage.documentCards.get(tx, scope, id))).original,
    ...(await read(tx => storage.capture.load(tx, { scope, ...event }))).messages.map(message => message.original)];
  assert.deepEqual(await originals(), [{ title: cardTitle, body: cardText }, seats, rent]);
  // The database accepts these, because the stored texts do not change.
  await pool.query("UPDATE document_cards SET written_title = '別的場地', written_body = '別的字' WHERE user_id = $1", [owner]);
  await pool.query("UPDATE capture_events SET written = $3::jsonb WHERE user_id = $1 AND event_id = $2", [owner, event.eventId, JSON.stringify([rent, rent])]);
  assert.deepEqual(await originals(), [undefined, undefined, rent]);
});

test("without the option, this version also runs on a database that does not have the columns yet", dbTest, async t => {
  const { pool: earlier, source, migrations: all } = await migrationDatabase(t, { migrate: false });
  await pg.applyMigrations(source, all.filter(({ id }) => id < "0037"));
  await earlier.query("ALTER TABLE suppressions ADD COLUMN subject_kind text");
  const store = await open(earlier, pg.createPostgresUnitOfWork(source));
  const { service, scope, say, admit, forget } = versionOf(store, store.older);
  await say("talk", said("seats", seats));
  await say("notes", said("card", cardText), said("rent", rent));
  const event = await admit("later", said("again", seats), said("rent-later", rent));
  await forget(seats);
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.equal((await service.importRawMessages(scope, [{ client: "archive", sessionId: "old", messages: [said("old", rent)] }])).imported, 1);
  assert.deepEqual((await store.rawTexts()).map(([session, id, content, written]) => [session, id, content, written]).sort(), [
    ["later", "rent-later", converted(rent), undefined], ["notes", "card", converted(cardText), undefined],
    ["notes", "rent", converted(rent), undefined], ["old", "old", converted(rent), undefined]]);
  assert.deepEqual((await ownerRows("document_cards", store.owner, earlier)).map(row => [row.body, Object.hasOwn(row, "written_body")]),
    [[converted(cardText), false]]);
});

test("no write of this version touches the column that a later version will fill", dbTest, async () => {
  const store = await open();
  const { service, scope, memory, say, admit, forget } = versionOf(store, store.storage);
  const { owner } = store;
  await say("talk", said("seats", seats), said("rent", rent));
  await say("copy", said("seats", seats), said("rent", rent), said("card", cardText));
  const saved = await service.save(scope, "會議改到 ４ 點。", author);
  assert.equal(saved.status, "saved");
  const corrected = await service.correct(scope, saved.item.id, saved.item.revision, "會議改到 ５ 點！", author);
  assert.equal(corrected.status, "saved");
  await service.importMemories(scope, [{ text: "週五買 ② 袋土。", kind: "fact", createdAtMs: 5 }], author);
  await service.importRawMessages(scope, [{ client: "archive", sessionId: "old", messages: [said("old", rent)] }]);
  await admit("later", said("later", "明天 ６ 點起床。"));
  await forget(seats);
  await service.save(scope, (await memory(rent)).text, author);
  const rows = await ownerRows("memories", owner);
  assert.ok(rows.length >= 3 && rows.every(row => Object.hasOwn(row, "written_text") && row.written_text === null));
  for (const directory of ["../src/", "../../core/src/"]) {
    const names = (await readdir(new URL(directory, import.meta.url), { recursive: true })).filter(name => /\.(?:mjs|mts|ts)$/u.test(name));
    assert.ok(names.length > 20);
    for (const name of names) {
      assert.equal((await readFile(new URL(name, new URL(directory, import.meta.url)), "utf8")).includes("written_text"), false, name);
    }
  }
});

test("the migrations can run again and leave stored rows as they are", dbTest, async () => {
  const store = await open();
  const newer = versionOf(store, store.storage);
  await newer.say("talk", said("seats", seats), said("plain", "A plain sentence."));
  await newer.say("notes", said("card", cardText));
  await newer.admit("later", said("rent", rent));
  const before = await store.everything();
  const added = migrations.filter(({ id }) => /^00(?:37|38|39|40)_/u.test(id));
  assert.equal(added.length, 4);
  for (const { id, sql } of added) {
    // The first line lets the runner try again for a lock instead of waiting in front of the readers.
    assert.equal(sql.split("\n")[0], "-- migrate: retry-lock", id);
    await pool.query(sql);
  }
  assert.equal(await store.everything(), before);
  const { rows } = await pool.query(`SELECT c.relname AS table, t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgname LIKE '%written' ORDER BY t.tgname`);
  assert.deepEqual(rows.map(({ table, name }) => `${table}: ${name}`), [
    "capture_events: capture_events_clear_completed_written", "capture_events: capture_events_clear_stale_written",
    "document_cards: document_cards_clear_stale_written", "memories: memories_clear_stale_written", "raw_messages: raw_messages_clear_stale_written",
  ]);
});
