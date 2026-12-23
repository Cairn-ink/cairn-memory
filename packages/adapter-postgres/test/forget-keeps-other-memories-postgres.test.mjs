import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const dbTest = { ...migrationDbTest, timeout: 120_000 };
const author = { kind: "mcp", client: null, sessionId: null };
const inTalk = { kind: "plugin", client: "capture", sessionId: "talk" };
const shop = "The shop will be called Tangerine Harbor.";
const plants = "The office plants are watered on Thursdays.";
const invoices = "Marta pays the hosting invoices.";
const reading = "The reading group meets on the second floor.";
const canteen = "The canteen opens at eight.";
const renamed = "Our store takes the name Silver Quay instead.";
const turns = {
  m1: "First we settled what the shop is called.", m2: "Then we settled who waters the plants, and when.",
  m3: "Last we settled the invoices.", x1: "Elsewhere we talked about the reading group.",
  m4: "Later on we talked about the canteen.", x2: "Elsewhere someone brought up the shop again.",
  // One message that says three things, in the exact words of its memories or in nearly the same ones.
  all: `${shop} ${plants} ${invoices}`,
  near: "1. We agreed the office plants get watered on Thursdays from now on.\n2. The shop name is settled.\n3. Marta pays for hosting.",
  // Messages that say one thing only.
  only: plants, asked: `Please remember this for me: ${plants}`, twice: `OK. ${plants} ${plants}`,
  quoted: `${plants} The reading group moved upstairs.`,
  again: `Once more, so nobody forgets. ${plants} ${invoices}`, more: "One last round about the canteen and the plants.",
};
// Two memories that say the forgotten sentence next to something else, and one that is only a little like it.
const withShop = `${shop} ${plants}`, withCanteen = `${canteen} ${plants}`;
const alike = "Someone has to buy a watering can for the office plants.";
const extracted = { [turns.m1]: [shop], [turns.m2]: [plants], [turns.m3]: [invoices], [turns.x1]: [reading],
  [turns.m4]: [canteen], [turns.x2]: [shop], [turns.all]: [shop, plants, invoices], [turns.near]: [shop, plants, invoices],
  [turns.only]: [plants, canteen], [turns.asked]: [plants, canteen], [turns.twice]: [plants, canteen],
  [turns.again]: [plants, withShop, invoices], [turns.more]: [withCanteen, alike] };
const separately = [["talk", "m1"], ["talk", "m2"], ["talk", "m3"], ["other", "x1"]];
const everything = [invoices, plants, reading, shop].sort();
const kept = [invoices, reading, shop].sort();

/** Orthogonal vectors, except that the texts in `near` share one. The service embeds lower-case text. */
function vector(text, near) {
  const values = new Float32Array(1536);
  const [shared, ...others] = near.map(item => item.toLowerCase());
  let position = 7;
  for (const character of others.includes(text) ? shared : text) position = (position * 31 + character.codePointAt(0)) >>> 0;
  values[position % 1536] = 1;
  return values;
}

async function open(t, { keyed = false, column = true, near = [], siblings = false, said = separately } = {}) {
  const { source, pool } = await migrationDatabase(t);
  // The host owns this column. The engine's own schema does not declare it.
  if (column) await pool.query("ALTER TABLE suppressions ADD COLUMN subject_kind text");
  const uow = pg.createPostgresUnitOfWork(source);
  const { owner, storage, sessionKey } = await raceFixture(pool, uow, keyed, siblings ? { keepSiblingMemories: true } : {});
  storage.supersession = pg.createPostgresSupersessionStore();
  storage.conflicts = pg.createPostgresConflictEdgeStore();
  storage.capabilities = { ...storage.capabilities, supersession: true, conflictEdges: true };
  const scope = { owner, namespace: null };
  const service = createMemoryService({
    storage, config: { documentCards: { enabled: true } }, clock: assemblyClock(),
    documentCardSessionKey: ({ client, sessionId }) => sessionKey(client, sessionId),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call(_, { input }) {
      return { items: (input.messages ?? []).flatMap((message, at) => (extracted[message.content] ?? []).map(content =>
        ({ kind: "decision", content, confidence: 0.9, sourceIndices: [message.index ?? at] }))) };
    } },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(text => vector(text, near)) },
  });
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  let events = 0, minutes;
  const f = {
    owner, scope, pool, service, storage, uow, read,
    async say(sessionId, ...ids) {
      const client = sessionId.startsWith("mcp-save:") ? "mcp" : "capture";
      const event = { client, sessionId, eventId: `event-${++events}` };
      const messages = ids.map(id => ({ id, content: turns[id], role: "user", occurredAtMs: events * 1000 }));
      const { status } = await service.enqueueCapture(scope, { ...event, messages });
      return status === "accepted" ? (await service.runCapture(scope, event)).status : status;
    },
    async memory(text) {
      const { rows: [row] } = await pool.query("SELECT id, revision FROM memories WHERE user_id = $1 AND text = $2", [owner, text]);
      return row;
    },
    async forget(text) {
      return (await service.forget(scope, (await f.memory(text)).id, author)).status;
    },
    async recent() {
      return (await service.recent(scope, { cursor: null, limit: 50 })).items.map(row => row.text).sort();
    },
    /** File the shop memory in a topic, link a card to it, and let the reading memory contradict it.
     * A second card is made from the conversation's first message. */
    async place() {
      await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, 'l1', 1, 'Shop', 'shop')", [owner]);
      await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, attempts)
        SELECT user_id, id, revision, CASE WHEN text = $2 THEN 'filed' ELSE 'unfiled' END, 0 FROM memories WHERE user_id = $1
        ON CONFLICT DO NOTHING`, [owner, shop]);
      await pool.query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
        SELECT user_id, id, 'l1', revision FROM memories WHERE user_id = $1 AND text = $2`, [owner, shop]);
      const filed = await f.memory(shop);
      const card = { id: "notes", scope, origin: "manual", title: "", body: "Notes about the shop", date: null,
        sourceMessage: null, sourceMemories: [{ id: filed.id, revision: filed.revision }], sentences: [], stale: [] };
      const source = { client: "capture", sessionId: "talk", messageId: said[0][1] };
      const { card: made } = await buildDocumentCard({ id: source.messageId, role: "user", content: turns[source.messageId] },
        { scope, client: source.client, canonicalSessionKey: sessionKey(source.client, source.sessionId) });
      minutes = made.id;
      const hashed = value => ({ ...value, contentHash: createHash("sha256").update(value.body).digest("hex") });
      await uow.run(owner, { pauseLock: true }, async tx => {
        await storage.documentCards.put(tx, scope, hashed(card));
        await storage.documentCards.put(tx, scope, hashed({ ...card, id: minutes, origin: "router", title: made.title,
          body: made.body, sourceMessage: source, sourceMemories: [] }));
        await storage.conflicts.insert(tx, scope, { left: await f.memory(reading), right: filed,
          relation: "contradicts", source: "explicit-hint" }, 1);
      });
    },
    /** Every read a person or an agent can use, as the texts it shows. */
    async views() {
      const { rows } = await pool.query("SELECT id, text FROM memories WHERE user_id = $1", [owner]);
      const texts = new Map(rows.map(row => [row.id, row.text]));
      const named = ids => ids.map(id => texts.get(id)).sort();
      const opened = [], found = [], context = [];
      for (const { id, text } of rows) {
        if ((await service.read(scope, { type: "memory", id })).status === "found") opened.push(text);
        const { items } = await service.recall(scope, text, { limit: 5, cursor: null, mode: "search" });
        if (items.some(item => item.text === text)) found.push(text);
        const { assembly } = await service.readContext({ owner, namespaces: [null], accessGenerations: [1] },
          { query: text, types: ["memory"], intent: "current", raw: false, representation: "memory-compact-v1",
            budget: { maxItems: 24, maxTokens: 1500 } });
        if (assembly.items.some(item => item.body.includes(text))) context.push(text);
      }
      const { placement: topics, documentCards, conflicts } = storage;
      const members = async projection => (await read(tx => topics.list(tx, scope,
        { cursor: null, limit: 20, ...(projection && { projection }) }))).items.flatMap(topic => topic.newestMemberIds);
      const unfiled = await read(tx => topics.unfiled(tx, scope, { cursor: null, limit: 50 }));
      const { id: other } = await f.memory(reading);
      const cards = await read(tx => documentCards.visibilityInputs(tx, scope,
        ["notes", minutes].map(id => ({ type: "card", id, namespace: null }))));
      const visible = async card => card !== null && (await documentCardVisible(card)).visible;
      return {
        recent: await f.recent(), opened: opened.sort(), found: found.sort(), context: context.sort(),
        exported: (await service.exportMemories(scope, { cursor: null, limit: 50 })).items.map(row => row.text).sort(),
        topic: named(await members()), hostedTopic: named(await members("hosted")),
        unfiled: named(unfiled.items.map(item => item.id)), unfiledCount: unfiled.count,
        ofMemories: named((await read(tx => topics.forMemories(tx, scope, rows.map(row => row.id)))).map(row => row.memoryId)),
        counted: (await read(tx => topics.memoryCounts(tx, scope))).memoryCount,
        related: named((await read(tx => conflicts.list(tx, scope, other))).map(edge => edge.memoryId)),
        linkedCard: await visible(cards[0]), madeCard: await visible(cards[1]),
      };
    },
    async rows() {
      const { rows } = await pool.query(`SELECT session_id, origin, to_jsonb(s) ->> 'subject_kind' AS subject
        FROM suppressions s WHERE user_id = $1 AND kind = 'session' ORDER BY session_id, origin, subject NULLS LAST`, [owner]);
      return rows.map(row => `${row.session_id}/${row.origin}/${row.subject}`);
    },
    withhold(sessionId, origin, subject) {
      return pool.query(`INSERT INTO suppressions (id, user_id, kind, client, session_id, origin, subject_kind)
        VALUES (gen_random_uuid(), $1, 'session', 'capture', $2, $3, $4)`, [owner, sessionId, origin, subject]);
    },
    /** The same message proofs show that this conversation continues the talk. */
    async prove(sessionId) {
      const { rows: proofs } = await pool.query(`SELECT message_mac, content_mac FROM capture_raw_lineage
        WHERE user_id = $1 AND session_id = 'talk'`, [owner]);
      await uow.run(owner, { pauseLock: true }, tx => storage.sessionLineage.recordAnchors(tx, scope, { client: "capture", sessionId },
        proofs.map(row => ({ messageMac: row.message_mac, contentMac: row.content_mac }))));
    },
    async denied() {
      return (await pool.query("SELECT message_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY message_id", [owner]))
        .rows.map(row => row.message_id);
    },
    async raw() {
      return (await pool.query("SELECT message_id FROM raw_messages WHERE user_id = $1 ORDER BY message_id", [owner]))
        .rows.map(row => row.message_id);
    },
  };
  for (const [sessionId, id] of said) assert.equal(await f.say(sessionId, id), "done");
  return f;
}

/** What every read shows when these are the visible memories. The card made from the conversation goes with its text. */
function shows(texts) {
  const filed = texts.filter(text => text === shop);
  return { recent: texts, opened: texts, found: texts, context: texts, exported: texts, topic: filed, hostedTopic: filed,
    unfiled: texts.filter(text => text !== shop), unfiledCount: texts.length - filed.length, ofMemories: texts,
    counted: texts.length, related: filed, linkedCard: filed.length > 0, madeCard: texts.length === everything.length };
}

for (const keyed of [false, true]) test(`forgetting one memory keeps the conversation's others on every read, ${keyed ? "keyed" : "keyless"}`,
  dbTest, async t => {
    const f = await open(t, { keyed });
    await f.place();
    assert.deepEqual(await f.views(), shows(everything));
    assert.equal(await f.forget(plants), "forgotten");
    assert.deepEqual(await f.rows(), ["talk/forget/memory"]);
    assert.deepEqual(await f.views(), shows(kept));

    // The original text goes, its receipts stay withheld, and nothing later in the conversation is saved.
    assert.deepEqual(await f.raw(), ["x1"]);
    const { id, revision } = await f.memory(shop);
    const [item] = await f.read(tx => f.storage.hydrate.hydrate(tx, { owner: f.owner, namespaces: [null] },
      [{ type: "memory", id, namespace: null }], "read"));
    assert.equal(item.memory.text, shop);
    assert.deepEqual(item.receipts, []);
    assert.equal(await f.say("talk", "m4"), "blocked");
    assert.equal((await f.service.save(f.scope, canteen, inTalk, "fact")).status, "suppressed");

    // The other memories can still be edited and forgotten.
    const edited = "The shop will be called Tangerine Harbor Books.";
    assert.equal((await f.service.correct(f.scope, id, revision, edited, author)).status, "saved");
    assert.deepEqual(await f.recent(), [edited, invoices, reading].sort());
    assert.equal(await f.forget(invoices), "forgotten");
    assert.deepEqual(await f.rows(), ["talk/forget/memory"]);
    assert.deepEqual(await f.recent(), [edited, reading].sort());
  });

test("two memories forgotten together leave the third", dbTest, async t => {
  const f = await open(t);
  assert.deepEqual(await Promise.all([f.forget(plants), f.forget(invoices)]), ["forgotten", "forgotten"]);
  assert.deepEqual(await f.rows(), ["talk/forget/memory"]);
  assert.deepEqual(await f.recent(), [reading, shop].sort());
});

for (const keyed of [false, true]) test(`a memory of the conversation that says the forgotten sentence too is hidden with it, ${keyed ? "keyed" : "keyless"}`,
  dbTest, async t => {
    const f = await open(t, { keyed, siblings: true, said: [["talk", "m1"], ["talk", "again"], ["talk", "more"], ["other", "x1"]] });
    assert.deepEqual(await f.recent(), [alike, invoices, plants, reading, shop, withCanteen, withShop].sort());
    assert.equal(await f.forget(plants), "forgotten");
    assert.deepEqual(await f.rows(), ["talk/forget/memory"]);
    assert.deepEqual(await f.recent(), [alike, invoices, reading, shop].sort());
    for (const text of [withCanteen, withShop]) {
      assert.equal((await f.service.read(f.scope, { type: "memory", id: (await f.memory(text)).id })).status, "not_found");
    }
    // One of them says the next forgotten sentence as well.
    assert.equal(await f.forget(shop), "forgotten");
    assert.deepEqual(await f.recent(), [alike, invoices, reading].sort());
  });

for (const keyed of [false, true]) test(`it is hidden in another spelling and as a replaced version, ${keyed ? "keyed" : "keyless"}`, dbTest, async t => {
  const f = await open(t, { keyed, siblings: true, said: [["talk", "again"], ["talk", "more"], ["other", "x1"]] });
  const status = async id => (await f.service.read(f.scope, { type: "memory", id })).status;
  const wide = await f.memory(withCanteen), replaced = await f.memory(withShop);
  await f.pool.query("UPDATE memories SET text = $3 WHERE user_id = $1 AND id = $2",
    [f.owner, wide.id, `${canteen}\n\nＴｈｅ　ｏｆｆｉｃｅ plants  are\n watered on Thursdays．`]);
  assert.equal((await f.service.save(f.scope, renamed, inTalk, "decision",
    { relations: { replaces: { id: replaced.id, expectedRevision: replaced.revision } } })).status, "saved");
  assert.deepEqual([await status(wide.id), await status(replaced.id)], ["found", "found"]);
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual([await status(wide.id), await status(replaced.id)], ["not_found", "not_found"]);
  assert.deepEqual(await f.recent(), [alike, invoices, reading, renamed].sort());
});

test("a row for the whole conversation hides all of it, before or after one memory was forgotten", dbTest, async t => {
  const f = await open(t);
  await f.place();
  // Only a forget row with the exact mark keeps memories. Everything else reads as it always did.
  for (const [origin, subject] of [["forget", null], ["forget", "card"], ["forget", "Memory"], ["forget", ""],
    ["backfill", "memory"], [null, "memory"]]) {
    await f.withhold("talk", origin, subject);
    assert.deepEqual(await f.views(), shows([reading]), `${origin}/${subject}`);
    await f.pool.query("DELETE FROM suppressions WHERE user_id = $1", [f.owner]);
  }
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.views(), shows(kept));
  await f.withhold("talk", "forget", null);
  assert.deepEqual(await f.views(), shows([reading]));
});

test("forgetting one more memory leaves an earlier whole-conversation row in force", dbTest, async t => {
  const f = await open(t);
  await f.withhold("talk", "forget", null);
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.rows(), ["talk/forget/null"]);
  assert.deepEqual(await f.recent(), [reading]);

  // A backfilled row does not stop a forget from writing its own. That one covers the whole conversation too.
  await f.withhold("other", "backfill", null);
  assert.equal(await f.forget(reading), "forgotten");
  assert.deepEqual(await f.rows(), ["other/backfill/null", "other/forget/null", "talk/forget/null"]);
});

test("memories without receipts stay too, unless they nearly repeat the forgotten one", dbTest, async t => {
  const f = await open(t, { keyed: true, near: [plants, invoices] });
  await f.place();
  await f.pool.query("DELETE FROM core_memory_receipts WHERE user_id = $1", [f.owner]);
  assert.deepEqual(await f.views(), shows(everything));
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.views(), shows([reading, shop].sort()));
  await f.withhold("talk", "forget", null);
  assert.deepEqual(await f.views(), shows([reading]));
});

for (const [name, whole] of [["one forgotten memory", false], ["the whole conversation", true]]) {
  test(`a fork found after the forget inherits ${name}`, dbTest, async t => {
    const f = await open(t);
    assert.equal(await f.say("fork", "m4"), "done");
    assert.equal(await f.forget(plants), "forgotten");
    if (whole) await f.withhold("talk", "forget", null);
    assert.deepEqual(await f.recent(), [canteen, ...(whole ? [reading] : kept)].sort());

    await f.prove("fork");
    assert.deepEqual(await f.rows(), whole ? ["fork/forget/null", "talk/forget/memory", "talk/forget/null"]
      : ["fork/forget/memory", "talk/forget/memory"]);
    assert.deepEqual(await f.raw(), ["x1"]);
    assert.deepEqual(await f.recent(), whole ? [reading] : [canteen, ...kept].sort());
    assert.equal(await f.say("fork", "m4"), "blocked");
  });
}

test("a fork found after the forget also hides its memory that says the forgotten sentence", dbTest, async t => {
  const f = await open(t, { keyed: true });
  assert.equal(await f.say("fork", "more"), "done");
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.recent(), [...kept, alike, withCanteen].sort());
  await f.prove("fork");
  assert.deepEqual(await f.rows(), ["fork/forget/memory", "talk/forget/memory"]);
  assert.deepEqual(await f.recent(), [...kept, alike].sort());
});

for (const [name, near, returns] of [["another subject", [], true], ["nearly the same words", [renamed, shop], false]]) {
  test(`forgetting a replacement ${returns ? "brings back" : "keeps hiding"} the older version about ${name}`, dbTest, async t => {
    const f = await open(t, { keyed: true, near });
    const { id, revision } = await f.memory(shop);
    assert.equal((await f.service.save(f.scope, renamed, inTalk, "decision",
      { relations: { replaces: { id, expectedRevision: revision } } })).status, "saved");
    assert.deepEqual(await f.recent(), [invoices, plants, reading, renamed].sort());
    assert.equal(await f.forget(renamed), "forgotten");
    assert.deepEqual(await f.recent(), [invoices, plants, reading, ...(returns ? [shop] : [])].sort());
  });
}

test("the wording before an edit does not return when the edited memory is forgotten", dbTest, async t => {
  const f = await open(t, { keyed: true });
  const { id, revision } = await f.memory(shop);
  assert.equal((await f.service.correct(f.scope, id, revision, renamed, author)).status, "saved");
  assert.equal(await f.forget(renamed), "forgotten");
  assert.deepEqual(await f.recent(), [invoices, plants, reading].sort());
  assert.equal(await f.say("other", "x2"), "done");
  assert.deepEqual(await f.recent(), [invoices, plants, reading].sort());
});

const inOneMessage = [["talk", "all"], ["other", "x1"]];

for (const keyed of [false, true]) for (const message of keyed ? ["all", "near"] : ["all"]) {
  test(`memories from one message outlive a forgotten one, ${message === "all" ? "exact" : "similar"} words, ${keyed ? "keyed" : "keyless"}`,
    dbTest, async t => {
      const f = await open(t, { keyed, siblings: true, said: [["talk", message], ["other", "x1"]] });
      await f.place();
      assert.deepEqual(await f.views(), shows(everything));
      assert.equal(await f.forget(plants), "forgotten");
      assert.deepEqual(await f.denied(), []);
      assert.deepEqual(await f.views(), shows(kept));

      // The message itself is gone from every copy, and sending it again saves nothing and hides nothing.
      const { rows: [ledger] } = await f.pool.query(`SELECT string_agg(raw_request::text, '') AS text FROM capture_events
        WHERE user_id = $1 AND session_id = 'talk'`, [f.owner]);
      const { items: exported } = await f.service.exportMemories(f.scope, { cursor: null, limit: 50 });
      const outputs = [ledger.text, inspect(exported, { depth: null, maxStringLength: null })];
      for (const text of kept) {
        const { status, item, receipts } = await f.service.read(f.scope, { type: "memory", id: (await f.memory(text)).id });
        assert.deepEqual([status, item.text], ["found", text]);
        assert.deepEqual(receipts.map(receipt => receipt.messageId), text === reading ? ["x1"] : []);
      }
      for (const output of outputs) for (const text of [turns[message], plants]) assert.equal(output.includes(text), false);
      assert.deepEqual(await f.raw(), ["x1"]);
      assert.equal(await f.say("talk", message), "blocked");
      assert.deepEqual(await f.denied(), []);
      assert.deepEqual(await f.views(), shows(kept));

      // Each of the others can be forgotten in turn.
      assert.equal(await f.forget(shop), "forgotten");
      assert.deepEqual(await f.recent(), [invoices, reading].sort());
    });
}

for (const client of ["mcp", "chatgpt"]) {
  test(`one explicit save keeps its other memories, filed under ${client}`, dbTest, async t => {
    const f = await open(t, { siblings: true, said: [["mcp-save:one", "all"], ["other", "x1"]] });
    await f.pool.query(`UPDATE memories SET source_kind = 'mcp', source_client = $2
      WHERE user_id = $1 AND source_session_id = 'mcp-save:one'`, [f.owner, client]);
    assert.deepEqual(await f.recent(), everything);
    assert.equal(await f.forget(plants), "forgotten");
    assert.deepEqual(await f.rows(), ["mcp-save:one/forget/memory"]);
    assert.deepEqual(await f.denied(), []);
    assert.deepEqual(await f.raw(), ["x1"]);
    assert.deepEqual(await f.recent(), kept);
  });
}

test("memories from one message are hidden together unless the host keeps them", dbTest, async t => {
  const f = await open(t, { said: inOneMessage });
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.denied(), ["all"]);
  assert.deepEqual(await f.recent(), [reading]);
});

for (const [message, keyed] of [["only", false], ["only", true], ["asked", true], ["twice", false], ["twice", true]]) {
  test(`a message with nothing but the forgotten sentence hides its other memory, ${message}, ${keyed ? "keyed" : "keyless"}`,
    dbTest, async t => {
      const f = await open(t, { keyed, siblings: true, said: [["talk", message], ["other", "x1"]] });
      assert.deepEqual(await f.recent(), [canteen, plants, reading].sort());
      assert.equal(await f.forget(plants), "forgotten");
      assert.deepEqual(await f.denied(), [message]);
      assert.deepEqual(await f.recent(), [reading]);
    });
}

test("forgetting a separate save hides the memories of every message that repeats it", dbTest, async t => {
  const f = await open(t, { siblings: true, said: [["talk", "m1"], ["other", "x1"]] });
  assert.equal(await f.say("later", "all"), "done");
  await f.pool.query("DELETE FROM memories WHERE user_id = $1 AND text = $2", [f.owner, plants]);
  assert.equal((await f.service.save(f.scope, plants, author, "fact")).status, "saved");
  assert.deepEqual(await f.recent(), everything);
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.denied(), ["all"]);
  assert.deepEqual(await f.recent(), [reading]);
});

test("a second source that repeats the forgotten sentence still hides the memory", dbTest, async t => {
  const f = await open(t, { siblings: true, said: [...inOneMessage, ["other", "quoted"]] });
  await f.pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, core_occurred_at_ms)
    VALUES ($1, $2, 'capture', 'other', 'quoted', 'user', 3000)`, [f.owner, (await f.memory(shop)).id]);
  assert.deepEqual(await f.recent(), everything);
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.denied(), ["quoted"]);
  assert.deepEqual(await f.recent(), [invoices, reading].sort());
});

test("a message denied earlier stays denied after one more forget", dbTest, async t => {
  const f = await open(t, { siblings: true, said: [...inOneMessage, ["talk", "m4"]] });
  await f.pool.query(`INSERT INTO core_forgotten_sources (user_id, core_namespace, client, session_id, message_id)
    VALUES ($1, NULL, 'capture', 'talk', 'all')`, [f.owner]);
  assert.deepEqual(await f.recent(), [canteen, reading].sort());
  assert.equal(await f.forget(canteen), "forgotten");
  assert.deepEqual(await f.denied(), ["all"]);
  assert.deepEqual(await f.recent(), [reading]);
});

test("an uncertain comparison still hides the message's other memories", dbTest, async t => {
  const f = await open(t, { siblings: true, said: [["other", "x1"]] });
  // More sentences than the scan compares, and none of them repeats the memory word for word.
  turns.long = `We settled the watering of the office plants. ${"Go on. ".repeat(2_100)}`;
  extracted[turns.long] = [plants, invoices];
  assert.equal(await f.say("talk", "long"), "done");
  assert.deepEqual(await f.recent(), [invoices, plants, reading].sort());
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.denied(), ["long"]);
  assert.deepEqual(await f.recent(), [reading]);
});

test("a database without the host's column keeps withholding the whole conversation", dbTest, async t => {
  const f = await open(t, { column: false });
  assert.equal(await f.forget(plants), "forgotten");
  assert.deepEqual(await f.rows(), ["talk/forget/null"]);
  assert.deepEqual(await f.recent(), [reading]);
});

test("a marked row has no core fact form", () => {
  const row = { kind: "session", origin: "forget", created_at_us: "1", client: "capture", session_id: "talk" };
  const rows = [{ ...row, id: "marked", subject_kind: "memory" }, { ...row, id: "whole", subject_kind: null }];
  const { facts, uncopyable } = pg.legacySuppressionsToFacts(rows, "owner");
  assert.deepEqual(facts.map(fact => [fact.kind, fact.session]), [["session", { client: "capture", sessionId: "talk" }]]);
  assert.deepEqual(uncopyable, ["marked"]);
});
