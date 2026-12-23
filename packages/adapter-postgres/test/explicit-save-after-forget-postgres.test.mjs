import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { fingerprintLegacyCapture } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// People correct a memory by asking for the new one to be saved and the old one to be forgotten, in either order. The two are
// about the same thing, so their vectors are close. The new one has to be saved and shown, unless it is the forgotten text itself.

const dbTest = { ...migrationDbTest, timeout: 120_000 };
const minute = 60_000;
const forgotten = "The dentist appointment is on March 3 at ten.";
const moved = "The dentist appointment is on March 10 at ten.";
const other = "Invoices are paid on the first of the month.";
const agent = { kind: "mcp", client: null, sessionId: null };
const axis = (index, value = 1) => Object.assign(Array(1536).fill(0), { [index]: value });
/** Everything about the appointment is close to the forgotten text, but no two vectors are equal. */
const near = index => Object.assign(axis(0), { [index]: 0.1 });
const sha = text => createHash("sha256").update(text).digest("hex");

/** The memories that exist when the forget runs, and what is saved after it: [name, source kind, how long before the forget]. */
const memories = [
  ["long before by an agent", "mcp", 30 * minute], ["long before by hand", "web", 30 * minute],
  ["shortly before by an agent", "mcp", 9 * minute], ["shortly before by hand", "web", 9 * minute],
  ["after by an agent", "mcp"], ["after by hand", "web"],
  ["shortly before by itself", "plugin", 9 * minute], ["after by itself", "plugin"],
].map(([name, kind, ago], index) => ({ id: name.replaceAll(" ", "-"), kind, ago, text: `Dentist, saved ${name}: March 1${index}.`, embedding: near(index + 1) }));

async function open(t, { graceMs, keyed = true } = {}) {
  const { source, pool } = await migrationDatabase(t);
  const compared = [];
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(sql, values) {
      if (sql.includes("AS f(embedding vector(1536))")) compared.push(...JSON.parse(values.find(value => String(value).startsWith("[{"))));
      return connection.query(sql, values);
    } };
  } });
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, keyed, { explicitSaveGraceMs: graceMs });
  storage.conflicts = pg.createPostgresConflictEdgeStore();
  storage.capabilities = { ...storage.capabilities, conflictEdges: true };
  const scope = { owner, namespace: null };
  const vectors = new Map([[forgotten, axis(0)], [moved, near(20)], [other, axis(700)], ...memories.map(({ text, embedding }) => [text, embedding])]);
  const vectorOf = text => Float32Array.from([...vectors].find(([known]) => known.toLowerCase() === text.toLowerCase())?.[1] ?? axis(900));
  const service = createMemoryService({
    storage, config: {}, clock: assemblyClock(), contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    documentCardSessionKey: ({ client, sessionId }) => sessionKey(client, sessionId),
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, call: async (_, { input }) => ({
      items: (input.messages ?? []).map(({ content, index }, at) => ({ kind: "fact", content, confidence: 0.9, sourceIndices: [index ?? at] })) }) },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(vectorOf) },
    embedQuery: { embedQuery: async (_, text) => ({ model: "fixture", vector: vectorOf(text) }) },
  });
  const f = {
    owner, pool, scope, service, compared,
    async insert(rows) {
      await pool.query("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, 'health', 1, 'Health', 'health') ON CONFLICT DO NOTHING", [owner]);
      for (const { id, text, kind, embedding, ago = 0 } of rows) {
        await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
          VALUES ($1, $2, $3, $4, 'fact', $5, 'fixture', $6, clock_timestamp() - $7 * interval '1 ms')`,
        [id, owner, text, sha(text), JSON.stringify(embedding), kind, ago]);
        await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, attempts)
          SELECT user_id, id, revision, 'filed', 0 FROM memories WHERE user_id = $1 AND id = $2`, [owner, id]);
        await pool.query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
          SELECT user_id, id, 'health', revision FROM memories WHERE user_id = $1 AND id = $2`, [owner, id]);
      }
    },
    /** Forget the old text. A host that has a table of its own adds a row to it, `row` milliseconds before the forget. */
    async forget({ row } = {}) {
      await f.insert([{ id: "old", text: forgotten, kind: "web", embedding: axis(0), ago: 60 * minute }]);
      assert.equal((await service.forget(scope, "old", agent)).status, "forgotten");
      if (row !== undefined) await f.forgottenRow(row);
    },
    async forgottenRow(ago, text = forgotten, embedding = axis(0)) {
      const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(text, key, pg.HOSTED_FINGERPRINT_LABELS);
      await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, shingles, text_hmac, key_id, redaction_version, created_at)
        VALUES (gen_random_uuid(), $1, 'text', 'forget', $2, $3, $5, $6, $7, 2, CASE WHEN $4::float8 = '-infinity' THEN 'infinity'
          ELSE clock_timestamp() - $4 * interval '1 ms' END)`, [owner, sha(text.toLowerCase()), JSON.stringify(embedding), ago, shingles, text_hmac, key_id]);
    },
    /** With more than 64 forgotten vectors, the database compares them. */
    async forgetMany() {
      for (let index = 0; index < 70; index++) await f.forgottenRow(0, `Something else, number ${index}.`, axis(100 + index));
    },
    /** Every one of these memories contradicts the memory about invoices. */
    async relate(rows) {
      for (const { id } of rows) await uow.run(owner, { pauseLock: true }, tx => storage.conflicts.insert(tx, scope,
        { left: { id: "paid", revision: 1 }, right: { id, revision: 1 }, relation: "contradicts", source: "explicit-hint" }, 1));
    },
    async count() {
      f.compared.length = 0;
      return (await uow.run(owner, { readOnly: true }, tx => storage.placement.memoryCounts(tx, scope))).memoryCount;
    },
    /** What a conversation says is saved by itself. */
    async say(text) {
      const event = { client: "capture", sessionId: text, eventId: text };
      await service.enqueueCapture(scope, { ...event, messages: [{ id: "m1", role: "user", content: text, occurredAtMs: 1000 }] });
      await service.runCapture(scope, event);
      return (await pool.query("SELECT 1 FROM memories WHERE user_id = $1 AND text = $2", [owner, text])).rows.length > 0;
    },
    /** The memories that each kind of read shows. */
    async views() {
      const { rows } = await pool.query("SELECT id, text FROM memories WHERE user_id = $1 ORDER BY id", [owner]);
      const readSet = { owner, namespaces: [null] };
      const opened = [], related = [], context = [], found = [];
      for (const { id, text } of rows) {
        if ((await service.read(scope, { type: "memory", id })).status === "found") opened.push(id);
        const { items } = await service.recall(scope, text, { limit: 20, cursor: null, mode: "search" });
        if (items.some(item => item.id === id)) found.push(id);
        const { assembly } = await service.readContext({ owner, namespaces: [null], accessGenerations: [1] },
          { query: text, types: ["memory"], intent: "current", raw: false, representation: "memory-compact-v1", budget: { maxItems: 24, maxTokens: 1500 } });
        if (assembly.items.some(item => item.body.includes(text))) context.push(id);
      }
      return uow.run(owner, { readOnly: true }, async tx => {
        const { placement: topics, conflicts, vector, lexical, recent } = storage;
        const ids = list => [...list].sort();
        const members = async projection => (await topics.list(tx, scope, { cursor: null, limit: 20, ...(projection && { projection }) }))
          .items.flatMap(topic => topic.newestMemberIds);
        related.push(...(await conflicts.list(tx, scope, "paid")).map(edge => edge.memoryId));
        return {
          opened, context, found,
          recent: ids((await recent.recent(tx, readSet, { cursor: null, limit: 50 })).items.map(row => row.id)),
          exported: ids((await service.exportMemories(scope, { cursor: null, limit: 50 })).items.map(row => row.id)),
          vector: ids((await vector.vector(tx, readSet, Float32Array.from(axis(0)), "fixture", 50)).rows.map(row => row.ref.id)),
          lexical: ids((await lexical.lexical(tx, readSet, "dentist", 50)).rows.map(row => row.ref.id)),
          topic: ids(await members()), hostedTopic: ids(await members("hosted")),
          ofMemories: ids((await topics.forMemories(tx, scope, rows.map(row => row.id))).map(row => row.memoryId)),
          counted: (await topics.memoryCounts(tx, scope)).memoryCount,
          related: ids(related),
        };
      });
    },
  };
  return f;
}

const cases = [
  ["ten minutes before a forget count as after it", { graceMs: 10 * minute }, {}, 10 * minute],
  ["the forget itself is the limit by default", {}, {}, 0],
  ["a host's own row that is ten minutes older changes nothing", { graceMs: 10 * minute }, { row: 10 * minute }, 10 * minute],
  ["a host's own row that is not older is the limit", { graceMs: 10 * minute }, { row: 0 }, 0],
];
for (const many of [false, true]) for (const [name, options, host, grace] of cases) {
  test(`${name}, ${many ? "with many forgets" : "with one forget"}`, dbTest, async t => {
    const f = await open(t, options);
    const before = memories.filter(({ ago }) => ago !== undefined), after = memories.filter(({ ago }) => ago === undefined);
    await f.insert([{ id: "paid", text: other, kind: "plugin", embedding: axis(700), ago: 60 * minute }, ...before]);
    if (many) await f.forgetMany();
    await f.forget(host);
    await f.insert([...after, { id: "same-words", text: forgotten.toUpperCase(), kind: "mcp", embedding: near(30) }]);
    await f.relate([...before, ...after]);

    const shown = memories.filter(({ kind, ago = 0 }) => kind !== "plugin" && (ago === 0 || ago < grace)).map(({ id }) => id).sort();
    const all = [...shown, "paid"].sort();
    // A topic names its three newest memories.
    const newest = memories.filter(({ id }) => shown.includes(id)).reverse().map(({ id }) => id).concat("paid").slice(0, 3).sort();
    assert.deepEqual(await f.views(), { opened: all, context: all, found: all, recent: all, exported: all, vector: all, lexical: shown,
      topic: newest, hostedTopic: newest, ofMemories: all, counted: all.length, related: shown });
  });
}

for (const [name, host, saved] of [["by the engine", {}, "saved"], ["by the engine and in a host's own table", { row: 0 }, "saved"],
  ["at an unknown time in a host's own table", { row: -Infinity }, "suppressed"]]) {
  test(`what may be saved after a forget that is recorded ${name}`, dbTest, async t => {
    const f = await open(t, { graceMs: 10 * minute });
    await f.forget(host);
    // The forgotten text itself does not come back, and a conversation brings back nothing that is close to it.
    for (const text of [forgotten, forgotten.toUpperCase().replaceAll(" ", "  ")]) {
      assert.equal((await f.service.save(f.scope, text, agent, "fact")).status, "suppressed", text);
    }
    for (const text of [forgotten, moved]) assert.equal(await f.say(text), false, text);
    // Somebody who asks for the changed one gets it, and finds it.
    assert.equal((await f.service.save(f.scope, moved, agent, "fact")).status, saved);
    const { items } = await f.service.recent(f.scope, { cursor: null, limit: 50 });
    assert.deepEqual(items.map(row => row.text), saved === "saved" ? [moved] : []);
  });
}

// People and models add a last full stop, or leave it out. For the people who read it, that is the same sentence.
for (const [name, forget] of [["by the engine", f => f.forget()], ["in a host's own table only", f => f.forgottenRow(0)]]) {
  test(`a text that is forgotten ${name} does not come back with another last mark`, dbTest, async t => {
    const f = await open(t);
    await forget(f);
    const stem = forgotten.slice(0, -1);
    for (const text of [stem, `${stem}!`, `${stem}！`, `${stem}。`, `${stem}?`, `${stem}...`, `${stem} .`, stem.toUpperCase()]) {
      assert.equal((await f.service.save(f.scope, text, agent, "fact")).status, "suppressed", text);
    }
    assert.equal((await f.service.save(f.scope, `The note reads: ${stem}`, agent, "fact")).status, "saved");
  });
}

test("a text that is forgotten without a last mark does not come back with one", dbTest, async t => {
  const f = await open(t);
  const { item } = await f.service.save(f.scope, "牙醫約在三月三日早上十點", agent, "fact");
  assert.equal((await f.service.forget(f.scope, item.id, agent)).status, "forgotten");
  assert.equal((await f.service.save(f.scope, "牙醫約在三月三日早上十點。", agent, "fact")).status, "suppressed");
  assert.equal((await f.service.save(f.scope, "牙醫約在三月十日早上十點。", agent, "fact")).status, "saved");
});

test("a forgotten text does not come back with another last mark, keyless", dbTest, async t => {
  const f = await open(t, { keyed: false });
  const { item: { id } } = await f.service.save(f.scope, forgotten, agent, "fact");
  assert.equal((await f.service.forget(f.scope, id, agent)).status, "forgotten");
  assert.equal((await f.service.save(f.scope, forgotten.slice(0, -1), agent, "fact")).status, "suppressed");
});

test("a memory whose last mark somebody corrected is not forgotten", dbTest, async t => {
  const f = await open(t, { keyed: false });
  const { item: { id, revision } } = await f.service.save(f.scope, forgotten, agent, "fact");
  assert.equal((await f.service.correct(f.scope, id, revision, forgotten.slice(0, -1), agent)).status, "saved");
  const again = await f.service.save(f.scope, forgotten.slice(0, -1), agent, "fact");
  assert.deepEqual([again.status, again.item.id], ["duplicate", id]);
});

test("a topic read of many memories sends each forgotten vector once", dbTest, async t => {
  const f = await open(t, { graceMs: 10 * minute });
  await f.insert(memories.filter(({ ago }) => ago !== undefined));
  await f.pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
    SELECT 'note-' || n, $1, 'Note ' || n, encode(sha256(('Note ' || n)::bytea), 'hex'), 'fact',
      (SELECT array_agg((position = 1200 + n)::int::real ORDER BY position) FROM generate_series(1, 1536) position)::vector, 'fixture', 'plugin', now()
    FROM generate_series(1, 200) n`, [f.owner]);
  // Each forget is stored as an engine's fact and as a host's row.
  await f.forget({ row: 10 * minute });
  await f.insert([{ id: "old-invoice", text: other, kind: "plugin", embedding: axis(700) }]);
  assert.equal((await f.service.forget(f.scope, "old-invoice", agent)).status, "forgotten");
  await f.forgottenRow(10 * minute, other, axis(700));
  assert.equal(await f.count(), 202, "the notes, and what was asked for shortly before the forget");
  assert.deepEqual(f.compared.map(({ embedding }) => JSON.parse(embedding).indexOf(1)).sort(), [0, 700]);
});
