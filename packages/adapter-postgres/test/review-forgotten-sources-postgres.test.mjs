import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A forget used to mark every long original with a redaction marker, also those that do not say what was forgotten.
const lamp = "The spare lamp is in the blue cupboard.", heron = "The heron nests behind the old mill.";
const marker = "The key is [REDACTED] today.";
const long = (at = {}, length = 200) => Array.from({ length }, (_, i) => at[i] ?? `Kiln note number ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i} says cool.`).join(" ");
const originals = {
  wrong: long({ 3: marker }), "another-wrong": long({ 9: marker }, 64),
  says: long({ 3: marker, 90: lamp }), "erased-later": long({ 3: marker, 90: heron }), // The second forget deletes this original.
  short: long({ 3: marker }, 20), "nothing-masked": long(), "no-longer-there": null,
  "recorded-later": long({ 3: marker }), "cannot-tell": Array.from({ length: 200 }, (_, i) => `[REDACTED] door ${i} [REDACTED]`).join("\n"),
};
const expected = { recorded: 9, otherReason: 1, withoutText: 2, saysIt: 1, uncertain: 1, notTooLong: 2, restorable: 2 };
const author = { kind: "mcp", client: null, sessionId: null };

async function open(t) {
  const { source, pool } = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(source);
  async function person() {
    const { owner, storage, key } = await raceFixture(pool, uow, true);
    const scope = { owner, namespace: null };
    const embed = async texts => texts.map(text => Object.assign(new Float32Array(1536), { [text === lamp ? 0 : 1]: 1 }));
    const service = createMemoryService({
      storage, config: {}, clock: assemblyClock(), contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
      gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount }, embedder: { model: "fixture", dimensions: 1536, embed },
      model: { model: "fixture", countTokens: fixtureCount, contextWindow: 32_768, async call() { throw Error("unexpected model call"); } },
    });
    const rows = async (sql, ...values) => (await pool.query(sql, [owner, ...values])).rows;
    const forget = async text => {
      const { id } = (await service.save(scope, text, author, "fact")).item;
      assert.equal((await service.forget(scope, id, author)).status, "forgotten");
    };
    await forget(lamp);
    for (const [name, content] of Object.entries(originals)) {
      if (content !== null) await rows(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
        VALUES ($2, $1, 'capture', $3, 'm1', 'user', $4, now())`, randomUUID(), name, content);
      await rows(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id, created_at)
        SELECT $1, 'capture', $2, 'm1', min(created_at) - $3::interval FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text'`,
      name, name === "recorded-later" ? "-1 hour" : "5 milliseconds");
    }
    await forget(heron);
    return { owner, key, forget, uow, rows, storage, scope, marks: async () => (await rows("SELECT session_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY 1")).map(row => row.session_id),
      revision: async () => (await rows("SELECT index_revision::text AS n FROM core_owner_state WHERE user_id = $1"))[0].n };
  }
  const people = [await person(), await person()];
  const fingerprintKeys = owner => [people.find(person => person.owner === owner).key];
  return { source, people, fingerprintKeys };
}

test("marks of long originals that say nothing forgotten are counted, and taken back only on request", migrationDbTest, async t => {
  const { source, people, fingerprintKeys } = await open(t), all = Object.keys(originals).sort();
  const total = Object.fromEntries(Object.entries(expected).map(([name, count]) => [name, 2 * count]));
  const before = await Promise.all(people.map(person => person.revision()));
  assert.deepEqual(await pg.reviewPostgresForgottenSources(source, { fingerprintKeys }), { owners: 2, ...total });
  for (const [i, person] of people.entries()) {
    assert.deepEqual(await person.marks(), all);
    assert.equal(await person.revision(), before[i]);
  }
  assert.deepEqual(await pg.reviewPostgresForgottenSources(source, { fingerprintKeys, dryRun: false }), { owners: 2, ...total });
  for (const [i, person] of people.entries()) {
    assert.deepEqual(await person.marks(), all.filter(name => !name.endsWith("wrong")));
    assert.ok(BigInt(await person.revision()) > BigInt(before[i]));
  }
  // What is taken back is not marked again by the job that adds missing marks.
  assert.equal((await pg.reconcilePostgresForgottenSources(source, { fingerprintKeys })).denialsAdded, 0);
  assert.deepEqual(await pg.reviewPostgresForgottenSources(source, { fingerprintKeys, dryRun: false }),
    { owners: 2, ...total, recorded: total.recorded - 4, restorable: 0 });
});

test("a mark under another client of a saved text keeps hiding it", migrationDbTest, async t => {
  const { source, people: [person], fingerprintKeys } = await open(t);
  // A saved text is one message, whatever client its address names. The mark of the archived address is wrong, the other one stays.
  await person.rows("UPDATE raw_messages SET client = 'mcp', session_id = 'mcp-save:' || session_id WHERE user_id = $1 AND session_id LIKE '%wrong'");
  await person.rows("UPDATE core_forgotten_sources SET client = 'mcp', session_id = 'mcp-save:' || session_id WHERE user_id = $1 AND session_id LIKE '%wrong'");
  await person.rows(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id, created_at)
    SELECT user_id, 'capture', session_id, message_id, created_at FROM core_forgotten_sources WHERE user_id = $1 AND session_id = 'mcp-save:wrong'`);
  await pg.reviewPostgresForgottenSources(source, { fingerprintKeys, dryRun: false });
  assert.deepEqual((await person.marks()).filter(name => name.endsWith("wrong")), ["mcp-save:wrong"]);
  const { items } = await person.uow.run(person.owner, { readOnly: true }, tx =>
    person.storage.raw.listRaw(tx, { owner: person.owner, namespaces: [null] }, { cursor: null, limit: 50 }));
  assert.deepEqual(items.map(({ sessionId }) => sessionId).filter(name => name.endsWith("wrong")), ["mcp-save:another-wrong"]);
});

test("what somebody forgets after the count is compared before anything is taken back", migrationDbTest, async t => {
  const { source, people: [person, other], fingerprintKeys } = await open(t);
  assert.equal((await pg.reviewPostgresForgottenSources(source, { fingerprintKeys })).restorable, 4);
  await person.forget("Kiln note number k10 says cool.");
  // Another change of this person has begun. The review waits until it is over.
  let release, begun;
  const held = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { begun = resolve; });
  const change = person.uow.run(person.owner, {}, async () => { begun(); await held; });
  await started;
  const review = pg.reviewPostgresForgottenSources(source, { fingerprintKeys, dryRun: false });
  assert.equal(await Promise.race([review.then(() => "done"), new Promise(resolve => setTimeout(resolve, 300, "waits"))]), "waits");
  release();
  await change;
  assert.equal((await review).restorable, 2);
  assert.deepEqual((await person.marks()).filter(name => name.endsWith("wrong")), ["another-wrong", "wrong"]);
  assert.deepEqual((await other.marks()).filter(name => name.endsWith("wrong")), []);
});

test("without the key of a person nothing is taken back", migrationDbTest, async t => {
  const { source, people } = await open(t);
  await assert.rejects(pg.reviewPostgresForgottenSources(source, { dryRun: false }), { code: "invalid_input" });
  await assert.rejects(pg.reviewPostgresForgottenSources(source, { dryRun: false, fingerprintKeys: () => [] }), { code: "fingerprint_unavailable" });
  for (const person of people) assert.deepEqual(await person.marks(), Object.keys(originals).sort());
});
