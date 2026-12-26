import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreFingerprintLabels, fingerprintLegacyCapture, userFingerprintKey } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import { createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork, createScannedMessages } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const texts = ["The spare key hangs behind the blue lamp in the garage.", "The harbour office moves to the third floor in May.",
  "備用鑰匙掛在車庫藍色檯燈後面。", "The ferry to the island leaves at seven on Sundays."];
/** Corrects a message: `after` takes the place of `wrong` in `content`. The message itself and its capture keep their words. */
async function correct(query, session, id, rawId, content, wrong, after) {
  const hash = text => createHash("sha256").update(text).digest("hex"), at = content.indexOf(wrong), end = at + wrong.length;
  const applied = content.slice(0, at) + after + content.slice(end);
  await query(`INSERT INTO core_raw_corrections (user_id, correction_id, group_id, client, session_id, message_id, raw_id, raw_digest, start_utf16, end_utf16,
    after_text, created_at_ms, state, version) VALUES ($1, $2, $3, $4, $5, $6, $1 || $7, $8, $9, $10, $11, 1, 'active', 1)`,
  randomUUID(), randomUUID(), client, session, id, rawId, hash(content), at, end, after);
  await query(`INSERT INTO core_raw_applied_text (user_id, raw_id, client, session_id, message_id, applied_text, applied_hash, version)
    VALUES ($1, $1 || $2, $3, $4, $5, $6, $7, 1)`, rawId, client, session, id, applied, hash(applied));
}
const client = "fixture", plain = i => `Tuesday ${i} we plan the summer party.\nNobody has to bring a laptop, and lunch is at noon.`;

/** A source that counts the originals and the captures whose words are read. */
function counted(source) {
  const read = { originals: 0, captures: 0 };
  return { read, source: { ...source, async connect(...args) {
    const connection = await source.connect(...args), query = connection.query.bind(connection);
    connection.query = async (sql, values) => {
      const result = await query(sql, values);
      if (/r\.content/u.test(sql) && /raw_messages r/u.test(sql)) read.originals += result.rows.length;
      if (/^\s*SELECT e\.client, e\.session_id, e\.event_id, e\.raw_request/u.test(sql)) read.captures += result.rows.length;
      return result;
    };
    return connection;
  } } };
}

/** Forgets the texts one after another in one transaction of a new account. `between` runs before each of them, and `seed`
 * before all of them. */
async function forgetAll(t, { pool, source }, { together, between = async () => {}, seed = async () => {}, siblings = false }) {
  const scope = { owner: randomUUID(), namespace: null };
  const key = await userFingerprintKey("fixture-signing-seed", scope.owner, coreFingerprintLabels);
  const said = [...texts, ...texts.map(text => `Sure. ${text} Anything else?`), texts.join("\n"), texts.slice(1, 3).join(" "),
    "The login is password=hunter2abcdef for now", `${texts[3]} password=hunter2abcdef`];
  const all = [...Array.from({ length: 60 }, (_, i) => ({ session: `session-${i % 6}`, id: `plain-${i}`, content: plain(i) })),
    ...said.map((content, i) => ({ session: `session-${i % 3}`, id: `said-${i}`, content })),
    { session: "evidence", id: "evidence", content: plain("again"), ledger: true,
      legacy_fingerprint: await fingerprintLegacyCapture(texts[2], key, HOSTED_FINGERPRINT_LABELS) },
    { session: "time", id: "time", content: plain("later"), ledger: true, occurred_at: "yesterday" }];
  const query = (sql, ...values) => pool.query(sql, [scope.owner, ...values]);
  const say = (session, id, content) => query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    VALUES ($1, $1 || $3, $5, $2, $3, 'user', $4)`, session, id, content, client);
  const capture = (session, messages) => query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    VALUES ($1, $3, $2, $2, now(), $4::jsonb)`, session, client, JSON.stringify({ messages: messages.map(message => ({ role: "user", ...message })) }));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  for (const { session, id, content, ledger } of all) if (!ledger) await say(session, id, content);
  for (const session of new Set(all.map(({ session }) => session))) {
    await capture(session, all.filter(message => message.session === session).map(({ session: _, ledger, ...message }) => message));
  }
  await seed({ scope, say, capture, query });
  const options = { fingerprintKeys: () => [key], lineageSecret: "fixture", keepSiblingMemories: siblings };
  const suppressions = createPostgresSuppressionStore({ ...options, ...(together && { scannedMessages: createScannedMessages(texts) }) });
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] });
  const { read, source: counting } = counted(source), reads = [];
  const purged = await createPostgresUnitOfWork(counting).run(scope.owner, { pauseLock: true }, async tx => {
    const purged = [];
    for (const [i, text] of texts.entries()) {
      await between(i, { say, capture, query });
      const before = { ...read };
      const { fact, incarnation } = await predecessorFact(scope, { id: `memory-${i}`, createdAtMs: 1, text, embedding: null }, key, { sha256Hex }, "forget");
      const forgetText = together === undefined ? undefined : text;
      const stored = await suppressions.writeFact(tx, fact, incarnation, forgetText && { forgetText });
      purged.push(await raw.purgeWithheld(tx, scope, [{ fact, incarnation, ...stored }], forgetText && { forgetTexts: new Map([[stored.factId, text]]) }));
      reads.push({ originals: read.originals - before.originals, captures: read.captures - before.captures });
    }
    return purged;
  });
  const rows = async sql => (await query(sql)).rows;
  return { reads, left: { purged,
    messages: await rows("SELECT session_id, message_id, content FROM raw_messages WHERE user_id = $1 ORDER BY message_id"),
    captures: await rows("SELECT session_id, raw_request FROM capture_events WHERE user_id = $1 ORDER BY session_id"),
    denied: await rows("SELECT client, session_id, message_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY session_id, message_id"),
  } };
}

test("forgets that follow each other read what says something else once", { ...migrationDbTest, timeout: 240_000 }, async t => {
  const database = await migrationDatabase(t);
  const before = await forgetAll(t, database, {}), alone = await forgetAll(t, database, { together: false }), after = await forgetAll(t, database, { together: true });
  assert.deepEqual(alone.left, before.left);
  assert.deepEqual(after.left, before.left);
  assert.ok(before.left.purged.every(({ rawDeleted }) => rawDeleted > 1), JSON.stringify(before.left.purged));
  assert.equal(before.left.messages.filter(({ message_id: id }) => id.startsWith("plain-")).length, 60);
  assert.deepEqual(before.left.captures.at(-1).raw_request.messages, [{ id: "time", content: plain("later"), role: "user" }]);
  // Without the text, every forget reads everything twice. With it, once. Together, only the first one reads the other messages.
  assert.deepEqual(before.reads.map(({ originals }) => originals > 100), [true, true, true, true], JSON.stringify(before.reads));
  assert.deepEqual(alone.reads.map(({ originals }) => originals > 60 && originals < 90), [true, true, true, true], JSON.stringify(alone.reads));
  assert.deepEqual(after.reads.map(({ originals }) => originals > 60), [true, false, false, false], JSON.stringify(after.reads));
  assert.ok(after.reads.at(-1).originals < 12 && after.reads.at(-1).captures < before.reads.at(-1).captures, JSON.stringify(after.reads));
});

test("what is written or changed between two forgets is read again", { ...migrationDbTest, timeout: 240_000 }, async t => {
  const database = await migrationDatabase(t);
  const between = async (i, { say, capture, query }) => {
    if (i === 1) {
      await query("UPDATE raw_messages SET content = $2 WHERE user_id = $1 AND message_id = 'plain-7'", `Changed. ${texts[1]}`);
      await query("UPDATE raw_messages SET content = $2 WHERE user_id = $1 AND message_id = 'plain-8'", texts[3]);
      await query("UPDATE raw_messages SET content = $2 WHERE user_id = $1 AND message_id = 'plain-9'", `${texts[2]} password=[REDACTED]`);
      await correct(query, "session-4", "plain-10", "plain-10", plain(10), "a laptop", texts[3]);
    }
    if (i === 2) {
      await say("late", "late", `By the way: ${texts[2]}`);
      await capture("late", [{ id: "late", content: `By the way: ${texts[2]}` }, { id: "late-2", content: texts[3] }, { id: "late-3", content: plain("late") }]);
    }
  };
  const before = await forgetAll(t, database, { between }), after = await forgetAll(t, database, { between, together: true });
  assert.deepEqual(after.left, before.left);
  const ids = after.left.messages.map(({ message_id: id }) => id);
  for (const id of ["plain-7", "plain-8", "plain-9", "plain-10", "late"]) assert.ok(!ids.includes(id), id);
  assert.deepEqual(after.left.captures.find(({ session_id: id }) => id === "late").raw_request.messages.map(({ content }) => content), ["", "", plain("late")]);
});

test("a message that goes for another reason than its words is read by every forget", { ...migrationDbTest, timeout: 240_000 }, async t => {
  const database = await migrationDatabase(t), proofs = createCaptureProofs("fixture");
  // The words of the memories are in none of these messages, except in the last one.
  const agreed = "Yes, the way you put it, with 橘子 on the sign.", repeated = "Ask Marta about her ladder before the weekend, please.";
  const typo = "It hangs behind the lammp, I think, or it did when I was there.", ids = ["agreed", "asked", "again", "corrected", "both"];
  // The second and the third memory cite this one, so it is gone when the third one is forgotten.
  const both = `${texts[1]} ${texts[2]}`;
  const seed = async ({ scope, say, capture, query }) => {
    // The IDs of memories are unique in the whole database, and the account before this one had the same ones.
    await database.pool.query("DELETE FROM memories");
    for (const [i, text] of texts.entries()) {
      await query(`INSERT INTO memories (user_id, id, text, kind, text_hash, embedding, embedding_model, source_kind)
        VALUES ($1, $2, $3, 'fact', $2, array_fill(0.5, ARRAY[1536])::vector, 'fixture', 'plugin')`, `memory-${i}`, i === 3 ? "Marta has a ladder." : text);
    }
    // The third memory cites a message that another conversation of the same tool has too, and the last one a message that was said again.
    for (const [session, id, content] of [["talk", "agreed", agreed], ["branch", "agreed", agreed], ["talk", "asked", repeated], ["later", "again", repeated], ["fixed", "corrected", typo], ["talk", "both", both], ["branched", "both", both]]) {
      await query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content) VALUES ($1, $1 || $2 || $3, $5, $2, $3, 'user', $4)`, session, id, content, client);
      await capture(session === "talk" ? `talk-${id}` : session, [{ id, content }]);
      const [{ message_mac, content_mac }] = await proofs({ scope, client }, [{ id, content }]);
      await query("INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac) VALUES ($1, $2, $3, $4, $5)", client, session, message_mac, content_mac);
    }
    for (const [memory, id] of [["memory-2", "agreed"], ["memory-3", "asked"], ["memory-1", "both"], ["memory-2", "both"]]) {
      await query("INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role) VALUES ($1, $2, $3, 'talk', $4, 'user')", memory, client, id);
    }
    // Somebody corrected a message, so that it says the second text. Its capture has the first words.
    await correct(query, "fixed", "corrected", "fixedcorrected", typo, "lammp", texts[1]);
  };
  const before = await forgetAll(t, database, { seed, siblings: true }), after = await forgetAll(t, database, { seed, siblings: true, together: true });
  assert.deepEqual(after.left, before.left);
  const alone = await forgetAll(t, database, { seed, siblings: true, together: false });
  assert.deepEqual(alone.left, before.left);
  const left = before.left.messages.filter(({ message_id: id }) => ids.includes(id)).map(({ session_id: session, message_id: id }) => `${session} ${id}`);
  assert.deepEqual(left, ["talk agreed"]);
  const words = Object.fromEntries(before.left.captures.map(({ session_id: session, raw_request }) => [session, raw_request.messages[0].content]));
  assert.deepEqual([words.branch, words.later, words.fixed, words["talk-both"], words.branched], ["", "", "", "", ""]);
});

test("a scan goes on after a page of messages that it knows", { ...migrationDbTest, timeout: 240_000 }, async t => {
  const database = await migrationDatabase(t);
  // Ordered by their IDs, these come before all the others, and they fill more than a page.
  const seed = ({ query }) => query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, $1 || 'a' || i, $2, 'long', 'a' || i, 'user', 'Remark ' || i || ': the gulls are loud again, and the quay was swept.' FROM generate_series(1, 2100) AS i`, client);
  const after = await forgetAll(t, database, { seed, together: true });
  assert.ok(after.left.purged.every(({ rawDeleted }) => rawDeleted > 1), JSON.stringify(after.left.purged));
  assert.equal(after.left.messages.length, 2100 + 60 + 1);
  assert.ok(after.reads.every(({ originals }, i) => (originals > 2100) === (i === 0)), JSON.stringify(after.reads));
});
