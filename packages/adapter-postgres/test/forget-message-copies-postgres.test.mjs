import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A tool that branches a conversation sends its earlier messages again, with the same IDs and the same text. When a memory is
// forgotten, the messages that it cites are deleted. Their copies in the branches have to go too, whether they came before the
// forget or come after it. The rest of a branch stays.
const dbTest = { ...migrationDbTest, timeout: 120_000 };
const author = { kind: "mcp", client: null, sessionId: null };
const you = (id, content) => ({ id, content, role: "user" }), ai = (id, content) => ({ id, content, role: "assistant" });

const harbor = "The shop will be called Tangerine Harbor.", citrus = "The new store hangs a citrus sign by the water.";
const plants = "The office plants are watered on Thursdays.";
const said = you("m1", "We settle on 橘子港 for the name, because it is short.");
const water = you("m2", "Water the office plants on Thursdays from now on.");
// The memory has no word in common with these, so only their IDs and texts show that a branch repeats them.
const reply = ai("m3", "Noted: 橘子港 it is, and the sign painter starts next week."), agreed = you("m4", "Yes, do it the way you said.");
const talk = [said, water, reply, agreed], painter = you("b1", "The painter comes on Monday, by the way.");
const first = [you("a1", "What should we call the shop? I like 橘子港."), you("a2", "The plants look dry. Thursdays are good for that.")];
const lineageSecret = "fixture-lineage-secret";

let pool, uow, lookups = 0;
const cleanups = [];
before(async () => {
  if (migrationDbTest.skip) return;
  const { pool: opened, source } = await migrationDatabase({ after: fn => cleanups.push(fn) });
  pool = opened;
  await pool.query("ALTER TABLE suppressions ADD COLUMN subject_kind text");
  uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(statement, ...rest) {
      // What looks for copies, and what marks them.
      if (/\) elsewhere\b|capture_raw_lineage copy\b|INSERT INTO core_memory_receipts\b/.test(statement.text ?? statement)) lookups++;
      return connection.query(statement, ...rest);
    } };
  } });
});
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

async function open({ keyed = true, siblings = true, originalText = false } = {}) {
  const options = { lineageSecret, originalText, ...(siblings && { keepSiblingMemories: true }) };
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, keyed, options);
  const scope = { owner, namespace: null };
  // As a host does that has cards: they go with the messages that they come from.
  const { purgeCards } = storage.documentCards;
  const { raw, sessionLineage } = pg.createPostgresRawPorts({ ...options, hashSessionKey: sessionKey, purgeCards,
    fingerprintKeys: () => key ? [{ key, pipeline: "core" }] : [] });
  Object.assign(storage.raw, raw);
  Object.assign(storage, { sessionLineage, memories: pg.createPostgresMemoryStore({ hashSessionKey: sessionKey, purgeCards }),
    capabilities: { ...storage.capabilities, originalText } });
  let extracted = [], events = 0, during, shown = [];
  const service = createMemoryService({
    storage, config: {}, clock: assemblyClock(), gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call(_, { input }) {
      shown.push(...input.messages.map(({ content }) => content));
      await during?.();
      // The model reads only the messages that nothing withholds.
      const positions = sources => sources.map(source => input.messages.findIndex(({ content }) => content === source)).filter(at => at >= 0).sort();
      return { items: extracted.map(([content, sources]) => ({ kind: "decision", content, confidence: 0.9, sourceIndices: positions(sources) }))
        .filter(({ sourceIndices }) => sourceIndices.length) };
    } },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(text => {
      const values = new Float32Array(1536);
      let position = 7;
      for (const character of text) position = (position * 31 + character.codePointAt(0)) >>> 0;
      values[position % 1536] = 1;
      return values;
    }) },
  });
  const texts = async (sql, ...params) => (await pool.query(sql, [owner, ...params])).rows.map(row => row.text).sort();
  return {
    owner, storage, scope,
    /** Save a part of a conversation. The model writes `memories`: [text, the IDs of the messages it comes from]. */
    async say(sessionId, messages, memories = [], { client = "capture", while: action, waits = false } = {}) {
      const event = { client, sessionId, eventId: `event-${++events}` };
      extracted = memories.map(([text, ids]) => [text, ids.map(id => messages.find(message => message.id === id).content.normalize("NFKC"))]);
      during = action;
      shown = [];
      const { status } = await service.enqueueCapture(scope, { ...event,
        messages: messages.map((message, at) => ({ ...message, occurredAtMs: events * 1000 + at })) });
      return status === "accepted" && !waits ? (await service.runCapture(scope, event)).status : status;
    },
    async forget(text) {
      const { rows: [{ id }] } = await pool.query("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [owner, text]);
      return (await service.forget(scope, id, author)).status;
    },
    /** What the model was given in the last part. */
    given: () => shown,
    memories: async () => (await service.recent(scope, { cursor: null, limit: 50 })).items.map(row => row.text).sort(),
    raw: () => texts("SELECT session_id || ':' || message_id AS text FROM raw_messages WHERE user_id = $1"),
    /** The messages of which the ledger of captured parts still has the text. */
    ledger: () => texts(`SELECT session_id || ':' || (message ->> 'id') AS text FROM capture_events,
      jsonb_array_elements(raw_request -> 'messages') message WHERE user_id = $1 AND message ->> 'content' <> ''`),
    denied: () => texts("SELECT session_id || ':' || message_id AS text FROM core_forgotten_sources WHERE user_id = $1"),
    marks: () => texts(`SELECT session_id || ':' || message_id || ' ' || role AS text FROM core_memory_receipts
      WHERE user_id = $1 AND forgotten_at IS NOT NULL`),
    /** How many messages of a conversation have a record, and how many of these prove the text. */
    records: async sessionId => (await pool.query(`SELECT count(*)::int AS messages, count(content_mac)::int AS proofs
      FROM capture_raw_lineage WHERE user_id = $1 AND session_id = $2`, [owner, sessionId])).rows[0],
  };
}

const name = [harbor, ["m1", "m3", "m4"]], care = [plants, ["m2"]];
/** The memories come from one conversation and are said again in a second one, which only adds to what they cite. */
async function saidTwice(options) {
  const f = await open(options);
  assert.equal(await f.say("first", first, [[harbor, ["a1"]], [plants, ["a2"]]]), "done");
  assert.equal(await f.say("second", talk, [name, care]), "done");
  assert.deepEqual(await f.memories(), [plants, harbor].sort());
  return f;
}
const rest = (...sessions) => sessions.map(session => `${session}:m2`).sort();
const all = session => talk.map(({ id }) => `${session}:${id}`);
const gone = session => ["m1 user", "m3 assistant", "m4 user"].map(message => `${session}:${message}`);

for (const keyed of [true, false]) for (const siblings of [true, false]) {
  const kind = `${keyed ? "keyed" : "keyless"}${siblings ? "" : ", other memories of a message go"}`;

  test(`a branch that comes after the forget brings nothing back, and neither does a branch of it, ${kind}`, dbTest, async () => {
    const f = await saidTwice({ keyed, siblings });
    assert.equal(await f.forget(harbor), "forgotten");
    for (const session of ["branch", "branch of the branch"]) {
      assert.equal(await f.say(session, talk, [[citrus, ["m1", "m3", "m4"]], care]), "done");
      assert.deepEqual(f.given(), [water.content]);
    }
    assert.deepEqual(await f.memories(), [plants]);
    assert.deepEqual(await f.raw(), rest("second", "branch", "branch of the branch"));
    assert.deepEqual(await f.ledger(), rest("second", "branch", "branch of the branch"));
    assert.deepEqual(await f.marks(), ["first:a1 user", ...["second", "branch", "branch of the branch"].flatMap(gone)].sort());
  });

  test(`the copies in the branches that are there already go with the message, ${kind}`, dbTest, async () => {
    const f = await saidTwice({ keyed, siblings });
    // The model found nothing new in one branch. In the other one it wrote the same memory again.
    assert.equal(await f.say("quiet", talk), "done");
    assert.equal(await f.say("same", talk, [name, care]), "done");
    assert.deepEqual(await f.raw(), ["first:a1", "first:a2", ...["second", "quiet", "same"].flatMap(all)].sort());
    assert.equal(await f.forget(harbor), "forgotten");
    assert.deepEqual(await f.raw(), rest("second", "quiet", "same"));
    assert.deepEqual(await f.ledger(), rest("second", "quiet", "same"));
    assert.deepEqual(await f.memories(), [plants]);
    assert.deepEqual(await f.marks(), ["first:a1 user", ...["second", "quiet", "same"].flatMap(gone)].sort());

    assert.equal(await f.say("branch of the quiet one", talk, [[citrus, ["m1", "m3", "m4"]]]), "done");
    assert.deepEqual(await f.memories(), [plants]);
    assert.deepEqual(await f.raw(), rest("second", "quiet", "same", "branch of the quiet one"));
  });
}

const greeting = "The newsletter greets people by their first name.", schedule = "The newsletter goes out every Tuesday.";
const both = you("n1", `${greeting} ${schedule}`);
const paper = "We print it on yellow paper.", edited = you("n1", `${greeting} ${paper}`), tuesdays = "Tuesday is the day of the newsletter.";
test("what another memory took from a copy stays", dbTest, async () => {
  const f = await open();
  assert.equal(await f.say("first", [you("a1", greeting)], [[greeting, ["a1"]]]), "done");
  assert.equal(await f.say("second", [both, water], [[greeting, ["n1"]]]), "done");
  assert.equal(await f.say("branch", [both, water], [[schedule, ["n1"]]]), "done");
  // Another text and another client are not copies. These messages are compared as any other is.
  assert.equal(await f.say("edited", [edited], [[paper, ["n1"]]]), "done");
  assert.equal(await f.say("elsewhere", [both], [[tuesdays, ["n1"]]], { client: "desk" }), "done");
  assert.deepEqual(await f.memories(), [greeting, schedule, paper, tuesdays].sort());
  assert.equal(await f.forget(greeting), "forgotten");
  assert.deepEqual(await f.memories(), [schedule]);
  assert.deepEqual([await f.denied(), await f.raw()], [["edited:n1", "elsewhere:n1", "first:a1"], ["branch:m2", "second:m2"]]);

  assert.equal(await f.say("later", [both, water], [[greeting, ["n1"]]]), "done");
  assert.deepEqual([await f.memories(), await f.raw()], [[schedule], ["branch:m2", "later:m2", "second:m2"]]);
});

test("another message with the same ID is not a copy", dbTest, async () => {
  const f = await saidTwice(), other = [you("m1", "The sign painter wants a deposit."), you("m3", "Pay it on Monday.")];
  const deposit = "The sign painter gets a deposit on Monday.", kept = ["m1", "m3"].map(id => `other:${id}`);
  assert.equal(await f.say("other", other), "done");
  assert.equal(await f.forget(harbor), "forgotten");
  assert.deepEqual(await f.raw(), [...rest("second"), ...kept].sort());
  assert.equal(await f.say("later", other, [[deposit, ["m1", "m3"]]]), "done");
  assert.deepEqual(f.given(), other.map(({ content }) => content));
  assert.deepEqual(await f.memories(), [plants, deposit].sort());
  assert.deepEqual(await f.raw(), [...rest("second"), ...kept, "later:m1", "later:m3"].sort());
  assert.deepEqual((await f.marks()).filter(address => !/^(?:first|second):/.test(address)), []);
});

test("a message that the host withheld without a memory is not stored from a branch either", dbTest, async () => {
  const f = await open();
  assert.equal(await f.say("second", talk), "done");
  await pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, 'withheld', 'capture', 'second', 'm1', 'user', now())`, [f.owner]);
  assert.equal(await f.say("branch", talk, [[citrus, ["m1"]], care]), "done");
  assert.deepEqual(f.given(), [water, reply, agreed].map(({ content }) => content));
  assert.deepEqual(await f.memories(), [plants]);
  assert.deepEqual(await f.ledger(), [...all("second"), "branch:m2", "branch:m3", "branch:m4"].sort());
  assert.deepEqual(await f.marks(), ["branch:m1 user", "second:m1 user"]);
  assert.deepEqual(await uow.run(f.owner, { pauseLock: true }, tx => f.storage.raw.importArchive(tx, f.scope,
    { client: "capture", sessionId: "imported" }, [{ ...said, occurredAtMs: 5000 }])), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual([await f.marks(), await f.records("imported")],
    [["branch:m1 user", "imported:m1 user", "second:m1 user"], { messages: 1, proofs: 1 }]);
});

test("only the same client branches a conversation", dbTest, async () => {
  const f = await saidTwice();
  assert.equal(await f.forget(harbor), "forgotten");
  assert.equal(await f.say("elsewhere", talk, [], { client: "desk" }), "done");
  assert.deepEqual(await f.raw(), [...rest("second"), ...all("elsewhere")].sort());
});

// A host can use one of these without the others.
const session = { client: "capture", sessionId: "branch" };
const stored = talk.map((message, at) => ({ ...message, content: message.content.normalize("NFKC"), occurredAtMs: 5000 + at }));
const [settled, watering, ...answers] = stored, copies = [settled, ...answers];
for (const [way, store, result, marks, left, proofs] of [
  ["an admission", ({ storage }, tx, key) => storage.capture.admit(tx, key, stored), { status: "admitted" }, gone("branch"), rest("branch"), 0],
  ["an archive", ({ storage }, tx, key) => storage.raw.archive(tx, key, stored), { archived: 1, withheld: 3 }, [], rest("branch"), 0],
  ["an import", ({ storage, scope }, tx) => storage.raw.importArchive(tx, scope, session, stored),
    { archived: 1, existing: 0, withheld: 3 }, gone("branch"), rest("branch"), 4],
  ["an import with nothing new in it", ({ storage, scope }, tx) => storage.raw.importArchive(tx, scope, session, copies),
    { archived: 0, existing: 0, withheld: 3 }, gone("branch"), [], 3],
]) {
  test(`${way} alone finds the copies too`, dbTest, async () => {
    const f = await saidTwice();
    assert.equal(await f.forget(harbor), "forgotten");
    const revision = async () => (await pool.query("SELECT index_revision::int AS now FROM core_owner_state WHERE user_id = $1", [f.owner])).rows[0].now;
    const before = await revision(), key = { scope: f.scope, ...session, eventId: "event", payloadDigest: "0".repeat(64) };
    assert.deepEqual(await uow.run(f.owner, { pauseLock: true }, tx => store(f, tx, key)), result);
    assert.deepEqual([...await f.raw(), ...await f.ledger()].filter(address => address.startsWith("branch")), left);
    assert.deepEqual((await f.marks()).filter(address => address.startsWith("branch")), marks);
    assert.deepEqual(await f.records("branch"), { messages: proofs, proofs });
    assert.equal(await revision(), before + 1);
  });
}

for (const [way, bring] of [
  ["sent", async f => assert.equal(await f.say("branch", [said, painter]), "done")],
  ["imported", async ({ owner, storage, scope }) => assert.deepEqual(await uow.run(owner, { pauseLock: true }, tx => storage.raw.importArchive(tx, scope,
    session, [stored[0], { ...painter, occurredAtMs: 6000 }])), { archived: 1, existing: 0, withheld: 1 })],
]) {
  test(`a branch that is ${way} later still goes with its conversation when they share only the forgotten message`, dbTest, async () => {
    const f = await open();
    assert.equal(await f.say("first", [first[0]], [[harbor, ["a1"]]]), "done");
    assert.equal(await f.say("second", [said], [[harbor, ["m1"]]]), "done");
    assert.equal(await f.say("second", [water], [care]), "done");
    assert.equal(await f.forget(harbor), "forgotten");
    await bring(f);
    assert.deepEqual(await f.raw(), ["branch:b1", "second:m2"]);
    // This memory was said first in the second conversation, so forgetting it erases that one and its branches.
    assert.equal(await f.forget(plants), "forgotten");
    assert.deepEqual([await f.raw(), await f.ledger()], [[], []]);
  });
}

test("a message that is erased for what it says before it is recorded leaves no proof of its text", dbTest, async () => {
  const f = await saidTwice(), sent = [{ ...said, id: "new", content: harbor, occurredAtMs: 5000 }, stored[0], { ...painter, occurredAtMs: 5002 }];
  const key = { scope: f.scope, ...session, eventId: "event", payloadDigest: "0".repeat(64) }, write = run => uow.run(f.owner, { pauseLock: true }, run);
  assert.deepEqual(await write(tx => f.storage.capture.admit(tx, key, sent)), { status: "admitted" });
  assert.equal(await f.forget(harbor), "forgotten");
  await write(tx => f.storage.raw.recordLineage(tx, key, sent));
  assert.deepEqual((await f.ledger()).filter(address => address.startsWith("branch")), ["branch:b1"]);
  assert.deepEqual(await f.records("branch"), { messages: 3, proofs: 2 });
});

test("a forget while the model reads a branch keeps its answer out", dbTest, async () => {
  const f = await saidTwice();
  let forgotten;
  const status = await f.say("branch", talk, [[citrus, ["m1", "m3", "m4"]], care], { while: async () => { forgotten ??= await f.forget(harbor); } });
  assert.equal(forgotten, "forgotten");
  assert.notEqual(status, "done");
  assert.deepEqual(await f.memories(), [plants]);
  assert.deepEqual(await f.ledger(), rest("second", "branch"));
});

test("the texts of the copies as they were written go too", dbTest, async () => {
  const f = await open({ originalText: true }), wide = talk.map(message => ({ ...message, content: `${message.content}（！）` }));
  const kept = async () => [
    ...(await pool.query("SELECT session_id || ':' || message_id AS text, written FROM raw_messages WHERE user_id = $1", [f.owner])).rows,
    ...(await pool.query("SELECT session_id AS text, written FROM capture_events WHERE user_id = $1", [f.owner])).rows,
  ].flatMap(({ text, written }) => written === null ? [] : [text]).sort();
  assert.equal(await f.say("first", first, [[harbor, ["a1"]]]), "done");
  assert.equal(await f.say("second", wide, [name, care]), "done");
  assert.equal(await f.say("quiet", wide), "done");
  assert.equal(await f.say("waiting", wide, [], { waits: true }), "accepted");
  assert.deepEqual(await kept(), [...all("quiet"), ...all("second"), "waiting"]);
  assert.equal(await f.forget(harbor), "forgotten");
  assert.deepEqual(await kept(), rest("quiet", "second"));
  assert.equal(await f.say("branch", wide), "done");
  assert.deepEqual(await kept(), rest("branch", "quiet", "second"));
});

test("copies in many branches are found and marked in as many statements as in one", dbTest, async () => {
  const counts = [];
  for (const count of [1, 12]) {
    const f = await saidTwice(), branches = Array.from({ length: count }, (_, at) => `branch ${at}`);
    for (const branch of branches) assert.equal(await f.say(branch, talk), "done");
    const before = lookups;
    assert.equal(await f.forget(harbor), "forgotten");
    const forget = lookups - before;
    assert.equal(await f.say("later", talk), "done");
    assert.deepEqual(await f.raw(), rest("second", "later", ...branches));
    counts.push({ forget, save: lookups - before - forget });
  }
  assert.ok(counts[0].forget && counts[0].save);
  assert.deepEqual(counts[1], counts[0]);
});

test("a card that comes from a copy goes with it", dbTest, async () => {
  const f = await saidTwice();
  assert.equal(await f.say("quiet", talk), "done");
  const card = messageId => ({ id: `card of ${messageId}`, scope: f.scope, origin: "router", title: "Shop", body: `Notes on ${messageId}.`,
    contentHash: messageId, date: null, sourceMessage: { client: "capture", sessionId: "quiet", messageId },
    sourceMemories: [], sentences: [], stale: [] });
  for (const id of ["m2", "m3", "m4"]) {
    assert.equal((await uow.run(f.owner, {}, tx => f.storage.documentCards.put(tx, f.scope, card(id)))).status, "inserted");
  }
  // Also when nothing else is left of the message.
  await pool.query("DELETE FROM capture_events WHERE user_id = $1 AND session_id = 'quiet'", [f.owner]);
  await pool.query("DELETE FROM raw_messages WHERE user_id = $1 AND session_id = 'quiet' AND message_id = 'm4'", [f.owner]);
  assert.equal(await f.forget(harbor), "forgotten");
  const { rows } = await pool.query("SELECT id, tombstoned, body FROM document_cards WHERE user_id = $1 ORDER BY id", [f.owner]);
  assert.deepEqual(rows, [{ id: "card of m2", tombstoned: false, body: "Notes on m2." },
    { id: "card of m3", tombstoned: true, body: "" }, { id: "card of m4", tombstoned: true, body: "" }]);
});

test("a host that admits messages itself asks which ones were forgotten", dbTest, async t => {
  const f = await saidTwice(), other = { ...stored[0], content: "Something else." };
  let statements = 0;
  const query = (text, values) => {
    statements++;
    return pool.query(text, values);
  };
  const ask = async (sessionId, ...messages) =>
    [...await pg.withholdForgottenMessages(query, f.owner, { client: "capture", sessionId }, messages, lineageSecret)].sort();
  const marks = async sessionId => (await f.marks()).filter(address => address.startsWith(sessionId));
  assert.deepEqual(await ask("branch", ...stored), []);
  assert.equal(await f.forget(harbor), "forgotten");
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  statements = 0;
  assert.deepEqual([await ask("branch", watering), statements, sign.mock.callCount()], [[], 1, 0]);
  assert.deepEqual([await ask("branch", other, watering), await marks("branch")], [[], []]);
  assert.deepEqual([await ask("branch", ...stored), await marks("branch")], [["m1", "m3", "m4"], gone("branch")]);
  // Now they are marked here. The text does not matter any more.
  assert.deepEqual(await ask("branch", other, watering), ["m1"]);
  [statements] = [0, sign.mock.resetCalls()];
  assert.deepEqual([await ask("branch", other), statements, sign.mock.callCount()], [["m1"], 1, 0]);

  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual([await ask("next", ...stored), await marks("next")], [["m1", "m2", "m3", "m4"], [...gone("next"), "next:m2 user"].sort()]);
  const forgotten = async sessionId => (await query(`SELECT message_id, memory_id FROM core_memory_receipts
    WHERE user_id = $1 AND session_id = $2 AND forgotten_at IS NOT NULL ORDER BY message_id`, [f.owner, sessionId])).rows;
  assert.deepEqual(await forgotten("next"), await forgotten("second"));
});
