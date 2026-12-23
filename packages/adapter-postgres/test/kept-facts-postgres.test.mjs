import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { fingerprintLegacyCapture } from "../../core/src/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import * as pg from "../src/index.mjs";
import { readEntry, visibilityColumns } from "../src/memory-rows.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// Sorting a batch takes several transactions, and each compares rows with everything the owner forgot. With kept facts those
// records are read once for the whole job. That is right only if every check still says what a new read would say then.

const sha = value => createHash("sha256").update(value).digest("hex");
const dbTest = { ...migrationDbTest, timeout: 300_000 };
/** Points at one forgotten vector, and at this cosine distance from it. */
const vectorAt = (index, distance = 0) => Array.from({ length: 1536 }, (_, position) =>
  position === index ? 1 - distance : position === 1000 + index ? Math.sqrt(1 - (1 - distance) ** 2) : 0);
const pump = 4, sentence = index => index === pump ? "The harbour pump needs a new brass fitting by June."
  : `Crate ${index} went to the ${["north", "south"][index % 2]} barn on day ${index * 7 + 3}.`;
/** Which records a statement reads: all of them whole, all of them brief, some that are near a row, or all for source texts. */
const kindOf = sql => sql.includes("body #- '{text,embedding}' AS body") ? "texts" : !sql.includes("needs_digests") ? undefined
  : sql.includes("AS brief") ? "brief" : sql.includes("fact_id = ANY($2") ? "near" : "whole";
const FORGOTTEN = 90, NEAR = [0, 1, 2, 3, 70, 71];

let pool, source;
const cleanups = [];
before(async () => {
  if (!migrationDbTest.skip) ({ pool, source } = await migrationDatabase({ after: cleanup => cleanups.push(cleanup) }));
});
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

/** An owner who forgot many things, with memories close to some of them. */
async function open() {
  const sent = [], fail = { next: false }, uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, async query(sql, values) {
      if (fail.next && sql.includes("needs_digests")) { fail.next = false; throw new Error("the connection was lost"); }
      sent.push(sql);
      return connection.query(sql, values);
    } };
  } });
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, true);
  const scope = { owner, namespace: null };
  for (let index = 0; index < FORGOTTEN; index++) {
    const text = sentence(index);
    // The second half only has the host's row.
    if (index < FORGOTTEN / 2) {
      const { fact, incarnation } = await predecessorFact(scope, { id: `gone-${index}`, scope, text, textHash: sha(text), createdAtMs: 1,
        embedding: { model: "fixture", vector: vectorAt(index) } }, key, { sha256Hex: async value => sha(value) }, "forget");
      await uow.run(owner, {}, tx => storage.suppressions.writeFact(tx, fact, incarnation));
      continue;
    }
    const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(text, key, pg.HOSTED_FINGERPRINT_LABELS);
    await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, shingles, text_hmac, key_id, origin, redaction_version, created_at)
      VALUES (gen_random_uuid(), $1, 'text', $2, $3, $4, $5, $6, 'forget', 2, now())`,
    [owner, sha(text), JSON.stringify(vectorAt(index)), shingles, text_hmac, key_id]);
  }
  const memories = [...NEAR.map(index => [`near-${index}`, vectorAt(index, 0.1)]), ["far", vectorAt(500)]];
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
    SELECT $1 || id, $1, id, encode(sha256(id::bytea), 'hex'), 'fact', embedding::vector, 'fixture', 'plugin', now()
    FROM unnest($2::text[], $3::text[]) AS x(id, embedding)`,
  [owner, memories.map(([id]) => id), memories.map(([, vector]) => JSON.stringify(vector))]);
  const entries = async query => (await query(`SELECT ${visibilityColumns(false)} FROM memories WHERE user_id = $1 ORDER BY id COLLATE "C"`, [owner]))
    .rows.map(row => readEntry(row, owner));
  const names = checked => checked.filter(({ hidden }) => hidden).map(({ id, memory }) => (id ?? memory.id).slice(owner.length));
  return {
    owner, scope, storage, uow, key, sessionKey, fail,
    reads: () => sent.splice(0).flatMap(sql => kindOf(sql) ?? []),
    run: (options, fn) => uow.run(owner, options, tx => fn((sql, values) => pg.query(tx, sql, values), tx)),
    fresh: async query => names(await (await pg.readVisibility(query, owner, sessionKey)).check(await entries(query))),
    check: async (query, keptFacts) => names(await pg.checkRows(query, owner, await entries(query), { hashSessionKey: sessionKey, keptFacts })),
  };
}

const hiddenAtFirst = NEAR.map(index => `near-${index}`);
const one = (table, index) => table === "suppressions"
  ? ["user_id = $1 AND text_hash = $2", sha(sentence(index))] : ["user_id = $1 AND body #>> '{sourceMemory,id}' = $2", `gone-${index}`];
/** Take a record out of its table, and put it back later, perhaps with something else in it. */
async function remove(owner, table, index) {
  const [where, value] = one(table, index);
  const { rows } = await pool.query(`DELETE FROM ${table} f WHERE ${where} RETURNING to_jsonb(f) AS record`, [owner, value]);
  assert.equal(rows.length, 1, `${table} ${index}`);
  return changes => pool.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1)`, [{ ...rows[0].record, ...changes }]);
}
/** Store a message that says one of the forgotten sentences. The answer tells whether a reader may see it. */
async function storedMessage({ owner, key, sessionKey }, keptFacts) {
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    VALUES ($1, $1, 'capture', 'open', 'said', 'user', $2)`, [owner, sentence(pump)]);
  const readTexts = pg.createRawVisibility({ lineageSecret: "fixture-secret", fingerprintKeys: () => [key], hashSessionKey: sessionKey, keptFacts });
  return async query => (await (await readTexts(query, owner, null)).visibleBatch([{ ref: { type: "raw", namespace: null, id: owner },
    client: "capture", sessionId: "open", messageId: "said", role: "user", occurredAtMs: 1, content: sentence(pump), score: 0 }])).length === 1;
}
const aim = (owner, index, vector) => ["UPDATE suppressions SET embedding = $3 WHERE user_id = $1 AND text_hash = $2",
  [owner, sha(sentence(index)), JSON.stringify(vector)]];

// [what happens before the job, what another connection does during it, what is hidden afterwards]
const changes = {
  "something else is forgotten": [f => remove(f.owner, "core_suppression_facts", 1), (f, back) => back(), hiddenAtFirst],
  "the host's own table gets a record": [f => remove(f.owner, "suppressions", 70), (f, back) => back(), hiddenAtFirst],
  "a forget is taken back": [null, f => remove(f.owner, "core_suppression_facts", 2), hiddenAtFirst.filter(name => name !== "near-2")],
  "the host takes one back": [null, f => remove(f.owner, "suppressions", 71), hiddenAtFirst.filter(name => name !== "near-71")],
  "a record changes": [null, f => pool.query(...aim(f.owner, 70, vectorAt(500))), ["far", ...hiddenAtFirst].filter(name => name !== "near-70")],
  "the host's records stop counting": [null, f => pool.query("UPDATE core_owner_state SET legacy_writes_reconciled = true WHERE user_id = $1",
    [f.owner]), hiddenAtFirst.filter(name => !/7[01]/.test(name))],
  "the records are not ready any more": [null, f => pool.query("UPDATE core_owner_state SET legacy_facts_ready = false WHERE user_id = $1",
    [f.owner]), "ineligible"],
  "a record can no longer be read": [null, f => pool.query("UPDATE core_suppression_facts SET slot = 'spoiled' WHERE user_id = $1 AND body #>> '{sourceMemory,id}' = 'gone-3'",
    [f.owner]), "ineligible"],
};
for (const [name, [prepare, change, expected]] of Object.entries(changes)) {
  test(`kept facts decide what a new read decides when ${name}`, dbTest, async () => {
    const f = await open(), back = await prepare?.(f), keptFacts = pg.createKeptFacts();
    const answers = async query => {
      const [fresh, kept] = [await f.fresh(query).catch(({ code }) => code), await f.check(query, keptFacts).catch(({ code }) => code)];
      assert.deepEqual(kept, fresh);
      return kept;
    };
    // In a write, the second statement already sees what another connection committed after the first one.
    let first;
    const outcome = await f.run({}, async query => {
      first = await answers(query);
      assert.deepEqual(await answers(query), first);
      // The first check read them, the second only asked.
      assert.deepEqual(f.reads(), ["whole", "whole", "whole"]);
      await change(f, back);
      return answers(query);
    }).catch(({ code }) => code);
    assert.deepEqual(outcome, expected);
    assert.notDeepEqual(first, expected);
    assert.deepEqual(await f.run({ readOnly: true }, answers).catch(({ code }) => code), expected);
  });
}

test("the job's own transaction can change a record twice", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts();
  await f.run({}, async query => {
    for (const [vector, hidden] of [[vectorAt(500), "far"], [vectorAt(600), null], [vectorAt(500), "far"]]) {
      await query(...aim(f.owner, 70, vector));
      assert.deepEqual(await f.check(query, keptFacts), [...hidden ? [hidden] : [], ...hiddenAtFirst.filter(name => name !== "near-70")]);
    }
  });
});

test("a record that takes the place of an older one is another record", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts(), last = FORGOTTEN - 1;
  const check = () => f.run({ readOnly: true }, query => f.check(query, keptFacts));
  const place = async () => (await pool.query("SELECT id, ctid::text, xmin::text FROM suppressions WHERE user_id = $1 AND text_hash = $2",
    [f.owner, sha(sentence(last))])).rows[0];
  // Its place at the very end of the table is the next one that PostgreSQL gives out.
  await pool.query("VACUUM FULL suppressions");
  assert.deepEqual(await check(), hiddenAtFirst);
  const old = await place(), back = await remove(f.owner, "suppressions", last);
  await pool.query("VACUUM suppressions");
  await back({ embedding: JSON.stringify(vectorAt(500)) });
  const { xmin, ...now } = await place();
  assert.deepEqual({ ...now, xmin: old.xmin }, old);
  assert.notEqual(xmin, old.xmin);
  assert.deepEqual(await check(), ["far", ...hiddenAtFirst]);
});

test("a snapshot keeps its answer, and the next transaction gets the new one", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts(), back = await remove(f.owner, "core_suppression_facts", 1);
  const without = hiddenAtFirst.filter(name => name !== "near-1");
  await f.run({ readOnly: true }, async query => {
    assert.deepEqual(await f.check(query, keptFacts), without);
    await back();
    assert.deepEqual(await f.check(query, keptFacts), without);
    // The job may have read the new record elsewhere meanwhile. That must not reach this snapshot either.
    await f.run({ readOnly: true }, async other => assert.deepEqual(await f.check(other, keptFacts), hiddenAtFirst));
    assert.deepEqual(await f.check(query, keptFacts), await f.fresh(query));
  });
  assert.deepEqual(await f.run({ readOnly: true }, query => f.check(query, keptFacts)), hiddenAtFirst);
});

test("a whole job reads the records once, for rows and once for source texts", dbTest, async () => {
  const f = await open(), page = { cursor: null, limit: 5 };
  const job = async keptFacts => {
    const placement = pg.createPostgresTopicStore({ hashSessionKey: f.sessionKey, keptFacts, now: () => 0 });
    const readTexts = pg.createRawVisibility({ lineageSecret: "fixture-secret", fingerprintKeys: () => [f.key], hashSessionKey: f.sessionKey, keptFacts });
    const answers = [], step = async (options, fn) => answers.push(await f.run(options, fn));
    f.reads();
    for (const options of [{ readOnly: true }, { pauseLock: true }, {}]) {
      await step(options, (query, tx) => placement.pending(tx, f.scope, { limit: 5 }));
      await step(options, async (query, tx) => [await placement.catalog(tx, f.scope, page), await placement.unfiled(tx, f.scope, page)]);
      await step(options, async query => (await readTexts(query, f.owner, null)).sessions);
      await step(options, query => f.check(query, keptFacts));
    }
    return [answers, f.reads()];
  };
  const [without, readWithout] = await job(), [kept, readKept] = await job(pg.createKeptFacts());
  assert.deepEqual(kept, without);
  assert.deepEqual(without[0].map(({ memoryId }) => memoryId.slice(f.owner.length)), ["far"]);
  assert.deepEqual(readKept, ["whole", "texts"]);
  assert.equal(readWithout.length, 15, readWithout.join(" "));
});

test("kept facts follow one owner at a time, and a source text is checked with the records of that moment", dbTest, async () => {
  const [f, other] = [await open(), await open()], keptFacts = pg.createKeptFacts();
  await remove(other.owner, "core_suppression_facts", 0);
  for (const person of [f, other, f]) assert.deepEqual(await person.run({}, query => person.check(query, keptFacts)), await person.run({}, person.fresh));
  const back = await remove(f.owner, "core_suppression_facts", pump), readable = await storedMessage(f, keptFacts);
  await f.run({}, async query => {
    assert.equal(await readable(query), true);
    await back();
    assert.equal(await readable(query), false);
  });
});

test("a read that failed is not kept", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts();
  f.fail.next = true;
  await assert.rejects(f.run({}, query => f.check(query, keptFacts)));
  assert.deepEqual(await f.run({}, query => f.check(query, keptFacts)), hiddenAtFirst);
});

test("a job outside a transaction keeps nothing that a connection pool had in its cache", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts(), cache = new Map(), back = [];
  for (const index of [1, pump]) back.push(await remove(f.owner, "core_suppression_facts", index));
  // Such a pool asks the database again when a statement holds a volatile function.
  const pooled = async (sql, values) => {
    const key = JSON.stringify([sql, values]);
    if (!cache.has(key) || sql.includes("clock_timestamp()")) cache.set(key, await pool.query(sql, values));
    return cache.get(key);
  };
  const readable = await storedMessage(f, keptFacts);
  assert.deepEqual([await f.check(pooled, keptFacts), await readable(pooled)], [hiddenAtFirst.filter(name => name !== "near-1"), true]);
  for (const put of back) await put();
  assert.deepEqual([await f.check(pooled, keptFacts), await readable(pooled)], [hiddenAtFirst, false]);
});

test("a page in one snapshot reads a forgotten vector only where it matters, and says the same", dbTest, async () => {
  const f = await open();
  f.reads();
  assert.deepEqual(await f.run({ readOnly: true }, query => f.check(query)), hiddenAtFirst);
  assert.deepEqual(f.reads(), ["brief", "near"]);
  // Brief facts would be wrong when the next statement can see something else, or when the transaction can write.
  for (const [mode, reads] of [["REPEATABLE READ READ ONLY", ["brief", "near"]], ["SERIALIZABLE READ ONLY", ["brief", "near"]], ["REPEATABLE READ", ["whole"]],
    ["READ COMMITTED READ ONLY", ["whole"]], ["READ UNCOMMITTED READ ONLY", ["whole"]]]) {
    const client = await pool.connect(), sent = [];
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${mode}`);
      assert.deepEqual(await f.check(async (sql, values) => { sent.push(sql); return client.query(sql, values); }), hiddenAtFirst, mode);
      await client.query("ROLLBACK");
    } finally { client.release(); }
    assert.deepEqual(sent.flatMap(sql => kindOf(sql) ?? []), reads, mode);
  }
});

test("a host learns nothing from kept facts, and an answer has nothing but the verdict", dbTest, async () => {
  const f = await open(), keptFacts = pg.createKeptFacts();
  const answer = await f.run({}, async query => pg.checkRows(query, f.owner, [readEntry((await query(
    `SELECT ${visibilityColumns(false)} FROM memories WHERE user_id = $1 AND id = $2`, [f.owner, f.owner + "near-1"])).rows[0], f.owner)], { keptFacts }));
  assert.deepEqual(answer, [{ id: f.owner + "near-1", hidden: true }]);
  assert.deepEqual([Reflect.ownKeys(keptFacts), Object.isFrozen(keptFacts)], [[], true]);
});

test("a text is compared with everything that was forgotten", dbTest, async () => {
  const f = await open(), nobody = await raceFixture(pool, f.uow, true);
  const ask = (texts, { owner, key } = f, keys = () => [key]) => f.uow.run(owner, { readOnly: true }, async tx => {
    const says = await pg.createForgottenTextCheck((sql, values) => pg.query(tx, sql, values), owner, keys);
    return Promise.all(texts.map(says));
  });
  const texts = [sentence(5), sentence(80), `By the way, ${sentence(5).slice(0, -1)}, as I said.`, "The barn needs a new roof."];
  assert.deepEqual(await ask(texts), [true, true, true, false]);
  assert.deepEqual(await ask(texts, nobody), [false, false, false, false]);
  // Without the key it cannot tell, so all of them count.
  assert.deepEqual(await ask(texts, f, () => []), [true, true, true, true]);
  assert.deepEqual(await ask(texts, f, () => { throw new Error("no key today"); }), [true, true, true, true]);
});

for (const skipLibCheck of [true, false]) test(`the types of these entries with skipLibCheck ${skipLibCheck}`, () => {
  const [compiler, fixture] = ["../node_modules/typescript/bin/tsc", "./fixtures/public-job-checks.mts"].map(path => fileURLToPath(new URL(path, import.meta.url)));
  const { status, stdout, stderr } = spawnSync(process.execPath, [compiler, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext",
    "--target", "ES2022", "--allowJs", String(!skipLibCheck), "--skipLibCheck", String(skipLibCheck), fixture], { encoding: "utf8" });
  assert.equal(status, 0, stdout + stderr);
});
