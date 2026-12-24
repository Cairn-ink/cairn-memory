import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { fingerprintLegacyCapture } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import * as pg from "../src/index.mjs";
import { readEntry, visibilityColumns } from "../src/memory-rows.mjs";
import { readVisibility, rowChecks } from "../src/memory-visibility.mjs";
import { retainedReceipts } from "../src/receipt-source.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A read-only row check reads brief facts once an owner has more than 64 forgotten vectors. A hosted forget stores two,
// so that is after 32 of them. Every read must then show what the same check shows with whole facts.

const sha = value => createHash("sha256").update(value).digest("hex");
const axis = index => Array.from({ length: 1536 }, (_, position) => Number(position === index));
const quoted = "The spare greenhouse key hangs behind the blue door.";

/** Distances to one forgotten vector. The matcher hides up to 0.2, plus a tolerance of a millionth. */
const distances = [0, 0.19, 0.2, 0.2000005, 0.2000015, 0.2005, 0.2015, 0.6];
/** Forgets that did not store two vectors: three in the host's row alone, which exempts a later explicit save, and one
 * core fact whose vector column is empty. A core forget of the quoted sentence would withhold the message that quotes it.
 * The tiny vector's squares vanish in single precision. */
const hostOnly = 200, hostQuoted = 201, bodyOnly = 202, tiny = 203;

/** A unit vector at this distance from forgotten vector `near`, and at distance 1 from every other one. */
function vectorAt(distance, near, own) {
  const values = axis(near), cosine = 1 - distance;
  values[near] = cosine;
  values[own] = Math.sqrt(1 - cosine * cosine);
  return values;
}

/** @param {{ source: any, pool: any }} database Shared by all the tests, and emptied for each. */
async function open({ source, pool }, vectorCount) {
  await pool.query("TRUNCATE users CASCADE");
  const read = [], uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, async query(...args) {
      const result = await connection.query(...args);
      for (const { rows = [] } of [result].flat()) for (const row of rows) if (typeof row.legacy === "boolean") read.push(row);
      return result;
    } };
  } });
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, true);
  const scope = { owner, namespace: null };
  const memories = distances.flatMap((distance, index) => ["plugin", "web"].map((kind, group) => ({
    id: `${kind}-${index}`, kind, distance, embedding: vectorAt(distance, index + 10 * group, 300 + index + 100 * group) })));
  memories.push(
    { id: "saved-after-host-only", kind: "web", embedding: vectorAt(0, hostOnly, 900) },
    { id: "captured-after-host-only", kind: "plugin", embedding: vectorAt(0.1, hostOnly, 901) },
    { id: "near-body-only", kind: "plugin", embedding: vectorAt(0.1, bodyOnly, 902) },
    { id: "beyond-body-only", kind: "plugin", embedding: vectorAt(0.3, bodyOnly, 903) },
    { id: "near-tiny", kind: "plugin", embedding: vectorAt(0.1, tiny, 904) },
    { id: "beyond-tiny", kind: "plugin", embedding: vectorAt(0.3, tiny, 905) },
    { id: "no-direction", kind: "plugin", embedding: Array(1536).fill(0) });
  for (const memory of memories) memory.text = `Note ${memory.id} on shelf ${sha(memory.id).slice(0, 6)}.`;
  const vectors = new Map(memories.map(({ text, embedding }) => [text.toLowerCase(), Float32Array.from(embedding)]));
  const vectorOf = text => vectors.get(text.toLowerCase()) ?? Float32Array.from(axis(1500));
  const service = createMemoryService({
    storage, config: {}, clock: assemblyClock(), contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    documentCardSessionKey: ({ client, sessionId }) => sessionKey(client, sessionId),
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, call: async (_, { input }) => ({ items: input.messages?.length
      ? [{ kind: "fact", content: "Tea is served at four.", confidence: 0.9, sourceIndices: input.messages.map((message, at) => message.index ?? at) }] : [] }) },
    embedder: { model: "fixture", dimensions: 1536, embed: async texts => texts.map(vectorOf) },
    embedQuery: { embedQuery: async (_, text) => ({ model: "fixture", vector: vectorOf(text) }) },
  });
  // One memory with two source messages. The second has a forgotten sentence inside a longer one, so no digest can
  // tell, only shingles.
  const event = { client: "capture", sessionId: "tea", eventId: "tea" };
  await service.enqueueCapture(scope, { ...event, messages: [
    { id: "plain", role: "user", content: "Tea is served at four.", occurredAtMs: 1000 },
    { id: "quoting", role: "user", content: `Tea is served at four, and ${quoted.slice(0, -1)} of the shed.`, occurredAtMs: 2000 },
  ] });
  assert.equal((await service.runCapture(scope, event)).status, "done");
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
    SELECT id, $1, text, encode(sha256(text::bytea), 'hex'), 'fact', embedding::vector, 'fixture', kind, now()
    FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS x(id, text, embedding, kind)`,
  [owner, memories.map(({ id }) => id), memories.map(({ text }) => text), memories.map(({ embedding }) => JSON.stringify(embedding)), memories.map(({ kind }) => kind)]);
  const hostRows = [hostOnly, hostQuoted, tiny]; // Together with bodyOnly, whose vector is not in a column, 4 vectors.
  for (const index of [...hostRows, bodyOnly, ...Array(vectorCount / 2 - 2).keys()]) {
    const text = index === hostQuoted ? quoted : `Forgotten sentence number ${index} is about crate ${index * 7 + 3}.`;
    const embedding = index === tiny ? axis(index).map(value => value * 1e-30) : axis(index);
    if (!hostRows.includes(index)) {
      const { fact, incarnation } = await predecessorFact(scope, { id: `gone-${index}`, scope, text, textHash: sha(text), createdAtMs: 1,
        embedding: { model: "fixture", vector: embedding } }, key, { sha256Hex: async value => sha(value) }, "forget");
      await uow.run(owner, {}, tx => storage.suppressions.writeFact(tx, fact, incarnation));
      if (index === bodyOnly) await pool.query("UPDATE core_suppression_facts SET embedding = NULL WHERE user_id = $1 AND kind = 'text' AND embedding = $2::vector",
        [owner, JSON.stringify(embedding)]);
    }
    if (index === bodyOnly) continue;
    const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(text, key, pg.HOSTED_FINGERPRINT_LABELS);
    await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, shingles, text_hmac, key_id, origin, redaction_version, created_at)
      VALUES (gen_random_uuid(), $1, 'text', $2, $3, $4, $5, $6, 'forget', 2, now() - interval '1 day')`,
    [owner, sha(text), JSON.stringify(embedding), shingles, text_hmac, key_id]);
  }
  const selection = { owner, namespaces: [null] };
  const reading = fn => uow.run(owner, { readOnly: true }, fn);
  const bound = tx => (sql, values) => pg.query(tx, sql, values);
  return { owner, scope, selection, pool, service, storage, key, uow, reading, bound, read, memories, sessionKey,
    /** The verdicts with whole facts. The package's own reader always loads those. */
    whole: () => reading(async tx => {
      const visibility = await pg.readVisibility(bound(tx), owner, sessionKey);
      const { rows } = await pg.query(tx, `SELECT ${visibilityColumns(false)} FROM memories WHERE user_id = $1`, [owner]);
      return new Map((await visibility.check(rows.map(row => readEntry(row, owner)))).map(({ memory, hidden }) => [memory.id, hidden]));
    }) };
}

test("row checks for an owner with many forgotten vectors", { ...migrationDbTest, timeout: 600_000 }, async t => {
  const database = await migrationDatabase(t);

  // One of these vectors is not in a column, and only the others count towards the limit.
  for (const [vectorCount, brief] of [[64, false], [66, true], [140, true]]) await t.test(`every read agrees with whole facts for ${vectorCount} forgotten vectors`, async () => {
    const f = await open(database, vectorCount);
    const verdicts = await f.whole();
    for (const { id, distance } of f.memories) if (distance !== undefined) assert.equal(verdicts.get(id), distance <= 0.2000005, id);
    assert.deepEqual(["saved-after-host-only", "captured-after-host-only", "near-body-only", "beyond-body-only", "near-tiny",
      "beyond-tiny", "no-direction"].map(id => verdicts.get(id)), [false, true, true, false, true, false, true]);

    f.read.length = 0;
    const { rows } = await f.pool.query("SELECT id, text FROM memories WHERE user_id = $1", [f.owner]);
    const shown = { opened: [], searched: [], recalled: [], found: [], context: [] };
    for (const { id, text } of rows) {
      const add = (name, items) => { if (items.some(item => (item.text ?? item.body).includes(text))) shown[name].push(id); };
      if ((await f.service.read(f.scope, { type: "memory", id })).status === "found") shown.opened.push(id);
      add("searched", (await f.service.recall(f.scope, text, { limit: 5, cursor: null, mode: "search" })).items);
      add("recalled", (await f.service.recall(f.scope, text, { limit: 5, cursor: null, mode: "plugin" })).items);
      add("found", (await f.service.find(f.scope, text, { kinds: ["memory"], limit: 5 })).memories);
      add("context", (await f.service.readContext({ owner: f.owner, namespaces: [null], accessGenerations: [1] },
        { query: text, types: ["memory"], intent: "current", raw: false, representation: "memory-compact-v1",
          deadlineMs: 5000, budget: { maxItems: 24, maxTokens: 1500 } })).assembly.items);
    }
    const pages = async list => { // Small pages, so that hidden memories fall inside and between them.
      const ids = [];
      for (let cursor = null; ;) {
        const page = await f.service[list](f.scope, { cursor, limit: 7 });
        ids.push(...page.items.map(item => item.id));
        if ((cursor = page.nextCursor) === null) return ids;
      }
    };
    const visible = rows.map(({ id }) => id).filter(id => !verdicts.get(id)).sort();
    for (const [name, ids] of Object.entries({ ...shown, recent: await pages("recent"), exported: await pages("exportMemories") })) {
      assert.deepEqual(ids.sort(), visible, name);
    }

    // Brief facts carry no vector or shingles, and a recall reads few whole facts: those near the memories it checks.
    f.read.length = 0;
    await f.service.recall(f.scope, f.memories.find(({ id }) => id === "beyond-body-only").text, { limit: 5, cursor: null, mode: "plugin" });
    const texts = f.read.filter(row => (row.kind ?? row.body.kind) === "text");
    const light = texts.filter(row => row.brief === true), whole = new Set(texts.filter(row => row.brief !== true).map(row => row.fact_id));
    assert.equal(light.length, brief ? 2 * vectorCount : 0);
    for (const { body } of light) assert.ok(!body.text?.embedding && !body.text?.shingles && !body.shingles && body.embedding !== null);
    assert.ok(brief ? whole.size < 30 : whole.size === vectorCount, String(whole.size));
  });

  await t.test("a forgotten vector without a direction hides every memory with a vector, as with whole facts", async () => {
    const f = await open(database, 80);
    await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, origin, created_at)
      VALUES ('zero', $1, 'text', $2, $3, 'forget', now())`, [f.owner, sha("zero"), JSON.stringify(Array(1536).fill(0))]);
    assert.ok([...(await f.whole()).values()].every(hidden => hidden));
    assert.deepEqual((await f.service.recent(f.scope, { cursor: null, limit: 50 })).items, []);
    assert.deepEqual((await f.service.recall(f.scope, f.memories[7].text, { limit: 5, cursor: null, mode: "search" })).items, []);
  });

  await t.test("a memory near more facts than one batch is compared with all of them", async () => {
    const f = await open(database, 4);
    const near = [300, 301].map(axis), since = String((Date.now() - 86_400_000) * 1000);
    await f.uow.run(f.owner, {}, async tx => {
      for (const [at, embedding] of near.entries()) for (let n = 0; n < 66; n++) {
        const digests = [{ alg: "sha256", keyId: null, pipeline: "core", redactionVersion: 1, value: sha(`gone ${at} ${n}`) }];
        await f.storage.suppressions.writeFact(tx, { ...f.scope, kind: "text", origin: "forget", mode: "full", actionId: `gone-${at}-${n}`,
          explicitSaveExemptAfterUs: since, text: { digests, embedding } }, sha(`action ${at} ${n}`));
      }
    });
    // All of those exempt a later explicit save. This row, which is read last, exempts none.
    await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, created_at)
      VALUES ('never', $1, 'text', $2, $3, now() - interval '1 day')`, [f.owner, sha("never"), JSON.stringify(near[0])]);
    await f.pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
      SELECT id, $1, id, encode(sha256(id::bytea), 'hex'), 'fact', embedding::vector, 'fixture', 'web', now()
      FROM unnest(ARRAY['saved-0', 'saved-1'], $2::text[]) AS x(id, embedding)`, [f.owner, near.map(vector => JSON.stringify(vector))]);
    const verdicts = await f.whole();
    const shown = new Set((await f.service.recent(f.scope, { cursor: null, limit: 50 })).items.map(({ id }) => id));
    assert.deepEqual(["saved-0", "saved-1"].map(id => [verdicts.get(id), shown.has(id)]), [[true, false], [false, true]]);
  });

  await t.test("source messages are still compared with every forgotten sentence", async () => {
    const f = await open(database, 80);
    const { rows: [tea] } = await f.pool.query("SELECT id FROM memories WHERE user_id = $1 AND text LIKE 'Tea%'", [f.owner]);
    const options = { hashSessionKey: f.sessionKey, fingerprintKeys: () => [f.key] };
    await f.reading(async tx => {
      const query = f.bound(tx), sources = async visibility =>
        (await retainedReceipts(query, f.scope, [tea.id], visibility, options)).receipts.get(tea.id)?.map(({ messageId }) => messageId);
      assert.deepEqual(await sources(await pg.readVisibility(query, f.owner, f.sessionKey)), ["plain"]);
      assert.deepEqual(await sources(await readVisibility(query, f.owner, f.sessionKey, undefined, undefined, rowChecks(tx))), ["plain"]);
      const [item] = await f.storage.hydrate.hydrate(tx, f.selection, [{ type: "memory", id: tea.id, namespace: null }], "read");
      assert.deepEqual(item.receipts.map(({ messageId }) => messageId), ["plain"]);
    });
  });

  await t.test("brief facts serve row checks only, and no other reader of the same transaction gets them", async () => {
    const f = await open(database, 80);
    await f.reading(async tx => {
      const cache = new Map(), query = f.bound(tx);
      const brief = await readVisibility(query, f.owner, f.sessionKey, cache, undefined, rowChecks(tx));
      const incoming = { text: quoted, textHash: sha(quoted), embedding: axis(hostQuoted) };
      for (const [name, use] of Object.entries({
        "facts for source messages, cards or topics": () => brief.selectedFacts([null]),
        "a new memory": () => brief.blocks(f.scope, incoming, "full"),
        "a new memory's conversation": () => brief.blocksSession(f.scope, { client: "capture", sessionId: "tea" }),
        "a subset of the facts": () => brief.restrictTo(new Set()),
      })) assert.throws(use, { code: "internal_error" }, name);
      const vectors = facts => facts.filter(({ fact }) => fact.kind === "text" && fact.text.embedding?.length === 1536).length;
      const other = await readVisibility(query, f.owner, f.sessionKey, cache);
      assert.equal(vectors(await brief.wholeFacts([null])), vectors(other.selectedFacts([null])));
      assert.equal(vectors(other.selectedFacts([null])), 80);
      assert.equal(other.blocks(f.scope, incoming, "full"), true);
    });
    // Two checks at once, and one after a failed read, must not take a memory for checked before its answer arrived.
    await f.reading(async tx => {
      let failures = 1;
      const query = (sql, values) => sql.includes("near.facts") && failures-- > 0 ? Promise.reject(new Error("lost")) : pg.query(tx, sql, values);
      const { rows } = await query(`SELECT ${visibilityColumns(false)} FROM memories WHERE user_id = $1 AND id = 'plugin-0'`, [f.owner]);
      const visibility = await readVisibility(query, f.owner, f.sessionKey, new Map(), undefined, rowChecks(tx));
      const hidden = async () => (await visibility.check(rows.map(row => readEntry(row, f.owner))))[0].hidden;
      // Any of the three can send the first query.
      const checks = await Promise.allSettled([hidden(), hidden(), hidden()]);
      const answers = checks.filter(({ status }) => status === "fulfilled");
      assert.deepEqual([...answers.map(({ value }) => value), await hidden()], [true, true, true]);
    });
    // A write sees newer rows in every statement, so it reads every fact whole.
    f.read.length = 0;
    const refs = f.memories.map(({ id }) => ({ type: "memory", id, namespace: null }));
    const allowed = await f.uow.run(f.owner, {}, tx => f.storage.fence.assertVisible(tx, f.selection, refs));
    const verdicts = await f.whole();
    assert.deepEqual(allowed.map(({ id }) => id).sort(), f.memories.map(({ id }) => id).filter(id => !verdicts.get(id)).sort());
    assert.ok(f.read.length > 0 && f.read.every(row => row.brief !== true));
  });
});
