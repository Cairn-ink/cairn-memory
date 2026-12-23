import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A forget denies each message that says the forgotten text, and that hides every memory that cites the message. A message
// that says more, and that the forgotten memory cites itself, is not denied: its other memories stay.
const dbTest = { ...migrationDbTest, timeout: 120_000 };
const author = { kind: "mcp", client: null, sessionId: null };
const you = (id, content) => ({ id, content, role: "user" }), ai = (id, content) => ({ id, content, role: "assistant" });

const resend = "The newsletter goes out through Resend.";
const party = "The opening party is on the first Friday of March.";
const shop = [you("q1", "We take Postgres for the shop data."), ai("r1", "Postgres runs on the new server.")];
const talk = [...shop, you("q2", resend), ai("r2", "Resend is connected, and 12 tests pass."), you("q3", party), ai("r3", "Fine.")];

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
async function open({ keyed = true, near = [], siblings = true } = {}) {
  const { owner, storage } = await raceFixture(pool, uow, keyed, siblings ? { keepSiblingMemories: true } : {});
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
    owner,
    async say(sessionId, messages, ...memories) {
      const event = { client: sessionId.startsWith("mcp-save:") ? "mcp" : "capture", sessionId, eventId: `event-${++events}` };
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
    /** The messages of which the ledger of captured parts still has the text. */
    copies: () => texts(`SELECT message ->> 'id' AS text FROM capture_events, jsonb_array_elements(raw_request -> 'messages') message
      WHERE user_id = $1 AND message ->> 'content' <> ''`),
    withdrawn: () => texts("SELECT message_id AS text FROM core_memory_receipts WHERE user_id = $1 AND forgotten_at IS NOT NULL"),
  };
  return f;
}

const newsletter = [resend, ["q2"]], store = ["The shop keeps its data in Postgres.", ["q1"]];

for (const keyed of [false, true]) test(`what was said again in another conversation is compared the same way, ${keyed ? "keyed" : "keyless"}`, dbTest, async () => {
  const f = await open({ keyed });
  const market = "The spring market opens on the ninth of April.", company = "The mail company is Resend.", stall = "The stall stands next to the boathouse.";
  const again = [you("b1", `${resend} ${market}`), you("b2", resend), you("b3", stall)];
  assert.equal(await f.say("talk", talk, store, newsletter), "done");
  assert.equal(await f.say("later", again, [resend, ["b1", "b2"]], [market, ["b1"]], [company, ["b2"]], [stall, ["b2", "b3"]]), "done");
  assert.deepEqual(await f.sources(resend), ["b1", "b2", "q2"]);
  assert.equal(await f.forget(resend), "forgotten");
  assert.deepEqual(await f.denied(), ["b2", "q2"]);
  assert.deepEqual(await f.shown(), [store[0], market].sort());
  assert.deepEqual([await f.sources(market), await f.sources(company), await f.sources(stall)], [["b1"], ["b2"], ["b2", "b3"]]);
  assert.deepEqual((await f.raw()).filter(id => ["q2", "b1", "b2"].includes(id)), []);

  // The same messages again bring back neither the text nor its memories. Without a key, a new conversation is only
  // compared one whole message at a time.
  for (const session of keyed ? ["later", "new"] : ["later"]) {
    await f.say(session, again, [resend, ["b1", "b2"]], [company, ["b2"]]);
    assert.deepEqual((await f.shown()).filter(text => [resend, company, stall].includes(text)), []);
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
    const f = await open({ near });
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

// The answers are not evidence, and a comparison of words cannot tell that nothing of the forgotten text is left.
for (const [name, ask, answer, next, other] of [
  ["another form of the word", "Anna is pregnant.", "Noted.", "Book her leave from May.", "Pregnancy leave from May."],
  ["a number worked out from it", "The rent went up to 8400.", "Noted.", "Half of it is for our kitchen.", "Half is for our kitchen: 4200."],
  ["a word that a later answer repeats", "The shop is called Little Days.", "Little Days it is. Which colour is the sign?", "Dark green.",
    "The sign of Little Days is dark green."],
]) {
  test(`a memory that cites the denied message goes with it: ${name}`, dbTest, async () => {
    const f = await open();
    assert.equal(await f.say("talk", [...shop, you("q2", ask), ai("r2", answer), you("q3", next)], store, [ask, ["q2"]], [other, ["q3", "r2", "q2"]]), "done");
    assert.deepEqual(await f.shown(), [store[0], ask, other].sort());
    assert.equal(await f.forget(ask), "forgotten");
    assert.deepEqual(await f.shown(), [store[0]]);
    assert.deepEqual(await f.sources(other), ["q2", "q3", "r2"]);
  });
}

// A memory tells in other words what the person said. Only the message itself shows that they said it again elsewhere.
const allergic = "I am allergic to peanuts.", avoids = "The user avoids peanuts.", menu = "The menu changes in May.";
for (const [name, { said = allergic, again = said, memory = avoids, times = 1, role = "user", siblings, change }, gone] of [
  ["word for word", {}, true],
  ["in capitals and with other spaces", { again: "I am  ALLERGIC to peanuts. " }, true],
  ["word for word, in Chinese", { said: "我對花生過敏。", memory: "使用者不能吃花生。" }, true],
  ["and the memory has another form of the word", { said: "I'm allergic to them.", memory: "The user has an allergy." }, true],
  ["and the memory is in another language", { said: "我對花生過敏。" }, true],
  ["in eight conversations", { times: 8 }, true],
  ["in a message that was corrected to it", { again: "I am allergic to pea nuts.", change: `INSERT INTO core_raw_applied_text (user_id, raw_id, client, session_id,
    message_id, applied_text, applied_hash, version) SELECT user_id, id, client, session_id, message_id, '${allergic}', 'x', 1 FROM raw_messages` }, true],
  ["in a message of which only the capture copy is left", { change: "DELETE FROM raw_messages" }, true],
  ["in other words", { again: "I am allergic to peanuts, as I said." }, false],
  ["and it answers anything", { said: "Yes, please go ahead and do it the way you said.", memory: "The user wants it done the way they said." }, false],
  ["and it answers anything, in Chinese", { said: "好，就照你說的做，請繼續。", memory: "使用者決定繼續照醫生說的做。" }, false],
  ["and it answers anything, and the memory is in another language", { said: "好，就照你說的做。" }, false],
  ["and the assistant said it, both times", { role: "assistant" }, false],
  ["and the host has not asked for this", { siblings: false }, false],
]) for (const keyed of gone ? [true, false] : [true]) {
  test(`what the forgotten memory was made from, said again ${name}, ${keyed ? "keyed" : "keyless"}: that text ${gone ? "goes" : "stays"}`, dbTest, async () => {
    const f = await open({ keyed, siblings }), ids = Array.from({ length: times }, (_, at) => `b${at}`);
    const part = (id, content) => [{ id, content, role }];
    assert.equal(await f.say("first", part("a0", said), [memory, ["a0"]]), "done");
    for (const id of ids) assert.equal(await f.say(`later-${id}`, part(id, again), ...(id === "b0" ? [[menu, ["b0"]]] : [])), "done");
    assert.deepEqual(await f.raw(), ["a0", ...ids].sort());
    if (change) await pool.query(`${change} WHERE user_id = $1 AND message_id = 'b0'`, [f.owner]);
    assert.equal(await f.forget(memory), "forgotten");
    // A repeat counts as forgotten with the memory. It is not denied, so a memory that cites it stays.
    const left = gone ? [] : ids;
    assert.deepEqual([await f.raw(), await f.copies(), await f.denied(), await f.shown()], [left, left, [], [menu]]);
    assert.deepEqual(await f.withdrawn(), ["a0", ...(gone ? ids : [])]);

    // The client sends the same part again. Neither the text nor a memory of it comes back.
    if (gone) await f.say("later-b0", part("b0", again), [memory, ["b0"]]);
    assert.deepEqual([await f.raw(), await f.copies(), await f.shown()], [left, left, [menu]]);
  });
}

test("three decisions that were agreed to in the same words: the other two keep their memories and texts", dbTest, async () => {
  const f = await open(), decisions = ["店名叫小日子。", "電子報改用 Resend 寄。", "開幕派對訂在三月。"];
  for (const [at, memory] of decisions.entries()) {
    assert.equal(await f.say(`talk-${at}`, [ai(`r${at}`, `要不要這樣決定：${memory}`), you(`q${at}`, "好，就照你說的做。")], [memory, [`r${at}`, `q${at}`]]), "done");
  }
  assert.equal(await f.forget(decisions[1]), "forgotten");
  assert.deepEqual(await f.shown(), [decisions[0], decisions[2]].sort());
  assert.deepEqual(await f.raw(), ["q0", "q2", "r0", "r2"]);
});

// An explicit save can be stored under "mcp" and cited through the client it came from, or the other way round.
// Two other clients with the same address are not the same save.
for (const [stored, cited, same] of [["mcp", "chatgpt", true], ["chatgpt", "mcp", true], ["desk", "chatgpt", false]]) {
  test(`a save stored under ${stored} is ${same ? "" : "not "}the one cited through ${cited}`, dbTest, async () => {
    const f = await open();
    assert.equal(await f.say("mcp-save:one", [you("s1", `${resend} ${party}`)], [resend, ["s1"]], [party, ["s1"]]), "done");
    for (const [table, column, client] of [["raw_messages", "session_id", stored], ["core_memory_receipts", "session_id", cited],
      ["memories", "source_session_id", cited]]) {
      const { rowCount } = await pool.query(`UPDATE ${table} SET ${table === "memories" ? "source_kind = 'mcp', source_client" : "client"} = $2
        WHERE user_id = $1 AND ${column} = 'mcp-save:one'`, [f.owner, client]);
      assert.ok(rowCount, table);
    }
    assert.deepEqual(await f.shown(), [party, resend].sort());
    assert.equal(await f.forget(resend), "forgotten");
    assert.deepEqual(await f.denied(), same ? [] : ["s1"]);
    if (same) assert.deepEqual(await f.shown(), [party]);
    assert.deepEqual(await f.raw(), []);
  });
}
