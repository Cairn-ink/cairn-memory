import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { fingerprintLegacyCapture, userFingerprintKey } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A document is a text that somebody asked to save. Often several of them say the same, such as two versions of one. If the host
// judges documents as a whole, forgetting one sentence leaves every document that says it among other things, with its card and with
// its other memories. Only a document that says nothing else is hidden. Conversations are searched and deleted as before.

const dbTest = { ...migrationDbTest, timeout: 120_000 };
const author = { kind: "mcp", client: null, sessionId: null };
const diet = "I do not eat meat.";
const alike = "Vegetarian food only, please.";
const calls = "Client calls are on Tuesday afternoon.";
const cats = "The two cats are called Mochi and Taro.";
const room = "A room on a low floor is better.";
const documents = {
  about: `About me\n\nI work as a designer.\n- ${diet}\n- ${calls}\n- ${cats}`,
  travel: `Travel notes\n\nThings to tell a hotel.\n- ${diet}\n- ${room}`,
};
const lines = content => content.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2));
const sha = text => createHash("sha256").update(text.toLowerCase()).digest("hex");
const axis = (index, more = {}) => Object.assign(Array(1536).fill(0), { [index]: 1, ...more });

async function open(t, { keyed = true, readsKey = keyed, removesCards = false, ...rule } = {}) {
  const { source, pool } = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(source);
  const named = [], reported = [], sent = [];
  const options = { lineageSecret: randomUUID(), textMarks: true, keepSiblingMemories: true, wholeDocuments: true, forgottenDocuments: named,
    onDocuments: sessions => { reported.push(...sessions); }, ...rule };
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, keyed, options);
  const { raw, sessionLineage } = pg.createPostgresRawPorts({ ...options, hashSessionKey: sessionKey, purgeCards: storage.documentCards.purgeCards,
    fingerprintKeys: () => readsKey ? [{ key, pipeline: "core" }] : [] });
  Object.assign(storage.raw, raw);
  storage.sessionLineage = sessionLineage;
  const { purgeCards } = storage.documentCards;
  if (removesCards) storage.memories = pg.createPostgresMemoryStore({ ...options, hashSessionKey: sessionKey, purgeCards });
  const scope = { owner, namespace: null }, readSet = { owner, namespaces: [null] };
  const vectors = new Map([[diet, axis(0)], [alike, axis(0, { 1500: 0.1 })]].map(([text, vector]) => [text.toLowerCase(), vector]));
  function vectorOf(text) {
    const known = text.toLowerCase();
    if (!vectors.has(known)) vectors.set(known, axis(vectors.size));
    return Float32Array.from(vectors.get(known));
  }
  const service = createMemoryService({
    storage, config: { documentCards: { enabled: true } }, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    documentCardSessionKey: ({ client, sessionId }) => sessionKey(client, sessionId),
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    // Every line of a list is one memory.
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call(_, { input }) {
      sent.push(...input.messages.map(({ content }) => content));
      await f.meanwhile?.();
      return { items: input.messages.flatMap(({ content }, index) => lines(content).map(line =>
        ({ kind: "fact", content: line, confidence: 0.9, sourceIndices: [index] }))) };
    } },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(vectorOf) },
    embedQuery: { embedQuery: async (_, text) => ({ model: "fixture", vector: vectorOf(text) }) },
  });
  const rows = async (sql, values = []) => (await pool.query(sql, [owner, ...values])).rows;
  const read = work => uow.run(owner, { readOnly: true }, work);
  const nameOf = sessionId => sessionId.replace("mcp-save:", "");
  const names = list => list.map(row => nameOf(row.session_id ?? row.sessionId)).sort();
  const address = name => ({ client: "mcp", sessionId: `mcp-save:${name}`, eventId: `mcp-save:${name}` });
  const f = {
    owner, scope, pool, source, storage, service, key, named, reported, sent, rows, read,
    /** Somebody asks to save a text. It can wait before it is stored. */
    async admit(name, content, event = address(name)) {
      return (await service.enqueueCapture(scope,
        { ...event, messages: [{ id: event.eventId, role: "user", content, occurredAtMs: 1000 }] })).status;
    },
    async store(name, event = address(name)) {
      return (await service.runCapture(scope, event, event.client === "mcp" ? { document: true } : undefined)).status;
    },
    async save(name, content) {
      assert.equal(await f.admit(name, content), "accepted", name);
      assert.equal(await f.store(name), "done", name);
    },
    async say(name, content) {
      const event = { client: "capture", sessionId: name, eventId: name };
      assert.equal(await f.admit(name, content, event), "accepted", name);
      assert.equal(await f.store(name, event), "done", name);
    },
    /** What a host does when somebody wants one memory to be forgotten: the documents that it was made of stay, except the named ones. */
    async forget(text, ...documents) {
      named.splice(0, Infinity, ...documents.map(name => `mcp-save:${name}`));
      reported.length = 0;
      const [{ id }] = await rows("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [text]);
      await rows(`DELETE FROM core_memory_receipts WHERE user_id = $1 AND memory_id = $2 AND session_id <> ALL($3::text[])
        AND starts_with(session_id, 'mcp-save:')`, [id, named]);
      await rows(`UPDATE memories SET source_client = NULL, source_session_id = NULL WHERE user_id = $1 AND id = $2
        AND source_session_id <> ALL($3::text[]) AND starts_with(source_session_id, 'mcp-save:')`, [id, named]);
      assert.equal((await service.forget(scope, id, author)).status, "forgotten");
      return id;
    },
    /** Somebody wants one saved text to be erased. */
    async erase(name) {
      const { client, sessionId } = address(name);
      await uow.run(owner, { pauseLock: true }, async tx =>
        storage.raw.eraseSessions(tx, scope, await sessionLineage.provenClosure(tx, scope, [{ client, sessionId }])));
    },
    /** What each place still has, and what a mark says is forgotten. */
    async stored() {
      return {
        originals: names(await rows("SELECT session_id FROM raw_messages WHERE user_id = $1 AND content <> ''")),
        requests: names(await rows("SELECT session_id FROM capture_events WHERE user_id = $1 AND raw_request #>> '{messages,0,content}' <> ''")),
        marked: names(await rows("SELECT DISTINCT session_id FROM core_forgotten_sources WHERE user_id = $1")),
      };
    },
    /** What people and their agents see: originals, memories, and every card with the memories that it lists. */
    async shown() {
      const texts = new Map((await rows("SELECT id, text FROM memories WHERE user_id = $1")).map(({ id, text }) => [id, text]));
      return read(async tx => {
        const { items: originals } = await storage.raw.listRaw(tx, readSet, { cursor: null, limit: 50 });
        const { items: memories } = await storage.recent.recent(tx, readSet, { cursor: null, limit: 50 });
        const stored = await rows("SELECT id, embedding IS NOT NULL AS searchable FROM document_cards WHERE user_id = $1");
        const refs = stored.map(({ id }) => ({ type: "card", id, namespace: null }));
        const list = await storage.documentCards.list(tx, scope);
        const ids = list.map(({ id }) => id).sort();
        const visible = await storage.fence.assertVisible(tx, readSet, refs, "read");
        const fileable = await storage.documentCards.readFileableCards((sql, values) => pg.query(tx, sql, values), owner, refs.map(({ id }) => id));
        assert.deepEqual(visible.map(({ id }) => id).sort(), ids, "the fence shows the listed cards");
        assert.deepEqual([...fileable.keys()].sort(), ids, "the listed cards can be filed");
        assert.ok(stored.every(({ id, searchable }) => searchable || !ids.includes(id)), "the listed cards have a vector");
        for (const { id } of refs) {
          const card = await storage.documentCards.get(tx, scope, id);
          assert.deepEqual(card, list.find(card => card.id === id) ?? null);
        }
        return {
          originals: names(originals), memories: memories.map(({ text }) => text).sort(),
          cards: Object.fromEntries(list.map(({ sourceMessage, sourceMemories }) =>
            [nameOf(sourceMessage.sessionId), sourceMemories.map(({ id }) => texts.get(id)).sort()]).sort()),
        };
      });
    },
    async remembered() {
      return (await service.recent(scope, { cursor: null, limit: 50 })).items.map(({ text }) => text).sort();
    },
    /** The sources that a memory is shown with. */
    async sources(text) {
      const [{ id }] = await rows("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [text]);
      const [{ receipts }] = await read(tx => storage.hydrate.hydrate(tx, readSet, [{ type: "memory", id, namespace: null }], "recall"));
      return names(receipts);
    },
    async found(words, intent = "search") {
      const { segments } = await read(tx => storage.raw.raw(tx, readSet, words, intent, { limit: 20 }));
      return names(segments);
    },
  };
  return f;
}

const all = { memories: [calls, cats, diet, room].sort(), originals: ["about", "travel"],
  cards: { about: [calls, cats, diet].sort(), travel: [diet, room].sort() } };
for (const [name, { keyed = true, ...how }] of Object.entries({
  keyed: {}, keyless: { keyed: false }, "with a memory store that removes cards": { removesCards: true },
})) test(`a forgotten memory leaves the documents that it was made of, ${name}`, dbTest, async t => {
  const f = await open(t, { keyed, ...how });
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  await f.say("talk", `- ${diet}`);
  assert.deepEqual(await f.shown(), { ...all, originals: ["about", "talk", "travel"] });

  await f.forget(diet);
  // The conversation goes as before. The documents only lose the memory.
  const { marked, ...left } = await f.stored();
  assert.deepEqual(left, { originals: ["about", "travel"], requests: ["about", "travel"] });
  assert.ok(marked.every(name => name === "talk"));
  assert.deepEqual(await f.shown(), { memories: [calls, cats, room].sort(), originals: ["about", "travel"],
    cards: { about: [calls, cats].sort(), travel: [room] } });
  assert.deepEqual([await f.sources(calls), await f.sources(room)], [["about"], ["travel"]]);
  assert.deepEqual(await f.found("eat meat"), ["about", "travel"]);
  // The host can say which documents still say it. Without a key, a line of a list is not found.
  assert.deepEqual(f.reported.sort(), keyed ? ["mcp-save:about", "mcp-save:travel"] : []);
  // What an agent gets unasked never says something forgotten. Without a key, only the same text is found.
  assert.deepEqual(await f.found("client calls", "context"), keyed ? [] : ["about"]);
});

test("a memory that is hidden because it is alike leaves its document", dbTest, async t => {
  const f = await open(t);
  await f.save("about", documents.about);
  await f.save("party", `Party\n\nFood for the guests.\n- ${alike}\n- Twelve people said yes.`);
  await f.forget(diet);
  assert.deepEqual(await f.shown(), { memories: [calls, cats, "Twelve people said yes."].sort(), originals: ["about", "party"],
    cards: { about: [calls, cats].sort(), party: ["Twelve people said yes."] } });
});

for (const keyed of [true, false]) test(`a document that says nothing else is hidden and can still be erased, ${keyed ? "keyed" : "keyless"}`, dbTest, async t => {
  const f = await open(t, { keyed });
  const same = { copy: diet, spaced: `  I do  not eat\nMEAT. `, titled: `Food\n\n${diet}`, question: `What do I eat?\r\n\r\n${diet}` };
  // Another last mark, or none, does not make it another sentence.
  const stem = diet.slice(0, -1), marks = { bare: stem, loud: `Food\n\n${stem}！`, dots: `${stem}... ` };
  const more = { sentence: `Food. ${diet}`, paragraph: `I like to cook.\n\n${diet}`, list: `Food\n\n- ${diet}\n- ${room}` };
  await f.save("about", documents.about);
  for (const [name, content] of Object.entries({ ...same, ...marks, ...more })) await f.save(name, content);
  await f.forget(diet);
  const kept = ["about", ...Object.keys(more)].sort(), hidden = [...Object.keys(same), ...Object.keys(marks)];
  assert.deepEqual(f.reported.sort(), (keyed ? kept : ["paragraph", "sentence"]).map(name => `mcp-save:${name}`));
  const everything = [...kept, ...hidden].sort();
  assert.deepEqual(await f.stored(), { originals: everything, requests: everything, marked: hidden.sort() });
  const shown = await f.shown();
  assert.deepEqual([shown.originals, Object.keys(shown.cards).sort()], [kept, kept.filter(name => name in shown.cards)]);
  assert.ok(["about", "list"].every(name => name in shown.cards));
  assert.deepEqual(await f.found("eat meat"), kept);

  // The cards of the hidden ones are still there for whoever erases them.
  assert.deepEqual(await f.rows("SELECT source_session_id FROM document_cards WHERE user_id = $1 AND tombstoned"), []);
  for (const name of hidden) await f.erase(name);
  const { originals, requests } = await f.stored();
  assert.deepEqual([originals, requests], [kept, kept]);
});

test("a document that says nothing but a very short forgotten text is hidden", dbTest, async t => {
  const f = await open(t);
  await f.save("list", "Food\n\n- Tea\n- Bread");
  await f.save("short", "Food\n\nTea!");
  await f.forget("Tea");
  assert.deepEqual([(await f.stored()).marked, (await f.shown()).originals], [["short"], ["list"]]);
});

test("a forget searches the documents that it names", dbTest, async t => {
  const f = await open(t);
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  await f.save("other", `Office\n\nThe plants need water.\n- The key is under the desk.`);
  await f.forget(diet, "travel", "other");
  // What else a named document says can be cited by other memories, so its address is not denied. They stay, its original does not.
  assert.deepEqual(await f.stored(), { originals: ["about", "other"], requests: ["about", "other"], marked: [] });
  assert.deepEqual(await f.shown(), { memories: [calls, cats, room, "The key is under the desk."].sort(), originals: ["about", "other"],
    cards: { about: [calls, cats].sort(), other: ["The key is under the desk."] } });
  assert.deepEqual(f.reported, ["mcp-save:about"]);
});

for (const keyed of [true, false]) test(`a document that waits is stored after a forget, without the forgotten memory, ${keyed ? "keyed" : "keyless"}`, dbTest, async t => {
  const f = await open(t, { keyed });
  await f.save("travel", documents.travel);
  assert.equal(await f.admit("about", documents.about), "accepted");
  assert.equal(await f.admit("copy", `Food\n\n${diet}`), "accepted");
  await f.forget(diet);
  if (keyed) assert.deepEqual(f.reported.sort(), ["mcp-save:about", "mcp-save:travel"]);
  // The one that says nothing else is not kept for later.
  assert.deepEqual((await f.stored()).requests, ["about", "travel"]);
  assert.equal(await f.store("about"), "done");
  assert.equal(await f.store("copy"), "done");
  assert.deepEqual(await f.shown(), { memories: [calls, cats, room].sort(), originals: ["about", "travel"],
    cards: { about: [calls, cats].sort(), travel: [room] } });
});

test("a forget while the model reads a document counts", dbTest, async t => {
  const f = await open(t);
  await f.save("travel", documents.travel);
  f.meanwhile = async () => {
    f.meanwhile = undefined;
    await f.forget(diet);
  };
  await f.save("about", documents.about);
  assert.deepEqual(await f.shown(), { memories: [calls, cats, room].sort(), originals: ["about", "travel"],
    cards: { about: [calls, cats].sort(), travel: [room] } });
  assert.deepEqual(f.reported.sort(), ["mcp-save:about", "mcp-save:travel"]);
});

test("a forget that cannot read the key fails before it marks a document", dbTest, async t => {
  const f = await open(t, { fingerprintKeys: () => [] });
  await f.service.save(f.scope, diet, author, "fact");
  // An old memory like this one is only compared by its keyed fingerprint.
  const old = "The note in the shed says password: fixture-value.";
  await f.rows("UPDATE memories SET text = $2 WHERE user_id = $1", [old]);
  await f.rows(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    VALUES ('travel', $1, 'mcp', 'mcp-save:travel', 'mcp-save:travel', 'user', $2)`, [documents.travel]);
  await assert.rejects(f.forget(old), { code: "forget_key_unavailable" });
  assert.deepEqual((await f.stored()).marked, []);
});

for (const [where, keys] of Object.entries({ "the store of originals": {}, "any store": { fingerprintKeys: () => [] } })) {
  test(`a forget without the key in ${where} fails before it hides or empties anything`, dbTest, async t => {
    const f = await open(t, { readsKey: false, ...keys });
    await f.save("about", documents.about);
    assert.equal(await f.admit("travel", documents.travel), "accepted");
    await assert.rejects(f.forget(diet), { code: "forget_key_unavailable" });
    assert.deepEqual(await f.stored(), { originals: ["about"], requests: ["about", "travel"], marked: [] });
    assert.deepEqual(await f.rows("SELECT kind FROM core_suppression_facts WHERE user_id = $1"), []);
  });
}

test("a finished request without an original is not a document", dbTest, async t => {
  const f = await open(t);
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  await f.rows("DELETE FROM raw_messages WHERE user_id = $1 AND session_id = 'mcp-save:travel'");
  await f.forget(diet);
  assert.deepEqual(await f.stored(), { originals: ["about"], requests: ["about"], marked: ["travel"] });
  assert.deepEqual(f.reported, ["mcp-save:about"]);
});

for (const keyed of [true, false]) test(`a new version can be saved after a forget, ${keyed ? "keyed" : "keyless"}`, dbTest, async t => {
  const f = await open(t, { keyed });
  await f.save("about", documents.about);
  await f.forget(diet, "about");
  assert.deepEqual((await f.stored()).originals, []);
  f.sent.length = 0;
  await f.save("again", `About me\n\nI work as a designer.\n- ${diet}\n- ${room}`);
  assert.deepEqual(await f.shown(), { memories: [room], originals: ["again"], cards: { again: [room] } });
  assert.equal(f.sent.length, 1);
  // The forgotten sentence itself is refused, with a title as well.
  for (const [name, content] of [["alone", diet], ["titled", `Food\n\n${diet}`], ["bare", diet.slice(0, -1)], ["loud", `Food\n\n${diet.slice(0, -1)}!`]]) {
    f.sent.length = 0;
    assert.equal(await f.admit(name, content), "accepted");
    assert.equal(await f.store(name), "done");
    assert.deepEqual([f.sent, (await f.shown()).originals], [[], ["again"]]);
    assert.deepEqual((await f.stored()).requests, ["again"]);
  }
});

test("a forgotten document leaves other documents with the same title", dbTest, async t => {
  const f = await open(t);
  await f.save("may", `Minutes\n\nThe budget was approved.`);
  // A host can also write down the title and the whole text of what somebody deleted.
  await f.service.save(f.scope, "Minutes", author, "fact");
  await f.forget("Minutes", "may");
  await f.save("june", `Minutes\n\nThe office moves in August.\n- ${calls}`);
  assert.deepEqual(await f.shown(), { memories: [calls], originals: ["june"], cards: { june: [calls] } });
});

test("a document stays when somebody corrects the last mark of its memory", dbTest, async t => {
  const f = await open(t, { keyed: false });
  await f.save("bare", diet.slice(0, -1));
  const { item: { id, revision } } = await f.service.save(f.scope, diet, author, "fact");
  assert.equal((await f.service.correct(f.scope, id, revision, diet.slice(0, -1), author)).status, "saved");
  assert.deepEqual((await f.shown()).originals, ["bare"]);
  await f.save("later", `Food\n\n${diet.slice(0, -1)}`);
  assert.deepEqual((await f.shown()).originals, ["bare", "later"]);
});

test("a long document stays", dbTest, async t => {
  const f = await open(t);
  const long = `Log\n\n${Array.from({ length: 300 }, (_, index) => `Entry ${index} is about the garden.`).join(" ")}`;
  const longer = `Log\n\n${Array.from({ length: 2_100 }, (_, index) => `No ${index}.`).join(" ")}`;
  await f.save("about", documents.about);
  await f.save("long", long);
  await f.save("longer", longer);
  await f.forget(diet);
  assert.deepEqual((await f.shown()).originals, ["about", "long", "longer"]);
  await f.save("later", long);
  assert.deepEqual(Object.keys((await f.shown()).cards), ["about", "later", "long", "longer"]);
});

test("a document that says nothing but a forgotten text with a secret in it is hidden", dbTest, async t => {
  const f = await open(t);
  const phone = "Write to someone@example.net about the keys.";
  const list = `Contacts\n\nFor the new flat.\n- ${phone}\n- ${calls}`;
  await f.save("list", list);
  await f.save("twin", list);
  await f.save("alone", phone);
  await f.save("titled", `Keys\n\n${phone}`);
  const [{ text }] = await f.rows("SELECT text FROM memories WHERE user_id = $1 AND text LIKE 'Write to%'");
  assert.notEqual(text, phone);
  await f.forget(text);
  assert.deepEqual(await f.shown(), { memories: [calls], originals: ["list", "twin"], cards: { list: [calls], twin: [calls] } });
  assert.deepEqual(f.reported.sort(), ["mcp-save:list", "mcp-save:twin"]);
  assert.deepEqual(await f.found("keys"), ["list", "twin"]);
  assert.deepEqual(await f.found("keys", "context"), []);
  await f.save("later", `Contacts\n\nFor the hotel.\n- ${phone}\n- ${room}`);
  await f.save("again", phone);
  assert.deepEqual(await f.shown(), { memories: [calls, room].sort(), originals: ["later", "list", "twin"],
    cards: { later: [room], list: [calls], twin: [calls] } });
});

test("a document that says nothing but a sentence that was forgotten under the first mask rules is hidden", dbTest, async t => {
  const f = await open(t);
  // The first version of the rules took the date for a phone. Now it is kept.
  const dentist = "The dentist is on Wednesday (2026-12-30) at three.", masked = "The dentist is on Wednesday [REDACTED] at three.";
  const list = `Appointments\n\nFor the new flat.\n- ${dentist}\n- ${calls}`;
  await f.save("list", list);
  await f.save("alone", dentist);
  await f.save("titled", `Teeth\n\n${dentist}`);
  assert.equal((await f.rows("UPDATE memories SET text = $2, text_hash = $3 WHERE user_id = $1 AND text = $4 RETURNING id",
    [masked, sha(masked), dentist])).length, 1);
  await f.forget(masked);
  const { originals, memories } = await f.shown();
  assert.deepEqual([originals, memories], [["list"], [calls]]);
  await f.save("again", dentist);
  assert.deepEqual((await f.shown()).originals, ["list"]);
});

test("a row that a host writes for a forget counts in the same way", dbTest, async t => {
  const f = await open(t);
  for (const [name, content] of Object.entries({ ...documents, copy: diet, titled: `Food\n\n${diet}` })) await f.save(name, content);
  await f.say("talk", `The hotel asked. ${diet} They took a note.`);
  await f.say("chat", "The train leaves at noon.");
  const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(diet, f.key, pg.HOSTED_FINGERPRINT_LABELS);
  await f.rows(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, shingles, text_hmac, key_id, redaction_version)
    VALUES (gen_random_uuid(), $1, 'text', 'forget', $2, $3, $4, $5, $6, 2)`,
  [sha(diet), JSON.stringify(axis(0)), shingles, text_hmac, key_id]);
  const { originals, memories, cards } = await f.shown();
  // A conversation is still hidden for one sentence.
  assert.deepEqual([originals, memories], [["about", "chat", "travel"], [calls, cats, room].sort()]);
  assert.deepEqual(cards, { about: [calls, cats].sort(), travel: [room] });
  await f.save("later", `Later\n\nMore about me.\n- ${diet}\n- ${alike}\n- Mornings are best.`);
  assert.deepEqual((await f.shown()).cards.later, ["Mornings are best."]);
});

// Texts were once stored with the keys in them. A host's row for such a text has no plain digest, so no memory can be compared with it.
const label = `The label says ${["sk", "abcdefghijklmnopqrstuv"].join("-")} today.`;
async function withdrawLabel(t, origin) {
  const f = await open(t);
  await f.save("list", `Labels\n\nFor the workshop.\n- ${diet}\n- ${alike}\n- ${calls}`);
  await f.say("talk", `The parcel came. ${label} Nobody read it.`);
  await f.say("chat", "The train leaves at noon.");
  const [{ id, revision, embedding }] = await f.rows(`UPDATE memories SET text = $2, text_hash = $3 WHERE user_id = $1 AND text = $4
    RETURNING id, revision, embedding::text`, [label, sha(label), diet]);
  if (origin === "forget") await f.forget(label);
  else assert.equal((await f.service.correct(f.scope, id, revision, room, author)).status, "saved");
  f.hostRow = async ({ ago = 0, text = label, key = f.key, hash, vector = embedding } = {}) => {
    const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(text, key, pg.HOSTED_FINGERPRINT_LABELS);
    await f.rows(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, shingles, text_hmac, key_id, redaction_version, created_at)
      VALUES (gen_random_uuid(), $1, 'text', $2, $8, $3, $4, $5, $6, 1, clock_timestamp() - $7 * interval '1 ms')`,
    [origin, vector, shingles, text_hmac, key_id, ago, hash ?? `hmac:${text_hmac}`]);
  };
  return f;
}

for (const origin of ["forget", "edit"]) test(`a host's row for a text with a key in it hides nothing else, ${origin}`, dbTest, async t => {
  const views = [];
  // A host can give its row an earlier time, for what somebody saves first. With more than 64 vectors, the database compares them.
  for (const { rows = [], many = 0 } of [{}, { rows: [{}] }, { rows: [{ ago: 10 * 60_000 }], many: 70 }]) {
    const f = await withdrawLabel(t, origin);
    for (const row of rows) await f.hostRow(row);
    for (let i = 0; i < many; i++) {
      const text = `something else, number ${i}.`;
      await f.hostRow({ text, hash: sha(text), vector: JSON.stringify(axis(1000 + i)) });
    }
    const shown = await f.shown();
    await f.save("later", `Later\n\nFor the trip.\n- ${cats}`);
    await f.save("again", label);
    await f.say("again too", label);
    const { status } = await f.service.save(f.scope, "Mornings are best.", author, "fact");
    views.push({ status, shown, later: await f.shown(), found: await f.found("train"), remembered: await f.remembered() });
  }
  assert.deepEqual(views.slice(1), [views[0], views[0]]);
  // What is like a corrected text stays.
  const stays = origin === "forget" ? [calls] : [room, calls, alike];
  assert.deepEqual([views[0].status, views[0].shown.memories, views[0].remembered], ["saved", stays, [...stays, "Mornings are best.", cats].sort()]);
  assert.deepEqual([views[0].later.originals, views[0].later.cards.later], [["chat", "later", "list", ...(origin === "forget" ? [] : ["talk"])], [cats]]);
});

test("a host's row for a text with a key in it hides everything unless a fact covers it", dbTest, async t => {
  const f = await withdrawLabel(t, "forget");
  const another = await userFingerprintKey("another secret of the host", f.owner, pg.HOSTED_FINGERPRINT_LABELS);
  const [fact] = await f.rows("SELECT embedding::text, body, origin, slot FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text'");
  const change = ({ embedding, body, origin, slot }) => f.rows(`UPDATE core_suppression_facts SET embedding = $2, body = $3, origin = $4, slot = $5
    WHERE user_id = $1 AND kind = 'text'`, [embedding, JSON.stringify(body), origin, slot]);
  for (const [name, { row, other = {}, seen = [] }] of Object.entries({
    "the same": { seen: [calls] }, "another text": { row: { text: label.replace("today", "now") } }, "another key": { row: { key: another } },
    "a later forget": { row: { ago: -5 * 60_000 } }, "no vector": { other: { embedding: null } },
    "an edit": { other: { origin: "edit", body: { ...fact.body, origin: "edit" } } },
    "a team": { other: { body: { ...fact.body, namespace: "team" }, slot: fact.slot.replace("[null,", '["team",') } },
  })) {
    await change({ ...fact, ...other });
    assert.ok((await f.remembered()).includes(calls), name);
    await f.hostRow(row);
    assert.deepEqual(await f.remembered(), seen, name);
    await f.rows("DELETE FROM suppressions WHERE user_id = $1");
  }
});

for (const waits of [true, false]) test(`a forget leaves a document of more than 20,000 units, ${waits ? "waiting" : "stored"}`, dbTest, async t => {
  const f = await open(t);
  // Every "…" is stored as three dots: 19,114 units become 20,354.
  const long = `Log\n\n${Array.from({ length: 620 }, (_, index) => `Entry ${index} is about the garden…`).join(" ")}`;
  await f.save("about", documents.about);
  assert.equal(await f.admit("long", long), "accepted");
  if (!waits) assert.equal(await f.store("long"), "done");
  await f.forget(diet);
  assert.deepEqual((await f.stored()).requests, ["about", "long"]);
  if (waits) assert.equal(await f.store("long"), "done");
  assert.deepEqual((await f.shown()).originals, ["about", "long"]);
});

for (const keyed of [true, false]) test(`another memory that says the forgotten text is hidden, ${keyed ? "keyed" : "keyless"}`, dbTest, async t => {
  const f = await open(t, { keyed });
  await f.save("about", documents.about);
  const longer = `I work as a designer. ${diet}`, heard = `The cook knows it. ${diet}`;
  await f.save("travel", `Travel notes\n\nThings to tell a hotel.\n- ${longer}\n- ${room}\n- ${diet.slice(0, -1)}\n- ${heard}`);
  // This one was made of a conversation first. The document only says it too.
  assert.equal((await f.rows(`UPDATE memories SET source_client = 'capture', source_session_id = 'talk' WHERE user_id = $1 AND text = $2 RETURNING id`, [heard])).length, 1);
  // What somebody asked for in other words stays.
  const { item } = await f.service.save(f.scope, `Tell the cook: ${diet}`, author, "fact");
  await f.rows(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
    VALUES ($1, $2, 'mcp', 'mcp-save:travel', 'mcp-save:travel', 'user')`, [item.id]);
  await f.forget(diet);
  const { memories, cards } = await f.shown();
  assert.deepEqual([memories, cards.travel], [[calls, cats, room, item.text].sort(), [room]]);
  // It does not come back with a later document either, nor does a text that nobody has saved before.
  await f.save("later", `Later\n\nMore about me.\n- ${longer}\n- The door is green. ${diet}\n- ${diet.slice(0, -1)}\n- Mornings are best.`);
  assert.deepEqual((await f.shown()).cards.later, ["Mornings are best."]);
});

test("a memory that has the forgotten text in it is hidden, and one that is only alike stays", dbTest, async t => {
  const f = await open(t);
  const forgotten = [calls, "我不吃肉。", "Tea", "The rent is due on day 5.", "User doesn't eat meat.", "使用者用 Notion 記帳。", "5 days of leave are left.",
    "開會時間是下午3點。", "一月要去日本。", "喜歡喝咖啡。", "User likes sugar.", "Coffee", "愛喝茶。", "User is a non-smoker.",
    "例會是每週三。", "三餐都在外面吃。", "兩個孩子都要上課。", "每天吃藥。", "媽媽的電話是 0912-345-678。"];
  const say = [`She said that ${calls.slice(0, -1)} now.`, "CLIENT  CALLS are on Tuesday afternoon!", "他說我不吃肉，也不喝酒。", "tea.", "The rent is due on day 5. It is 900 a month.",
    "User doesn’t eat meat, and a low floor is better.", "使用者用Notion記帳，每個月底整理一次。",
    "User is a non\u2011smoker who asks for a quiet room.", "例會是每週三 10 點，在三樓。", "平時三餐都在外面吃，假日自己煮。", "12/26 兩個孩子都要上課。",
    "因為高血壓不得不每天吃藥，晚上量血壓。", "媽媽的電話是0912-345-678，白天比較好找。"];
  const alike = ["Client calls are on Friday afternoon.", "Client calls are on Tuesday afternoons.", "我不吃牛肉。", "Tea is served at four.",
    "The rent is due on day 5.5 of the plan.", "The rent is due on day 5/6 or later.", "15 days of leave are left.", "2.5 days of leave are left.",
    "開會時間是下午3點半在三樓。", "十一月要去日本。", "不喜歡喝咖啡。", "User likes sugar-free gum.", "Coffee is served at four.",
    "愛喝茶的人都認識他。"].sort();
  const lines = [...forgotten, ...say, ...alike].map(text => `- ${text}\n`);
  // One document gives at most five memories.
  for (let i = 0; i < lines.length; i += 5) await f.save(`list-${i}`, `List ${i}\n\n${lines.slice(i, i + 5).join("")}`);
  assert.equal((await f.remembered()).length, lines.length);
  for (const text of forgotten) await f.forget(text.replace("0912-345-678", "[REDACTED]"));
  assert.deepEqual(await f.remembered(), alike);
  // Somebody can still ask to save one of them.
  assert.equal((await f.service.save(f.scope, alike[0], author, "fact")).status, "duplicate");
});

test("a forgotten memory that is only a masked address hides no other", dbTest, async t => {
  const f = await open(t);
  await f.save("list", "Contacts\n\nFor the new flat.\n- The office address is office@example.net.");
  assert.equal((await f.service.save(f.scope, "someone@example.net", author, "fact")).status, "saved");
  await f.forget("[REDACTED]");
  assert.deepEqual(await f.remembered(), ["The office address is [REDACTED]."]);
});

for (const [keyed, said] of [[true, "Ask someone@example.net first."], [false, diet]]) {
  test(`a named document leaves no memory that says the forgotten text, ${keyed ? "with an address" : "keyless"}`, dbTest, async t => {
    const f = await open(t, { keyed });
    await f.save("list", `Contacts\n\nFor the new flat.\n- ${said}\n- ${calls}`);
    await f.save("letter", `Letter\n\nAbout me.\n- I work as a designer. ${said}\n- ${room}`);
    const forgotten = (await f.remembered()).find(text => text !== calls && text !== room && !text.startsWith("I work"));
    await f.forget(forgotten, "letter");
    const { originals, marked } = await f.stored();
    assert.deepEqual([originals, marked], [["list"], ["letter"]]);
    assert.deepEqual(await f.remembered(), [calls]);
  });
}

test("a forget compares the memories of every document that it erases", dbTest, async t => {
  const f = await open(t);
  const longer = `I work as a designer. ${diet}`;
  await f.save("about", documents.about);
  await f.save("travel", `Travel notes\n\nThings to tell a hotel.\n- ${diet}\n- ${longer}\n- ${room}`);
  const [{ id }] = await f.rows("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [diet]);
  assert.equal((await f.service.forget(f.scope, id, author)).status, "forgotten");
  assert.deepEqual((await f.stored()).originals, []);
  assert.ok(!(await f.remembered()).includes(longer));
});

test("another memory is hidden when the document says it in other words", dbTest, async t => {
  const f = await open(t);
  await f.save("about", documents.about);
  const words = "User does not eat meat.", longer = `User works as a designer. ${words}`;
  // The longer one first. Afterwards the old wording of the other one would refuse it.
  for (const [from, to] of [[cats, longer], [diet, words]]) {
    const [{ id, revision }] = await f.rows("SELECT id, revision FROM memories WHERE user_id = $1 AND text = $2", [from]);
    assert.equal((await f.service.correct(f.scope, id, revision, to, author)).status, "saved");
  }
  // An older memory has no receipt, only the document that it came from.
  await f.rows("DELETE FROM core_memory_receipts r USING memories m WHERE m.user_id = $1 AND m.text = $2 AND r.memory_id = m.id", [longer]);
  await f.forget(words);
  assert.deepEqual(await f.remembered(), [calls]);
});

test("a document that the host names is forgotten, with an address in the text", dbTest, async t => {
  const f = await open(t);
  const ask = "Ask someone@example.net first.";
  await f.save("list", `Contacts\n\nFor the new flat.\n- ${ask}\n- ${calls}`);
  // It has no line of a list, so no memory cites it.
  const letter = `Letter\n\nI moved last week. ${ask} The lift is broken.`;
  await f.save("letter", letter);
  assert.equal(await f.admit("draft", letter), "accepted");
  const [{ text }] = await f.rows("SELECT text FROM memories WHERE user_id = $1 AND text LIKE 'Ask %'");
  assert.notEqual(text, ask);
  await f.forget(text, "letter", "draft");
  assert.deepEqual(await f.stored(), { originals: ["list"], requests: ["list"], marked: ["draft", "letter"] });
  assert.equal(await f.store("draft"), "done");
  assert.deepEqual((await f.shown()).originals, ["list"]);
  assert.deepEqual(f.reported, ["mcp-save:list"]);
});

test("a forget searches the documents that it names, keyless", dbTest, async t => {
  const f = await open(t, { keyed: false });
  await f.save("travel", documents.travel);
  await f.save("letter", `Letter\n\nI work as a designer. ${diet} I live in the city.`);
  await f.forget(diet, "letter");
  assert.deepEqual((await f.shown()).originals, ["travel"]);
});

test("an amendment from a document does not say the forgotten text", dbTest, async t => {
  const f = await open(t);
  await f.save("about", documents.about);
  await f.save("menu", `Menu\n\nIdeas for the week.\n- ${room}`);
  const [{ id }] = await f.rows("SELECT id FROM document_cards WHERE user_id = $1 AND source_session_id = 'mcp-save:menu'");
  for (const [amendmentId, sentence] of [["diet", diet], ["told", `The hotel heard: ${diet.slice(0, -1)} at all.`], ["cats", cats]]) {
    assert.deepEqual(await f.storage.uow.run(f.owner, { pauseLock: true }, tx => f.storage.documentCards.amend(tx, f.scope, id, {
      amendmentId, date: "2026-12-24", sentence, quote: sentence,
      sourceMessage: { client: "mcp", sessionId: "mcp-save:about", messageId: "mcp-save:about" } })), { status: "inserted" });
  }
  await f.forget(diet);
  const { amendments } = await f.read(tx => f.storage.documentCards.get(tx, f.scope, id));
  assert.deepEqual(amendments.map(({ sentence }) => sentence), [cats]);
});

test("an amendment from a document does not say the forgotten text, keyless", dbTest, async t => {
  const f = await open(t, { keyed: false });
  await f.save("about", documents.about);
  await f.save("menu", `Menu\n\nIdeas for the week.\n- ${room}`);
  const [{ id }] = await f.rows("SELECT id FROM document_cards WHERE user_id = $1 AND source_session_id = 'mcp-save:menu'");
  const sentence = `I work as a designer. ${diet}`;
  assert.deepEqual(await f.storage.uow.run(f.owner, { pauseLock: true }, tx => f.storage.documentCards.amend(tx, f.scope, id, {
    amendmentId: "change", date: "2026-12-24", sentence, quote: sentence,
    sourceMessage: { client: "mcp", sessionId: "mcp-save:about", messageId: "mcp-save:about" } })), { status: "inserted" });
  await f.forget(diet);
  assert.deepEqual((await f.read(tx => f.storage.documentCards.get(tx, f.scope, id))).amendments, []);
});

test("a forget that fails and is tried again names the same documents", dbTest, async t => {
  const lists = [];
  const f = await open(t, { onDocuments(sessions) {
    lists.push(sessions);
    if (lists.length === 1) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
  } });
  await f.save("travel", documents.travel);
  await assert.rejects(f.forget(diet), { code: "storage_busy" });
  await f.forget(diet);
  assert.deepEqual(lists, [["mcp-save:travel"], ["mcp-save:travel"]]);
  assert.deepEqual(await f.remembered(), [room]);
});

test("the host learns only of documents that stay", dbTest, async t => {
  const f = await open(t);
  for (const [name, content] of Object.entries({ ...documents, letter: `Letter\n\nI moved last week. ${diet} The lift is broken.` })) await f.save(name, content);
  await f.rows(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, 'mcp', 'mcp-save:about', 'mcp-save:about')`);
  await f.forget(diet);
  assert.deepEqual((await f.shown()).originals, ["letter", "travel"]);
  assert.deepEqual(f.reported.sort(), ["mcp-save:letter", "mcp-save:travel"]);
});

for (const cites of [true, false]) test(`a forget erases ${cites ? "every document" : "only the document"} that its memory comes from, unless the host cut them off`, dbTest, async t => {
  const calls = [];
  const f = await open(t, { onDocuments: sessions => { calls.push(sessions); } });
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  const [{ id }] = await f.rows("SELECT id FROM memories WHERE user_id = $1 AND text = $2", [diet]);
  if (!cites) await f.rows("DELETE FROM core_memory_receipts WHERE user_id = $1 AND memory_id = $2", [id]);
  assert.equal((await f.service.forget(f.scope, id, author)).status, "forgotten");
  assert.deepEqual((await f.stored()).originals, cites ? [] : ["travel"]);
  // An empty list replaces the one of an earlier try.
  assert.deepEqual(calls, cites ? [[]] : [["mcp-save:travel"]]);
});

test("a topic keeps the other memory of a document that stays", dbTest, async t => {
  const f = await open(t);
  const page = { cursor: null, limit: 50 }, { placement, uow } = f.storage;
  await f.save("list", `Contacts\n\nFor the new flat.\n- Write to someone@example.net about the keys.\n- ${calls}`);
  const [{ id, revision }] = await f.rows("SELECT id, revision FROM memories WHERE user_id = $1 AND text = $2", [calls]);
  const { indexRevision } = await f.read(tx => placement.catalog(tx, f.scope, page));
  await uow.run(f.owner, { pauseLock: true }, tx => placement.applyPlacement(tx, f.scope,
    { indexRevision, memoryRevisions: [{ memoryId: id, revision }] },
    { items: [{ memoryId: id, parentIds: [], newL1: { title: "Work", parentL2Ids: [] } }] }));
  const [{ text }] = await f.rows("SELECT text FROM memories WHERE user_id = $1 AND text LIKE 'Write to%'");
  await f.forget(text);
  assert.deepEqual((await f.shown()).memories, [calls]);
  const { items } = await f.read(tx => placement.list(tx, f.scope, page));
  assert.deepEqual(items.map(({ title, memberCount }) => [title, memberCount]), [["Work", 1]]);
});

test("a mark from before still hides a document", dbTest, async t => {
  const f = await open(t);
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  await f.rows(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, 'mcp', 'mcp-save:about', 'mcp-save:about')`);
  // A memory with a marked source is hidden, although another document says it as well.
  assert.deepEqual(await f.shown(), { memories: [room], originals: ["travel"], cards: { travel: [room] } });
});

test("looking for missing marks again leaves documents", dbTest, async t => {
  for (const [wholeDocuments, marked] of [[true, ["copy"]], [false, ["about", "copy", "travel"]]]) {
    const f = await open(t);
    for (const [name, content] of Object.entries({ ...documents, copy: diet })) await f.save(name, content);
    await f.forget(diet);
    await f.rows("DELETE FROM core_forgotten_sources WHERE user_id = $1");
    await pg.reconcilePostgresForgottenSources(f.source, { wholeDocuments, fingerprintKeys: () => [f.key] });
    assert.deepEqual((await f.stored()).marked, marked);
  }
});

test("a conversation is judged by its sentences, whether documents are judged as a whole or not", dbTest, async t => {
  const views = [];
  for (const wholeDocuments of [true, undefined]) {
    const f = await open(t, { wholeDocuments });
    const event = { client: "capture", sessionId: "waiting", eventId: "waiting" };
    await f.service.save(f.scope, diet, author, "fact");
    await f.say("before", `The hotel asked.\n- ${diet}\n- ${calls}`);
    assert.equal(await f.admit("waiting", `The cook asked.\n- ${diet}\n- ${room}`, event), "accepted");
    await f.forget(diet);
    f.sent.length = 0;
    const statuses = [await f.store("waiting", event)];
    for (const [name, text] of [["after", `The guide asked.\n- ${diet}\n- ${cats}`], ["other", "- The train leaves at noon."]]) {
      const later = { client: "capture", sessionId: name, eventId: name };
      statuses.push(await f.admit(name, text, later), await f.store(name, later));
    }
    views.push({ statuses, sent: [...f.sent], ...await f.stored(), remembered: await f.remembered() });
  }
  assert.deepEqual(views[0], views[1]);
  // The forgotten memory was made of the first message as well. What else that message says stays.
  assert.deepEqual([views[0].sent, views[0].requests, views[0].remembered],
    [["- The train leaves at noon."], ["other"], [calls, "The train leaves at noon."]]);
});

test("documents are judged like conversations by default", dbTest, async t => {
  const f = await open(t, { wholeDocuments: undefined });
  for (const [name, content] of Object.entries(documents)) await f.save(name, content);
  await f.save("other", `Office\n\nThe plants need water.\n- The key is under the desk.`);
  await f.forget(diet);
  assert.deepEqual(await f.stored(), { originals: ["other"], requests: ["other"], marked: ["about", "travel"] });
  assert.deepEqual(f.reported, []);
  assert.equal(await f.admit("later", documents.about), "accepted");
  assert.equal(await f.store("later"), "done");
  assert.deepEqual((await f.shown()).originals, ["other"]);
});
