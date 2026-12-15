import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { allDigests, capabilities, factIncarnationBody, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, engineLegacyDigest, hostedV1Digest, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { prepareTrustedRowMatchFact } from "../../core/src/privacy/fact-match.mjs";
import { redactionService, scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import {
  createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { MEMORY_COLUMNS, readCandidate } from "../src/memory-rows.mjs";
import { createRowFactCheck, readVisibility, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "../src/memory-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const wire = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const author = { kind: "mcp", client: null, sessionId: null };
const other = { ...scope, owner: "second-owner" };
const rawText = "Call 0912-555-018 about kiln deliveries. Fixture password:malachite!72 ready.";
const mixed = "下星期整理 kiln supplies and glazes.";
const { core, v1 } = PRIVACY_REDACTION_VERSIONS;

async function fixture(t, flags = { textMarks: true }) {
  const { pool, source } = await migrationDatabase(t);
  const keys = new Map();
  for (const { owner } of [scope, other]) {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled) VALUES ($1,true,true)", [owner]);
    keys.set(owner, await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels));
  }
  const options = { ...flags, lineageSecret: randomUUID(), nearDuplicate: false, fingerprintKeys: owner => [keys.get(owner)] };
  const statements = [];
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { release: connection.release, query(sql, values) {
      statements.push(sql);
      return connection.query(sql, values);
    } };
  } });
  const memories = createPostgresMemoryStore(options);
  const storage = {
    name: "postgres", uow, memories, keys: { userKey: async owner => keys.get(owner) },
    ...createPostgresMemoryReads(options), ...createPostgresMemoryCandidates(options),
    raw: createPostgresRawPorts({ ...options, fingerprintKeys: owner => [{ key: keys.get(owner), pipeline: "core" }] }).raw,
    pause: createPostgresPauseStore(), suppressions: createPostgresSuppressionStore(options),
    capabilities: capabilities({ rawArchive: true, fingerprintKey: true, embeddingRequiredOnInsert: true }),
  };
  const { service, save } = redactionService(storage, {}, 1536);
  const query = pool.query.bind(pool);
  const row = async id => (await query("SELECT *, core_text_marks AS marks FROM memories WHERE id = $1", [id])).rows[0];
  async function write(text, previous, target = scope) {
    // Model a different original spelling. Neither existing hash evidence nor a vector can decide the SHA case.
    const content = { text, textHash: "sha256:" + (await coreDigest(randomUUID())).value,
      digests: [await coreDigest(text, keys.get(target.owner))], kind: "fact", origin: "explicit", confidence: 1,
      source: author, embedding: { model: "test", vector: [0, 1, ...Array(1534).fill(0)] } };
    const result = await uow.run(target.owner, { pauseLock: true }, tx => previous
      ? memories.replaceContent(tx, target, previous.id, previous.revision, content, null, 2)
      : memories.insert(tx, target, content, [], 1));
    return row(previous?.id ?? result.id);
  }
  const writeFact = (fact, incarnation) => uow.run(scope.owner, { pauseLock: true }, tx => storage.suppressions.writeFact(tx, fact, incarnation));
  return { statements, writeFact, query, row, write, service, save, key: keys.get(scope.owner) };
}

async function usable(row) {
  const expected = await allDigests(row.text);
  assert.deepEqual(row.marks, { v: 1, revision: row.revision, versions: { core, v1 },
    sha: expected.map(({ pipeline, value }) => ({ pipeline, value })) });
  const { decodeTextMarks } = await import("../src/text-marks.mjs");
  assert.deepEqual(decodeTextMarks(row.marks, row.revision), expected);
}

function exact(digest) {
  return { fact: { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "fixture", text: { digests: [digest] } } };
}

async function hides(stored, row, marks) {
  const entry = readCandidate({ ...row, core_text_marks: marks, core_digests: null, embedding: null }, scope.owner);
  const candidate = await rowFactCandidate(entry, [stored]);
  return createRowFactCheck(candidate, [], rowVisibilityPolicy(), entry.memory)(stored, prepareTrustedRowMatchFact(stored));
}

test("stored spellings and per-fact verdicts agree for hosted forget, unkeyed and engine legacy facts", migrationDbTest, async t => {
  const { service, query, key, write, row, save } = await fixture(t);
  const masked = await row((await save(rawText)).item.id);
  assert.doesNotMatch(masked.text, /0912|malachite/);
  assert.match(masked.text, /REDACTED/);
  assert.ok(!JSON.stringify(masked.marks).includes((await coreDigest(rawText)).value));
  const saved = await save(mixed);
  assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
  const hosted = (await readVisibilityFacts(query, scope.owner)).find(({ fact }) => fact.kind === "text");
  // The real forget writer deduplicates hosted and canonical SHA when their values coincide.
  for (const digest of [await coreDigest(mixed, key), await hostedV1Digest(mixed), await coreDigest(mixed)]) {
    assert.ok(hosted.fact.text.digests.some(d => d.alg === digest.alg && d.value === digest.value));
  }
  const long = "窯".repeat(4001);
  const rows = [masked, await write(mixed), await write(rawText), await write(long)];
  const facts = [hosted];
  for (const r of rows) {
    await usable(r);
    facts.push(exact(await coreDigest(r.text)), exact(await hostedV1Digest(r.text)));
    if (r.text !== long) facts.push(exact(await engineLegacyDigest(r.text)));
  }
  assert.ok(!rows.at(-1).marks.sha.some(d => d.pipeline === "engine-legacy"));
  for (const stored of facts) {
    const baseline = await Promise.all(rows.map(r => hides(stored, r, null)));
    assert.ok(baseline.includes(true) && baseline.includes(false));
    assert.deepEqual(await Promise.all(rows.map(r => hides(stored, r, r.marks))), baseline);
  }
});

test("insert and replace refresh marks, direct edits clear them and restoring the tuple restores matching", migrationDbTest, async t => {
  const { query, row, write } = await fixture(t);
  const before = await write(mixed);
  await usable(before);
  const after = await write("A revised glaze schedule.", before);
  assert.equal(after.revision, before.revision + 1);
  await usable(after);
  for (const { value } of before.marks.sha) assert.ok(!JSON.stringify(after).includes(value));
  await query("UPDATE memories SET text = text WHERE id = $1", [after.id]);
  assert.deepEqual((await row(after.id)).marks, after.marks);
  await query("UPDATE memories SET text = 'direct edit' WHERE id = $1", [after.id]);
  assert.equal((await row(after.id)).marks, null);
  await query("UPDATE memories SET text = $2, revision = $3, core_text_marks = $4 WHERE id = $1",
    [after.id, after.text, after.revision, after.marks]);
  const restored = await row(after.id);
  await usable(restored);
  assert.equal(await hides(exact(await coreDigest(after.text)), restored, restored.marks), true);
});

test("revision rejects stale aliases and malformed or obsolete evidence recomputes the new text forget", migrationDbTest, async t => {
  const { query, write, writeFact } = await fixture(t);
  const before = await write(mixed);
  const after = await write("Reserve the east studio on Thursday.", before);
  await query("UPDATE memories SET core_text_marks = $2 WHERE id = $1", [after.id, before.marks]);
  const stored = exact(await coreDigest(after.text));
  const { fact } = stored;
  const { decodeTextMarks } = await import("../src/text-marks.mjs");
  const stale = before.marks;
  const wrong = { ...stale, revision: after.revision };
  const [alias] = stale.sha;
  const invalid = [null, "bad", [], {}, stale, { ...wrong, v: 2 }, { ...wrong, revision: 1.5 }, { ...wrong, extra: true },
    ...[{ core: 0, v1 }, { core, v1: 0 }, { core, v1, extra: true }].map(versions => ({ ...wrong, versions })),
    ...[null, [], [null], [alias, alias], [{ ...alias, extra: 1 }], [{ ...alias, pipeline: "unknown" }],
      [{ ...alias, value: "A".repeat(64) }], [{ ...alias, value: "a".repeat(63) }]].map(sha => ({ ...wrong, sha }))];
  for (const marks of invalid) {
    assert.equal(decodeTextMarks(marks, after.revision), undefined);
    assert.equal(await hides(stored, after, marks), true);
  }
  // Negative control: validation against the mark's own revision bypasses the row revision check.
  assert.ok(decodeTextMarks(stale, stale.revision));
  assert.equal(await hides(stored, after, wrong), false);
  await writeFact(fact, await sha256Hex(factIncarnationBody(fact)));
  const visibility = await readVisibility(query, scope.owner);
  const { rows } = await query(`SELECT ${visibility.candidateColumns([null], { textMarks: true })} FROM memories WHERE user_id = $1`, [scope.owner]);
  assert.deepEqual(rows[0].core_text_marks, stale);
  assert.equal((await visibility.check([readCandidate(rows[0], scope.owner)]))[0].hidden, true);
});

test("owner-scoped candidates, hosted reads and exports keep marks private", migrationDbTest, async t => {
  const { query, service, write } = await fixture(t);
  const a = await write(mixed);
  const b = await service.save(other, mixed, author);
  assert.equal((await service.forget(other, b.item.id, author)).status, "forgotten");
  const retained = await write("A different kiln location near the river.", null, other);
  const page = { cursor: null, limit: 10 };
  const full = (await query(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE user_id = $1`, [scope.owner])).rows;
  const exported = await service.exportMemories(scope, page);
  const found = await service.find(scope, "kiln", { kinds: ["memory"] });
  for (const items of [full, exported.items, found.memories]) {
    assert.deepEqual(items.map(r => r.id), [a.id]);
    assert.doesNotMatch(wire(items), /core_text_marks|coreTextMarks/);
  }
  for (const { value } of a.marks.sha) assert.ok(!wire([full, exported, found]).includes(value));
  const visibility = await readVisibility(query, other.owner);
  const { rows } = await query(`SELECT ${visibility.candidateColumns([null], { textMarks: true })} FROM memories WHERE user_id = $1`, [other.owner]);
  assert.deepEqual(rows.map(r => r.id), [retained.id]);
  assert.ok(!wire(rows).includes(a.marks.sha[0].value));
  const [checked] = await visibility.check(rows.map(r => readCandidate(r, other.owner)));
  assert.equal(checked.hidden, false);
  assert.doesNotMatch(wire(checked), /core_text_marks|coreTextMarks/);
});

test("default and disabled writes and text-fact candidate SQL omit the marks column", migrationDbTest, async t => {
  for (const flags of [{}, { textMarks: false }]) {
    const { statements, write, writeFact, service } = await fixture(t, flags);
    const first = await write(mixed);
    const second = await write("Kiln supplies for Friday.", first);
    assert.equal(first.marks, null);
    assert.equal(second.marks, null);
    const { fact } = exact(await coreDigest("An unrelated text fact."));
    await writeFact(fact, await sha256Hex(factIncarnationBody(fact)));
    await service.find(scope, "kiln", { kinds: ["memory"] });
    for (const pattern of [/INSERT INTO memories /u, /UPDATE memories SET text_hash/u,
      /core_digests AS core_digests.*pgroonga_score/su]) {
      assert.ok(statements.some(sql => pattern.test(sql)), String(pattern));
    }
    for (const sql of statements) assert.doesNotMatch(sql, /core_text_marks/u);
  }
});
