import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fingerprintLegacyCapture } from "../../core/src/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import * as pg from "../src/index.mjs";
import { readVisibilityFacts } from "../src/memory-visibility.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A forgotten vector is most of what a forget stores, and a source text is never compared by vector. So the check of source
// texts reads every forgotten record without it, and must hide exactly what it hid with it.

const sha = value => createHash("sha256").update(value).digest("hex");
const axis = index => Array.from({ length: 1536 }, (_, position) => Number(position === index));
const client = "claude-code";
const forgotten = {
  "in the core table": "The spare greenhouse key hangs behind the blue door.",
  "in the host's table": "The orchard ladder is stored under the north stairs.",
  "in both tables": "The harbour pump needs a new brass fitting by June.",
};

async function open(t) {
  const { source, pool } = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(source);
  const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, true);
  const scope = { owner, namespace: null };
  const write = (fact, incarnation = sha(JSON.stringify(fact))) =>
    uow.run(owner, {}, tx => storage.suppressions.writeFact(tx, fact, incarnation));
  for (const [index, [where, text]] of Object.entries(forgotten).entries()) {
    const vector = axis(index);
    if (!where.includes("in the host's")) {
      const { fact, incarnation } = await predecessorFact(scope, { id: `gone-${index}`, scope, text, textHash: sha(text), createdAtMs: 1,
        embedding: { model: "fixture", vector } }, key, { sha256Hex: async value => sha(value) }, "forget");
      await write(fact, incarnation);
    }
    if (!where.includes("in the core")) {
      const { shingles, text_hmac, key_id } = await fingerprintLegacyCapture(text, key, pg.HOSTED_FINGERPRINT_LABELS);
      await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, shingles, text_hmac, key_id, origin, redaction_version, created_at)
        VALUES (gen_random_uuid(), $1, 'text', $2, $3, $4, $5, $6, 'forget', 2, now())`,
      [owner, sha(text), JSON.stringify(vector), shingles, text_hmac, key_id]);
    }
  }
  const base = { ...scope, origin: "forget", actionId: "forget" };
  await write({ ...base, kind: "session", session: { client, sessionId: "gone" } });
  await write({ ...base, kind: "identity", memoryId: "gone-memory" });
  await write({ ...base, kind: "rawSpan", sessionKeyHash: sessionKey(client, "open"), messageKey: "cut", startUtf16: 0, endUtf16: 4,
    contentDigest: sha("cut") });
  return { pool, uow, storage, owner, scope, sessionKey, key,
    reading: fn => uow.run(owner, { readOnly: true }, tx => fn((sql, values) => pg.query(tx, sql, values), tx)) };
}

const vectorOf = ({ fact }) => fact.kind === "text" ? fact.text.embedding ?? null : null;

test("source texts are checked without the forgotten vectors, and the same texts are hidden", migrationDbTest, async t => {
  const f = await open(t);
  const segment = (messageId, content, sessionId = "open") => ({ ref: { type: "raw", namespace: null, id: messageId }, client, sessionId,
    messageId, role: "user", occurredAtMs: 5000, content, score: 0 });
  const kept = [segment("tea", "Tea is served at four."), segment("ladder", "We should buy a second ladder for the orchard next spring.")];
  const hidden = [segment("said-in-gone", "Tea is served at four.", "gone"), segment("cut", "Tea is served at four.")];
  for (const [where, text] of Object.entries(forgotten)) hidden.push(segment(where, text),
    // No digest can tell this one, only shingles.
    segment(`${where}, inside a longer sentence`, `Note that ${text.slice(0, -1)}, as we said last week.`));
  const said = [...kept, ...hidden];
  await f.pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, id, $2, session, id, 'user', content FROM unnest($3::text[], $4::text[], $5::text[]) AS x(id, session, content)`,
  [f.owner, client, said.map(({ messageId }) => messageId), said.map(({ sessionId }) => sessionId), said.map(({ content }) => content)]);
  await f.reading(async query => {
    const byId = (a, b) => a.factId < b.factId ? -1 : 1;
    const whole = (await readVisibilityFacts(query, f.owner, { rawSpans: true })).sort(byId);
    const texts = (await readVisibilityFacts(query, f.owner, { rawSpans: true, vectors: false })).sort(byId);
    // Two texts in each table, and the three other kinds.
    assert.deepEqual([whole.length, whole.filter(vectorOf).length, texts.filter(vectorOf).length], [7, 4, 0]);
    const without = facts => facts.map(({ fact, ...stored }) =>
      ({ ...stored, fact: fact.kind === "text" ? { ...fact, text: { ...fact.text, embedding: null } } : fact }));
    assert.deepEqual(without(texts), without(whole), "Everything but the vector is the same");

    const rows = [], recorded = async (sql, values) => {
      const result = await query(sql, values);
      rows.push(...result.rows.filter(row => typeof row.legacy === "boolean"));
      return result;
    };
    const readPolicy = pg.createRawVisibility({ lineageSecret: "fixture-secret", fingerprintKeys: () => [f.key], hashSessionKey: f.sessionKey });
    const policy = await readPolicy(recorded, f.owner, null);
    assert.equal(rows.length, 7);
    assert.deepEqual(rows.filter(({ body }) => (body.embedding ?? body.text?.embedding) != null), []);

    assert.deepEqual(await policy.visibleBatch(said), kept);
    assert.deepEqual(JSON.parse(policy.sessions), [{ client, session_id: "gone" }]);
  });
});

test("topic reads do not freeze the forgotten vectors, which would make each comparison five times slower", migrationDbTest, async t => {
  const f = await open(t);
  await f.pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
    SELECT id, $1, text, encode(sha256(text::bytea), 'hex'), 'fact', embedding::vector, 'fixture', 'plugin', now()
    FROM unnest($2::text[], $3::text[], $4::text[]) AS x(id, text, embedding)`,
  [f.owner, ["near", "far"], ["About a key.", "About the tea."], [axis(0), axis(900)].map(vector => JSON.stringify(vector))]);
  const frozen = t.mock.method(Object, "freeze");
  const vectors = () => frozen.mock.calls.splice(0).filter(({ arguments: [value] }) => Array.isArray(value) && value.length === 1536).length;
  await f.reading(async (query, tx) => {
    assert.deepEqual((await f.storage.placement.pending(tx, f.scope, { limit: 5 })).map(({ memoryId }) => memoryId), ["far"]);
    assert.equal(vectors(), 0);
    // The package's own reader still hands out records that cannot change.
    await pg.readVisibility(query, f.owner, f.sessionKey);
    assert.equal(vectors(), 4);
  });
});
