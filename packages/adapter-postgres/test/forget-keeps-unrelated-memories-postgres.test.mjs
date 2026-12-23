import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after, before } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { documentCardVisible } from "@cairn-ink/core/routing";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { attachReceipts } from "../src/memory-rows.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const dbTest = { ...migrationDbTest, timeout: 120_000 };
const author = { kind: "mcp", client: null, sessionId: null };
const you = (id, content) => ({ id, content, role: "user" }), ai = (id, content) => ({ id, content, role: "assistant" });

const resend = "The newsletter goes out through Resend.";
const party = "The opening party is on the first Friday of March.";
const shop = [you("q1", "We take Postgres for the shop data."), ai("r1", "Postgres runs on the new server.")];
const connected = ai("r2", "Resend is connected, and 12 tests pass.");
/** The three turns of a talk. The model read the second one to understand the third. */
const talk = (answer = connected, next = party, ask = resend) => [...shop, you("q2", ask), answer, you("q3", next), ai("r3", "Fine.")];

/** Orthogonal vectors, except that the texts in `near` share one. The service embeds lower-case text. */
function vector(text, near) {
  const values = new Float32Array(1536);
  const [first, ...others] = near.map(item => item.toLowerCase());
  let position = 7;
  for (const character of others.includes(text) ? first : text) position = (position * 31 + character.codePointAt(0)) >>> 0;
  values[position % 1536] = 1;
  return values;
}

let pool, uow, database;
const cleanups = [];
before(async () => {
  if (migrationDbTest.skip) return;
  ({ pool, source: database } = await migrationDatabase({ after: fn => cleanups.push(fn) }));
  await pool.query("ALTER TABLE suppressions ADD COLUMN subject_kind text");
  uow = pg.createPostgresUnitOfWork(database);
});
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

/** An owner whose conversations became `memories`: [text, the ids of the messages it cites]. */
async function open({ keyed = false, near = [], siblings = true } = {}) {
  const { owner, storage, sessionKey } = await raceFixture(pool, uow, keyed, siblings ? { keepSiblingMemories: true } : {});
  const scope = { owner, namespace: null };
  let extracted = [], events = 0;
  const service = createMemoryService({
    storage, config: { documentCards: { enabled: true } }, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call(_, { input }) {
      // The model reads only the messages that nothing withholds.
      const positions = sources => sources.map(source => input.messages.findIndex(({ content }) => content === source)).filter(at => at >= 0).sort();
      return { items: extracted.map(([content, sources]) => ({ kind: "decision", content, confidence: 0.9, sourceIndices: positions(sources) }))
        .filter(({ sourceIndices }) => sourceIndices.length) };
    } },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(text => vector(text, near)) },
  });
  const texts = async (sql, ...params) => (await pool.query(sql, [owner, ...params])).rows.map(row => row.text).sort();
  const f = {
    owner, scope, service, storage, sessionKey,
    async say(sessionId, messages, ...memories) {
      const event = { client: "capture", sessionId, eventId: `event-${++events}` };
      extracted = memories.map(([text, ids]) => [text, ids.map(id => messages.find(message => message.id === id).content.normalize("NFKC"))]);
      const { status } = await service.enqueueCapture(scope, { ...event,
        messages: messages.map((message, at) => ({ ...message, occurredAtMs: events * 1000 + at })) });
      return status === "accepted" ? (await service.runCapture(scope, event)).status : status;
    },
    async forget(text) {
      const { rows: [row] } = await pool.query("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [owner, text]);
      return (await service.forget(scope, row.id, author)).status;
    },
    /** What every read of the memories shows. They must agree. */
    async shown() {
      const { rows } = await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner]);
      const opened = [], found = [], context = [];
      for (const { id, text } of rows) {
        if ((await service.read(scope, { type: "memory", id })).status === "found") opened.push(text);
        const { items } = await service.recall(scope, text, { limit: 5, cursor: null, mode: "search" });
        if (items.some(item => item.text === text)) found.push(text);
        const { assembly } = await service.readContext({ owner, namespaces: [null], accessGenerations: [1] },
          { query: text, types: ["memory"], intent: "current", raw: false, representation: "memory-compact-v1",
            deadlineMs: 5000, budget: { maxItems: 24, maxTokens: 1500 } });
        if (assembly.items.some(item => item.body.includes(text))) context.push(text);
      }
      const recent = (await service.recent(scope, { cursor: null, limit: 50 })).items.map(row => row.text).sort();
      const exported = (await service.exportMemories(scope, { cursor: null, limit: 50 })).items.map(row => row.text).sort();
      const { memoryCount } = await uow.run(owner, { readOnly: true }, tx => storage.placement.memoryCounts(tx, scope));
      assert.deepEqual({ opened: opened.sort(), found: found.sort(), context: context.sort(), exported, memoryCount },
        { opened: recent, found: recent, context: recent, exported: recent, memoryCount: recent.length });
      return recent;
    },
    sources: text => texts(`SELECT r.message_id AS text FROM core_memory_receipts r JOIN memories m ON m.id = r.memory_id
      WHERE r.user_id = $1 AND m.text = $2 AND r.forgotten_at IS NULL`, text),
    denied: () => texts("SELECT message_id AS text FROM core_forgotten_sources WHERE user_id = $1"),
    raw: () => texts("SELECT message_id AS text FROM raw_messages WHERE user_id = $1"),
  };
  return f;
}

const newsletter = [resend, ["q2"]], store = ["The shop keeps its data in Postgres.", ["q1"]];
// [the messages, the memory to forget, another memory and what it cites]
const kept = {
  "the answer before it was only context": [talk(), newsletter, [party, ["q3", "r2", "q2"]]],
  "the memories leave a few words out": [talk(connected, "The opening party is on the first Friday of March, I think.",
    "The newsletter goes out through Resend from now on."), newsletter, [party, ["q3", "r2", "q2"]]],
  "the memories say who does it": [talk(ai("r2", "Connected, and 12 tests pass."), "We open with a party on the first Friday of March.",
    "We send the newsletter through Resend."), ["The user sends the newsletter through Resend.", ["q2"]],
  ["The user opens with a party on the first Friday of March.", ["q3", "r2", "q2"]]],
  "Chinese": [talk(ai("r2", "接好了，12 個測試都過。"), "開幕派對訂在三月第一個星期五晚上。", "電子報改用 Resend 寄出去吧。"),
    ["電子報改用 Resend 寄出去。", ["q2"]], ["開幕派對訂在三月第一個星期五。", ["q3", "r2", "q2"]]],
  "the answer repeats the forgotten decision": [talk(ai("r2", `Done. ${resend}`)), newsletter, [party, ["q3", "r2"]]],
  "the answer repeats it and asks the next question": [talk(ai("r2", "Done, the newsletter goes out through Resend. " +
    "The opening party has no date yet. Shall I put one in, and which day suits you best?")), newsletter, [party, ["q3", "r2"]]],
  "it needs a name that another answer has as well": [talk(connected, "Send its invoices to Lin."), newsletter,
    ["Resend invoices go to Lin.", ["q3", "r2", "q2"]]],
};
const hidden = {
  "it needs a name that only the denied message has": [talk(ai("r2", "Connected, and 12 tests pass."), "Send its invoices to Lin."),
    newsletter, ["Resend invoices go to Lin.", ["q3", "r2", "q2"]]],
  "a Chinese name is only in the denied message": [talk(ai("r2", "接好了。"), "帳單寄給小林。", "電子報改用鴿子郵局寄出去。"),
    ["電子報改用鴿子郵局寄出去。", ["q2"]], ["鴿子郵局的帳單寄給小林。", ["q3", "r2", "q2"]]],
  "it needs a word that only the forgotten memory has": [talk(ai("r2", "Connected."), "Send its invoices to Lin.", "The newsletter goes out through it."),
    ["The newsletter goes out through Resend it.", ["q2"]], ["Resend invoices go to Lin.", ["q3", "r2", "q2"]]],
  "it is in another language than its sources": [talk(ai("r2", "接好了，12 個測試都過。"), "開幕派對訂在三月第一個星期五。", "電子報改用鴿子郵局寄出去。"),
    ["電子報改用鴿子郵局寄出去。", ["q2"]], [party, ["q3", "r2", "q2"]]],
  "only an answer is left of its sources": [talk(ai("r2", `Fine. ${party}`)), newsletter, [party, ["r2", "q2"]]],
  "the denied message is its only source": [talk(), newsletter, ["Mail costs less now.", ["q2"]]],
};

// Without a key, only a message that says the forgotten sentence in the same words is denied.
for (const keyed of [false, true]) for (const [expected, cases] of [["stays", kept], ["goes", hidden]]) {
  for (const [name, [messages, forgotten, other]] of Object.entries(cases)) {
    if (!keyed && messages.find(message => message.id === "q2").content !== forgotten[0]) continue;
    test(`a memory ${expected} when ${name}, ${keyed ? "keyed" : "keyless"}`, dbTest, async () => {
      const f = await open({ keyed });
      assert.equal(await f.say("talk", messages, store, forgotten, other), "done");
      assert.deepEqual(await f.shown(), [store[0], forgotten[0], other[0]].sort());
      assert.equal(await f.forget(forgotten[0]), "forgotten");
      assert.ok((await f.denied()).includes("q2"));
      assert.deepEqual(await f.shown(), (expected === "stays" ? [store[0], other[0]] : [store[0]]).sort());
      assert.deepEqual(await f.raw(), []);
      // The denied messages stop being its sources, and stay denied.
      const denied = await f.denied();
      if (expected === "stays") assert.deepEqual(await f.sources(other[0]), [...other[1]].filter(id => !denied.includes(id)).sort());
      else assert.deepEqual(await f.sources(other[0]), [...other[1]].sort());
    });
  }
}

const asked = [party, ["q3", "r2", "q2"]];
/** What the memory cites after a forget that hides it: nothing was taken from it. */
const untouched = asked[1].toSorted();

test("the host decides whether unrelated memories stay", dbTest, async () => {
  const f = await open({ keyed: true, siblings: false });
  assert.equal(await f.say("talk", talk(), store, newsletter, asked), "done");
  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.shown(), [store[0]]);
  assert.deepEqual(await f.sources(party), untouched);
});

for (const [name, near, answer, text] of [
  ["its vector is like the forgotten one", [resend, party], connected, party],
  // Without a key, an answer with the same words in another sentence is not denied.
  ["it says the forgotten sentence as well", [], ai("r2", "Connected. Out through Resend goes the newsletter."), `${resend} ${party}`],
]) {
  test(`a memory goes when ${name}`, dbTest, async () => {
    const f = await open({ keyed: near.length > 0, near });
    assert.equal(await f.say("talk", talk(answer), store, newsletter, [text, asked[1]]), "done");
    assert.equal(await f.forget(resend), "forgotten");
    assert.deepEqual(await f.denied(), ["q2"]);
    assert.deepEqual(await f.shown(), [store[0]]);
    assert.deepEqual(await f.sources(text), untouched);
  });
}

test("a memory goes when its own message is empty, withheld, or corrected", dbTest, async () => {
  const address = "'capture', 'talk', 'q3'";
  const changes = {
    empty: "UPDATE raw_messages SET content = '' WHERE user_id = $1 AND message_id = 'q3'",
    denied: `INSERT INTO core_forgotten_sources (user_id, core_namespace, client, session_id, message_id) VALUES ($1, NULL, ${address})`,
    "withdrawn with another memory": `INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
      VALUES ($1, 'gone', ${address}, 'user', now())`,
    fenced: "INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, 'capture', 'talk')",
    corrected: `INSERT INTO core_raw_applied_text (user_id, raw_id, client, session_id, message_id, applied_text, applied_hash, version)
      SELECT user_id, id, client, session_id, message_id, 'The party moved.', repeat('a', 64), 1 FROM raw_messages WHERE user_id = $1 AND message_id = 'q3'`,
    "corrected, with only the step stored": `INSERT INTO core_raw_corrections (user_id, correction_id, group_id, client, session_id,
        message_id, raw_id, raw_digest, start_utf16, end_utf16, after_text, created_at_ms, state, version)
      SELECT user_id, gen_random_uuid(), gen_random_uuid(), client, session_id, message_id, id, repeat('a', 64), 0, 3, 'One', 0, 'active', 1
      FROM raw_messages WHERE user_id = $1 AND message_id = 'q3'`,
    partly: null,
  };
  for (const [name, sql] of Object.entries(changes)) {
    const f = await open({ keyed: true });
    assert.equal(await f.say("talk", talk(), store, newsletter, asked), "done");
    if (sql) await pool.query(sql, [f.owner]);
    else {
      const span = { owner: f.owner, namespace: null, actionId: "part", origin: "forget", kind: "rawSpan",
        sessionKeyHash: f.sessionKey("capture", "talk"), messageKey: "q3", startUtf16: 0, endUtf16: 5, contentDigest: await sha256Hex("The o") };
      await uow.run(f.owner, {}, async tx => pg.createPostgresSuppressionStore().writeFact(tx, span, await sha256Hex("part")));
    }
    assert.equal(await f.forget(resend), "forgotten");
    assert.ok((await f.denied()).includes("q2"), name);
    assert.deepEqual(await f.sources(party), untouched, name);
    assert.deepEqual((await f.shown()).filter(text => text === party), [], name);
  }
});

test("a memory goes when the denied message is all it cites from that conversation", dbTest, async () => {
  const f = await open({ keyed: true });
  assert.equal(await f.say("other", [you("p1", party)], [party, ["p1"]]), "done");
  assert.equal(await f.say("talk", talk(), store, newsletter, [party, ["q2"]]), "done");
  assert.deepEqual(await f.sources(party), ["p1", "q2"]);
  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.shown(), [store[0]]);
  assert.deepEqual(await f.sources(party), ["p1", "q2"]);
});

for (const keyed of [false, true]) test(`what was said again in another conversation is compared the same way, ${keyed ? "keyed" : "keyless"}`, dbTest, async () => {
  const f = await open({ keyed });
  const market = "The spring market opens on the ninth of April.", company = "The mail company is Resend.", stall = "The stall stands next to the boathouse.";
  const again = [you("b1", `${resend} ${market}`), you("b2", resend), you("b3", stall)];
  assert.equal(await f.say("talk", talk(), store, newsletter), "done");
  assert.equal(await f.say("later", again, [resend, ["b1", "b2"]], [market, ["b1"]], [company, ["b2"]], [stall, ["b2", "b3"]]), "done");
  assert.deepEqual(await f.sources(resend), ["b1", "b2", "q2"]);
  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.denied(), ["b2", "q2"]);
  assert.deepEqual(await f.shown(), [store[0], market, stall].sort());
  assert.deepEqual([await f.sources(market), await f.sources(company), await f.sources(stall)], [["b1"], ["b2"], ["b3"]]);
  assert.deepEqual((await f.raw()).filter(id => ["q2", "b1", "b2"].includes(id)), []);

  // The same messages again bring back neither the text nor its memories. Without a key, a new conversation is only
  // compared one whole message at a time.
  for (const session of keyed ? ["later", "new"] : ["later"]) {
    await f.say(session, again, [resend, ["b1", "b2"]], [company, ["b2"]]);
    assert.deepEqual((await f.shown()).filter(text => [resend, company].includes(text)), []);
    assert.deepEqual((await f.raw()).filter(id => ["q2", "b1", "b2"].includes(id)), []);
  }
});

const weekly = "電子報改成每週二寄出", opening = "派對訂在三月第一個星期五", bills = "帳單以後寄給小林", allergy = "小安對花生嚴重過敏";
// [one message, the memory to forget, the other memories, whether they stay, the texts that share a vector]
const dictated = {
  "three things with spaces between them": [[weekly, opening, bills].join(" "), opening, [weekly, bills], true],
  "three things with full-width spaces between them": [[weekly, opening, bills].join("\u3000"), opening, [weekly, bills], true],
  "one thing with a space in it": ["我女兒小安 對花生嚴重過敏", allergy, ["女兒小安對花生過敏"], false, [allergy, "女兒小安對花生過敏"]],
  "two things with a comma between them": [`${weekly}，${opening}`, opening, [weekly], false],
  "Chinese after an English word": ["電子報改用 Resend 明天去看牙醫", "電子報改用 Resend", ["明天去看牙醫"], false],
  "English after Chinese": [`${opening} at the old boathouse`, opening, ["The boathouse is old"], false],
  "Korean": ["뉴스레터는 리센드로 보냅니다 파티는 삼월 첫째 금요일입니다", "뉴스레터는 리센드로 보냅니다", ["파티는 삼월 첫째 금요일입니다"], false],
};
for (const [name, [said, forgotten, others, stay, near = []]] of Object.entries(dictated)) {
  test(`one message says ${name}: its other memories ${stay ? "stay" : "go"}`, dbTest, async () => {
    const f = await open({ keyed: true, near });
    assert.equal(await f.say("other", shop, store), "done");
    assert.equal(await f.say("talk", [you("q2", said)], ...[forgotten, ...others].map(text => [text, ["q2"]])), "done");
    assert.deepEqual(await f.shown(), [store[0], forgotten, ...others].sort());
    assert.equal(await f.forget(forgotten), "forgotten");
    assert.deepEqual(await f.shown(), [store[0], ...(stay ? others : [])].sort());
    // Where the other memory goes because it is like the forgotten one, the message is not denied either.
    assert.deepEqual(await f.denied(), stay || near.length ? [] : ["q2"]);
    const { rows: [{ copies }] } = await pool.query(`SELECT string_agg(raw_request::text, '') AS copies FROM capture_events
      WHERE user_id = $1 AND session_id = 'talk'`, [f.owner]);
    assert.deepEqual([await f.raw(), copies.includes(forgotten)], [["q1", "r1"], false]);
  });
}

test("a memory goes when the denied message was captured with two texts", dbTest, async () => {
  for (const [second, stays] of [[resend, true], [`${resend} Lin pays for it.`, false]]) {
    const f = await open({ keyed: true });
    const invoices = "Lin pays the invoices in March.";
    assert.equal(await f.say("talk", talk(), store, newsletter), "done");
    // The original text of q2 stays as it was archived first. The memory was made from the second one.
    assert.equal(await f.say("talk", [you("q2", second), you("q4", "The invoices come in March.")], [invoices, ["q2", "q4"]]), "done");
    assert.deepEqual(await f.sources(invoices), ["q2", "q4"]);
    assert.equal(await f.forget(resend), "forgotten");
    assert.deepEqual(await f.shown(), [store[0], ...(stays ? [invoices] : [])].sort());
  }
});

test("the next forget compares a kept memory with what is left of its sources", dbTest, async () => {
  const venue = "The venue is the old boathouse on Quay Street.";
  const joined = "The boathouse hosts the opening party on the first Friday of March.";
  for (const [name, last, stays] of [
    ["says it again", "Yes, the boathouse for the opening party on the first Friday of March.", true],
    ["leaves out the name", "Yes, it is for the opening party on the first Friday of March.", false],
  ]) {
    const f = await open({ keyed: true });
    assert.equal(await f.say("talk", talk(), store, newsletter, [joined, ["q3", "q2"]]), "done");
    assert.equal(await f.say("later", [you("b1", venue), ai("b2", "Noted."), you("b3", last)], [venue, ["b1"]], [joined, ["b1", "b3"]]), "done");
    assert.deepEqual(await f.sources(joined), ["b1", "b3", "q2", "q3"]);
    assert.equal(await f.forget(resend), "forgotten");
    assert.deepEqual(await f.shown(), [store[0], venue, joined].sort());
    assert.deepEqual(await f.sources(joined), ["b1", "b3", "q3"]);
    assert.deepEqual(await f.raw(), ["b1", "b2", "b3"]);

    assert.equal(await f.forget(venue), "forgotten");
    assert.deepEqual(await f.denied(), ["b1", "q2"]);
    assert.deepEqual(await f.shown(), [store[0], ...(stays ? [joined] : [])].sort(), name);
    assert.deepEqual(await f.sources(joined), stays ? ["b3", "q3"] : ["b1", "b3", "q3"]);
  }
});

test("a kept memory never gets the denied message back as a source", dbTest, async () => {
  const f = await open({ keyed: true });
  assert.equal(await f.say("talk", talk(), store, newsletter, asked), "done");
  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.sources(party), ["q3", "r2"]);
  const { rows: [{ id }] } = await pool.query("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [f.owner, party]);
  const denied = { client: "capture", sessionId: "talk", messageId: "q2", role: "user", occurredAtMs: 1002 };
  assert.equal(await attachReceipts((sql, params) => pool.query(sql, params), f.owner, id, [denied]), false);
  // The same words from elsewhere add their own message, but not the forgotten sentence next to it.
  assert.equal(await f.say("again", [you("p1", resend), you("p2", party)], [resend, ["p1"]], [party, ["p1", "p2"]]), "done");
  assert.deepEqual(await f.sources(party), ["p2", "q3", "r2"]);
  assert.deepEqual(await f.shown(), [store[0], party].sort());
});

test("a kept memory still goes with its whole conversation, and a topic never shows a title made with the forgotten one", dbTest, async () => {
  const f = await open({ keyed: true });
  const { placement, documentCards } = f.storage;
  assert.equal(await f.say("talk", talk(), store, newsletter, asked), "done");
  assert.equal(await f.say("other", [you("p1", "The reading group meets on the second floor.")], ["The reading group meets on the second floor.", ["p1"]]), "done");
  const reading = "The reading group meets on the second floor.";
  await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, 'l1', 1, 'Resend and the party', 'resend')", [f.owner]);
  // Without this record an engine cannot tell where a title came from, and withholds it.
  await pool.query("INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources) VALUES ($1, 'l1', '[]') " +
    "ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources", [f.owner]);
  for (const table of ["memory_topics", "topic_title_sources"]) {
    await pool.query(`INSERT INTO ${table} (user_id, memory_id, topic_id, memory_revision)
      SELECT user_id, id, 'l1', revision FROM memories WHERE user_id = $1 AND text = ANY($2)`, [f.owner, [resend, party]]);
  }
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, attempts)
    SELECT user_id, id, revision, 'filed', 0 FROM memories WHERE user_id = $1 ON CONFLICT DO NOTHING`, [f.owner]);
  const { rows: [linked] } = await pool.query("SELECT id, revision FROM memories WHERE user_id = $1 AND text = $2", [f.owner, party]);
  const { rows: [other] } = await pool.query("SELECT id, revision FROM memories WHERE user_id = $1 AND text = $2", [f.owner, reading]);
  const conflicts = pg.createPostgresConflictEdgeStore();
  await uow.run(f.owner, { pauseLock: true }, async tx => {
    await documentCards.put(tx, f.scope, { id: "notes", scope: f.scope, origin: "manual", title: "", body: "Notes about the party", date: null,
      sourceMessage: null, sourceMemories: [linked], sentences: [], stale: [],
      contentHash: createHash("sha256").update("Notes about the party").digest("hex") });
    await conflicts.insert(tx, f.scope, { left: linked, right: other, relation: "contradicts", source: "explicit-hint" }, 1);
  });
  const around = () => uow.run(f.owner, { readOnly: true }, async tx => {
    const { items: [topic] } = await placement.list(tx, f.scope, { cursor: null, limit: 10 });
    const [card] = await documentCards.visibilityInputs(tx, f.scope, [{ type: "card", id: "notes", namespace: null }]);
    return { title: topic?.title ?? null, members: topic?.newestMemberIds.includes(linked.id) ?? false,
      card: card !== null && (await documentCardVisible(card)).visible, related: (await conflicts.list(tx, f.scope, other.id)).length };
  });
  assert.deepEqual(await around(), { title: "Resend and the party", members: true, card: true, related: 1 });

  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.shown(), [store[0], party, reading].sort());
  assert.deepEqual(await around(), { title: null, members: true, card: true, related: 1 });

  // This is how a host withholds a whole conversation.
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, client, session_id, origin)
    VALUES (gen_random_uuid(), $1, 'session', 'capture', 'talk', 'forget')`, [f.owner]);
  assert.deepEqual(await f.shown(), [reading]);
  assert.deepEqual(await around(), { title: null, members: false, card: false, related: 0 });
});

test("a memory with too much text to compare goes", dbTest, async () => {
  // 60,000 bytes each: the first memory cites 7.2 MB, the second one 8.4 MB.
  for (const [count, stays] of [[120, true], [140, false]]) {
    const f = await open({ keyed: true });
    assert.equal(await f.say("talk", talk(), store, newsletter, asked), "done");
    await pool.query(`WITH long AS (
        INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
        SELECT gen_random_uuid(), $1, 'capture', 'talk', 'long-' || n, 'user', repeat('\u8a71', 20000) FROM generate_series(1, $3::int) n
        RETURNING message_id
      ) INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
      SELECT $1, m.id, 'capture', 'talk', long.message_id, 'user' FROM memories m CROSS JOIN long WHERE m.user_id = $1 AND m.text = $2`,
    [f.owner, party, count]);
    assert.equal(await f.forget(resend), "forgotten");
    assert.deepEqual(await f.denied(), ["q2"]);
    assert.deepEqual(await f.shown(), [store[0], ...(stays ? [party] : [])].sort());
  }
});
