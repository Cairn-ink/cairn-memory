import { AsyncLocalStorage } from "node:async_hooks";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { allDigests, capabilities, factIncarnationBody, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, engineLegacyDigest, hostedV1Digest, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { prepareTrustedRowMatchFact } from "../../core/src/privacy/fact-match.mjs";
import { redactionService, scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import {
  createPostgresContextReadStore, createPostgresHostWriteHookPort, createPostgresTopicStore,
  createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { setUnicodeIdentityForTest, unicodeIdentity } from "../src/text-marks.mjs";
import { MEMORY_COLUMNS, readCandidate } from "../src/memory-rows.mjs";
import { textMarkFallback, createRowFactCheck, readVisibility, readVisibilityFacts, rowFactCandidate, rowVisibilityPolicy } from "../src/memory-visibility.mjs";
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
  async function write(text, previous, target = scope, { unkeyed = false, receipts = [] } = {}) {
    // Model a different original spelling. Neither existing hash evidence nor a vector can decide the SHA case.
    const content = { text, textHash: "sha256:" + (await coreDigest(randomUUID())).value,
      ...(!unkeyed && { digests: [await coreDigest(text, keys.get(target.owner))] }),
      kind: "fact", origin: "explicit", confidence: 1,
      source: author, embedding: { model: "test", vector: [0, 1, ...Array(1534).fill(0)] } };
    const result = await uow.run(target.owner, { pauseLock: true }, tx => previous
      ? memories.replaceContent(tx, target, previous.id, previous.revision, content, null, 2)
      : memories.insert(tx, target, content, receipts, 1));
    return row(previous?.id ?? result.id);
  }
  const writeFact = (fact, incarnation) => uow.run(scope.owner, { pauseLock: true }, tx => storage.suppressions.writeFact(tx, fact, incarnation));
  async function addFact(digest) {
    const { fact } = exact(digest);
    await writeFact(fact, await sha256Hex(factIncarnationBody(fact)));
  }
  return { storage, addFact, statements, writeFact, query, row, write, service, save, key: keys.get(scope.owner) };
}

async function usable(row) {
  const expected = await allDigests(row.text);
  assert.deepEqual(row.marks, { v: 1, revision: row.revision, versions: { core, v1, unicode: await unicodeIdentity() },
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
    ...[{ core, v1 }, { ...stale.versions, core: 0 }, { ...stale.versions, v1: 0 }, { ...stale.versions, extra: true }].map(versions => ({ ...wrong, versions })),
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

test("TM-05 owner-scoped candidates, hosted reads and exports keep marks private", migrationDbTest, async t => {
  const { query, service, write, addFact, statements, storage } = await fixture(t);
  const a = await write(mixed);
  const b = await service.save(other, mixed, author);
  assert.equal((await service.forget(other, b.item.id, author)).status, "forgotten");
  const retained = await write("A different kiln location near the river.", null, other);
  await addFact(await coreDigest("unrelated kiln policy"));
  const page = { cursor: null, limit: 10 };
  const full = (await query(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE user_id = $1`, [scope.owner])).rows;
  statements.length = 0;
  const exported = await service.exportMemories(scope, page);
  assert.ok(statements.some(sql => sql.includes("core_text_marks")));
  statements.length = 0;
  const found = await service.find(scope, "kiln", { kinds: ["memory"] });
  assert.ok(statements.some(sql => /core_text_marks.*pgroonga_score/su.test(sql)));
  for (const items of [full, exported.items, found.memories]) {
    assert.deepEqual(items.map(r => r.id), [a.id]);
    assert.doesNotMatch(wire(items), /core_text_marks|coreTextMarks/);
  }
  for (const [target, expected] of [[scope, a], [other, retained]]) {
    const visibility = await readVisibility(query, target.owner);
    const columns = visibility.candidateColumns([null], { textMarks: true });
    const { rows } = await query(`SELECT ${columns} FROM memories WHERE user_id = $1`, [target.owner]);
    assert.deepEqual(rows.map(r => r.id), [expected.id]);
    assert.deepEqual(rows[0].core_text_marks, expected.marks);
    const checked = await visibility.check(rows.map(r => readCandidate(r, target.owner)));
    assert.equal(checked[0].hidden, false);
    const hosted = await storage.uow.run(target.owner, { readOnly: true }, tx =>
      storage.hydrate.hydrate(tx, { owner: target.owner, namespaces: [null] },
        [{ type: "memory", namespace: null, id: expected.id }], "read"));
    assert.equal(hosted[0].memory.id, expected.id);
    const results = wire([full, hosted, checked, found, exported,
      await service.find(target, "kiln", { kinds: ["memory"] }), await service.exportMemories(target, page)]);
    assert.doesNotMatch(results, /core_text_marks|coreTextMarks/);
    for (const { value } of expected.marks.sha) assert.ok(!results.includes(value));
  }
});

for (const flags of [{}, { textMarks: false }]) {
  test(`textMarks=${flags.textMarks} omits the marks column on writes and reads`, migrationDbTest, async t => {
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
  });
}

test("TM-01 Unicode identity has a positive count and a SHA-256 prefix", async () => {
  assert.match(await unicodeIdentity(), /^cp:[1-9]\d*:[0-9a-f]{16}$/u);
});

test("TM-01 a different assigned count recomputes U+A7CE", migrationDbTest, async t => {
  await checkForeignIdentity(t, ([prefix, count, hash]) => [prefix, Number(count) + 1, hash]);
});

test("TM-01 the same count with a different fingerprint recomputes U+A7CE", migrationDbTest, async t => {
  await checkForeignIdentity(t, ([prefix, count, hash]) => [prefix, count, (hash[0] === "0" ? "1" : "0") + hash.slice(1)]);
});

async function checkForeignIdentity(t, change) {
  const { query, write, addFact, storage } = await fixture(t);
  const text = "kiln \uA7CE";
  const row = await write(text);
  const unicode = await unicodeIdentity();
  const old = text.toLowerCase() === text;
  const value = await sha256Hex(old ? "kiln \uA7CF" : text);
  const digest = await coreDigest(text);
  assert.notEqual(value, digest.value);
  await addFact(digest);
  const foreign = { ...row.marks, versions: { core, v1, unicode: change(unicode.split(":")).join(":") },
    sha: [{ pipeline: "core", value }] };
  const read = async marks => {
    await query("UPDATE memories SET core_text_marks = $2 WHERE id = $1", [row.id, marks]);
    return storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.lexical.lexical(tx, { owner: scope.owner, namespaces: [null] }, "kiln", 5));
  };
  assert.equal((await read(foreign)).rows.length, 0);
  assert.equal((await read({ ...foreign, versions: { core, v1, unicode } })).rows.length, 1);
  assert.equal(row.marks.versions.unicode, unicode);
}

test("TM-01 identity failure disables writes and recomputes both verdicts", migrationDbTest, async t => {
  const { write } = await fixture(t);
  const row = await write(mixed);
  const otherRow = await write(rawText);
  const wrong = { ...row.marks, sha: otherRow.marks.sha };
  const facts = [exact(await coreDigest(mixed)), exact(await coreDigest(rawText))];
  const verdicts = marks => Promise.all(facts.map(fact => hides(fact, row, marks)));
  const expected = await verdicts(null);
  assert.deepEqual(expected, [true, false]);
  assert.deepEqual(await verdicts(wrong), [false, true]);
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(() => { throw new Error("identity unavailable"); });
  assert.deepEqual(await verdicts(wrong), expected);
  assert.equal((await write("Another kiln delivery.")).marks, null);
  assert.equal((await write("Changed delivery.", row)).marks, null);
});

test("TM-01 identity runs once across concurrent reads and repeated writes", migrationDbTest, async t => {
  const { write } = await fixture(t);
  const row = await write(mixed);
  const fact = exact(await coreDigest(mixed));
  let calls = 0;
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(async () => {
    calls++;
    return row.marks.versions.unicode;
  });
  assert.equal(await hides(fact, row, null), true);
  assert.equal(calls, 0);
  await Promise.all(Array.from({ length: 16 }, async () => assert.equal(await hides(fact, row, row.marks), true)));
  assert.equal(calls, 1);
  for (let i = 0; i < 5; i++) await usable(await write("Kiln delivery " + i));
  assert.equal(calls, 1);
});

test("TM-04 distinct non-core aliases each match alone, including generated unkeyed digests", migrationDbTest, async t => {
  const { write } = await fixture(t);
  const text = 'ｐａｓｓｗｏｒｄ＝malachite "access_token": "abc123xyz"';
  const aliases = [await coreDigest(text), await hostedV1Digest(text), await engineLegacyDigest(text)];
  assert.equal(new Set(aliases.map(d => d.value)).size, 3);
  for (const unkeyed of [false, true]) {
    const row = await write(text, null, scope, { unkeyed });
    if (unkeyed) assert.deepEqual(row.core_digests, aliases);
    for (const digest of aliases.slice(1)) {
      const stored = exact(digest);
      assert.equal(await hides(stored, row, null), true);
      assert.equal(await hides(stored, row, row.marks), true);
      assert.equal(await hides(stored, row, { ...row.marks, sha: row.marks.sha.slice(0, 1) }), false);
    }
    await usable(row);
  }
});

test("TM-03 built-in hook memory evidence keeps marks private", migrationDbTest, async t => {
  const { write, storage } = await fixture(t);
  const receipt = { client: "fixture", sessionId: "s", messageId: "m", role: "user", occurredAtMs: 1 };
  const row = await write(mixed, null, scope, { receipts: [receipt] });
  const hooks = createPostgresHostWriteHookPort({ context: new AsyncLocalStorage() });
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const prior = await hooks.priorReceipts(tx, scope, row.id);
    const evidence = await hooks.predecessorEvidence(tx, scope, row.id);
    assert.equal(prior.length, 1);
    assert.deepEqual(evidence.priorReceipts, prior);
    const results = wire([prior, evidence]);
    assert.doesNotMatch(results, /core_text_marks|coreTextMarks/);
    for (const { value } of row.marks.sha) assert.ok(!results.includes(value));
  });
});

for (const keyed of [true, false]) {
  test(`TM-06 ${keyed ? "HMAC-only" : "SHA"} demand controls projection`, migrationDbTest, async t => {
    const { key, addFact, write, storage, statements } = await fixture(t);
    const { id } = await write(mixed);
    await addFact(await coreDigest("unrelated", keyed ? key : undefined));
    statements.length = 0;
    await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.lexical.lexical(tx, { owner: scope.owner, namespaces: [null] }, "kiln", 5));
    const sql = statements.find(sql => sql.includes("pgroonga_score"));
    assert.match(sql, /core_digests/u);
    assert.equal(sql.includes("core_text_marks"), !keyed);
    for (const read of [
      tx => storage.recent.recent(tx, { owner: scope.owner, namespaces: [null] }, { cursor: null, limit: 1 }),
      tx => storage.suppressions.factsFor(tx, scope, { memoryId: id }),
    ]) {
      statements.length = 0;
      await storage.uow.run(scope.owner, { readOnly: true }, read);
      const full = statements.find(sql => sql.includes(MEMORY_COLUMNS));
      assert.ok(full);
      assert.equal(full.includes("core_text_marks"), !keyed);
    }
  });
}

test("TM-02 every memory visibility reader uses selected SHA evidence", migrationDbTest, async t => {
  const { write, addFact, query, statements, storage: { uow } } = await fixture(t);
  const { owner } = scope;
  const row = await write(mixed);
  const { id, revision } = row;
  await addFact(await coreDigest("unrelated kiln policy"));
  const [{ factId }] = await readVisibilityFacts(query, owner);
  await query("INSERT INTO topics (user_id,id,level,title,title_key) VALUES ($1,'child',1,'Kiln','kiln')", [owner]);
  await query("INSERT INTO memory_placements (user_id,memory_id,memory_revision,status) VALUES ($1,$2,1,'filed')", [owner, id]);
  await query("INSERT INTO memory_topics (user_id,memory_id,memory_revision,topic_id,placed_at) VALUES ($1,$2,1,'child',now())", [owner, id]);
  await query("INSERT INTO topic_title_sources (user_id,topic_id,memory_id,memory_revision) VALUES ($1,'child',$2,1)", [owner, id]);
  const unfiled = await write("Studio lighting");
  await query("INSERT INTO memory_placements (user_id,memory_id,memory_revision,status) VALUES ($1,$2,1,'unfiled')", [owner, unfiled.id]);
  await write("Pending workshop");
  const indexRevision = Number((await query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner])).rows[0].index_revision);
  const selection = { owner, namespaces: [null] };
  const refs = [{ type: "memory", id, namespace: null }];
  const page = { cursor: null, limit: 10 };
  const vector = new Float32Array(1536);
  vector[1] = 1;
  const fallback = t.mock.method(textMarkFallback, "allDigests");
  for (const textMarks of [false, true]) {
    const options = { textMarks };
    const reads = createPostgresMemoryReads(options);
    const memories = createPostgresMemoryStore(options);
    const candidates = createPostgresMemoryCandidates(options);
    const topics = createPostgresTopicStore(options);
    const context = createPostgresContextReadStore({ ...options, storeId: "fixture", cursorKey: new Uint8Array(32) });
    const suppressions = createPostgresSuppressionStore(options);
    const routes = {
      lexical: tx => candidates.lexical.lexical(tx, selection, "kiln", 5),
      vector: tx => candidates.vector.vector(tx, selection, vector, "test", 5),
      writePolicy: tx => memories.readWritePolicy(tx, scope, [{ textHash: "sha256:" + row.text_hash }], author, "hash"),
      exact: tx => memories.findDuplicates(tx, scope, [{ textHash: "sha256:" + row.text_hash }], { nearDistance: 0 }),
      near: tx => memories.findDuplicates(tx, scope, [{ textHash: "sha256:" + "0".repeat(64), embedding: [...vector] }], { nearDistance: 1 }),
      recent: tx => reads.recent.recent(tx, selection, page),
      export: tx => memories.exportPage(tx, scope, page),
      hydrate: tx => reads.hydrate.hydrate(tx, selection, refs, "recall", { receipts: false }),
      fence: tx => reads.fence.assertVisible(tx, selection, refs),
      statements: tx => reads.receiptRoles.statements(tx, selection, refs),
      roles: tx => reads.receiptRoles.roles(tx, selection, refs),
      contextLexical: tx => context.lexical(tx, selection, { types: ["memory"], intent: "recall" }, "kiln", 5, {}),
      evidence: tx => context.evidence(tx, selection, [{ type: "memory", scope, id, revision }], "recall"),
      members: tx => topics.members(tx, scope, "child", page),
      list: tx => topics.list(tx, scope, page),
      catalog: tx => topics.catalog(tx, scope, page),
      regroup: tx => topics.regroupSnapshot(tx, scope),
      counts: tx => topics.memoryCounts(tx, scope),
      unfiled: tx => topics.unfiled(tx, scope, page),
      pending: tx => topics.pending(tx, scope, { limit: 1 }),
      forMemory: tx => topics.forMemory(tx, scope, id),
      forMemories: tx => topics.forMemories(tx, scope, [id]),
      factsFor: tx => suppressions.factsFor(tx, scope, { memoryId: id }),
    };
    async function check(name, read) {
      await t.test(`${name} textMarks=${textMarks}`, async () => {
        statements.length = 0;
        fallback.mock.resetCalls();
        await read();
        assert.equal(statements.some(sql => sql.includes("core_text_marks")), textMarks);
        assert.equal(fallback.mock.callCount() > 0, !textMarks);
      });
    }
    for (const [name, read] of Object.entries(routes)) {
      await check(name, () => uow.run(owner, { readOnly: true }, read));
    }
    // Stale guards exercise both placement reads without changing the fixture.
    const stale = [{ memoryId: id, revision: revision + 1 }];
    await check("markFailed", () => uow.run(owner, {}, tx => topics.markFailed(tx, scope, [id], "storage_busy", stale)));
    await check("applyPlacement", () => assert.rejects(uow.run(owner, {}, tx => topics.applyPlacement(tx, scope,
      { indexRevision, memoryRevisions: stale }, { items: [{ memoryId: id, parentIds: [] }] })), { code: "revision_conflict" }));
    for (const prime of [false, true]) for (const action of [undefined, { actionId: "fixture", factIds: [factId] }]) {
      await check(`card prime=${prime} action=${!!action}`, async () => {
        const reader = createCardVisibility(options)((sql, params) => {
          statements.push(sql);
          return query(sql, params);
        }, scope, action);
        const card = { id: "card", sourceMessage: null, sentences: [], sourceMemories: [{ id, revision }] };
        if (prime) await reader.prime([card]);
        assert.equal((await reader.input(card)).memoryStates.get(id).status, "visible");
      });
    }
  }
});
