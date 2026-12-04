import assert from "node:assert/strict";
import test from "node:test";
import { readTokenSigner } from "../../core/src/service/context-read-tokens.mjs";
import { openRanking, other, owner, readSet, scope, selection, sourceRef, vector } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

const isPool = sql => sql.includes("pgroonga_query_escape(");
const options = { deadlineMs: 5000 };
const request = { ...selection, ...options, semantic: false };
const compact = { ...selection, ...options, representation: "memory-compact-v1", raw: false };
const cut = (storage, query, depth, selected = selection, set = readSet) =>
  storage.uow.run(set.owner, { readOnly: true }, tx => storage.contextRead.lexical(tx, set, selected, query, depth, {}));

test("rare, common and CJK matches, diagnostics and continuation are owner and namespace scoped", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const service = f.service();
  const otherSet = { ...readSet, owner: other };
  const index = set => f.storage.uow.run(set.owner, { readOnly: true }, tx =>
    f.storage.contextRead.observeIndex(tx, set, selection));
  const empty = await index(readSet);
  assert.equal(empty.ready, true);
  assert.equal(empty.maintenance.available, false);
  assert.deepEqual(empty.byType, { memory: { eligible: null, indexed: null } });
  assert.notEqual(empty.indexState, (await index(otherSet)).indexState);
  for (const query of ["quokka", "common", "東京"]) {
    const own = [await f.insert(`${query} owl`), await f.insert(`${query} tern`)];
    const foreign = await f.insert(`${query} foreign`, { target: { ...scope, owner: other } });
    const privateRef = await f.insert(`${query} private`, { target: { ...scope, namespace: "project" } });
    const historical = await f.insert(`${query} historical`);
    await f.pool.query("UPDATE memories SET currentness = 'historical' WHERE user_id = $1 AND id = $2", [owner, historical.id]);
    const poolStart = f.statements.length;
    const lexical = await cut(f.storage, query, 10);
    assert.deepEqual(lexical.rows.map(row => row.ref.id), own.map(ref => ref.id).sort());
    assert.equal(lexical.matched, 2);
    assert.ok(lexical.rows.every(({ score }) => Number.isFinite(score)));
    const pool = f.statements.slice(poolStart).filter(({ sql }) => isPool(sql));
    assert.equal(pool.length, 1);
    assert.match(pool[0].sql, /WHERE user_id = \$1 AND array_position\(\$2::text\[\], core_namespace\) IS NOT NULL/u);
    assert.deepEqual(pool[0].values.slice(0, 2), [owner, [null]]);
    assert.equal((await cut(f.storage, query, 10, { ...selection, intent: "history" })).matched, 3);
    assert.deepEqual((await cut(f.storage, query, 10, selection, otherSet)).rows.map(row => row.ref), [foreign]);
    const first = await service.findCandidates(readSet, { ...request, query, limit: 1 });
    assert.ok(first.nextCursor);
    const signer = readTokenSigner(await f.storage.contextRead.identityForFind());
    const cursor = await signer.decode("cursor", first.nextCursor);
    const page = await service.findCandidates(readSet, { ...request, query, cursor: first.nextCursor });
    assert.deepEqual([...first.items, ...page.items].map(item => item.ref.id), own.map(ref => ref.id).sort());
    assert.equal(first.coverage.omitted.lexical, 0);
    const counts = first.coverage.byType.memory;
    for (const field of ["eligible", "indexed", "scanned", "scannedFraction", "embeddedFraction"]) assert.equal(counts[field], null);
    for (const ref of [foreign, privateRef, historical]) assert.ok(!JSON.stringify({ first, page, cursor }).includes(ref.id));
    await assert.rejects(service.findCandidates(otherSet, { ...request, query, cursor: first.nextCursor }),
      { code: "invalid_cursor" });
  }
  assert.notEqual((await index(readSet)).indexState, empty.indexState);
});

test("lexical admission keeps forget siblings visible and bounds the keyset retry", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const receipt = name => ({ client: "archive", sessionId: "session", messageId: name, role: "user", occurredAtMs: 10 });
  const core = await f.insert("heron core");
  const legacy = await f.insert("heron legacy", { axis: 1 });
  const source = await f.insert("heron denied", { receipts: [receipt("denied")] });
  const fourthHidden = await f.insert("heron forgotten");
  const shared = receipt("shared");
  const sibling = await f.insert("heron replay", { receipts: [shared] });
  const visible = await f.insert("heron first visible");
  const last = await f.insert("heron second visible");
  // Make the ID tiebreak put the hidden rows ahead even when the planner uses an owner-only scan.
  const hiddenRefs = [core, legacy, source, fourthHidden];
  const visibleRefs = [sibling, visible, last];
  const refs = [...hiddenRefs, ...visibleRefs];
  for (const [i, ref] of refs.entries()) {
    const id = `heron-${i}`;
    await f.pool.query("UPDATE memories SET id = $1 WHERE user_id = $2 AND id = $3", [id, owner, ref.id]);
    await f.pool.query("UPDATE core_memory_receipts SET memory_id = $1 WHERE user_id = $2 AND memory_id = $3", [id, owner, ref.id]);
    ref.id = id;
  }
  for (const { id } of [core, fourthHidden]) {
    await f.seedFact(owner, { ...scope, origin: "forget", kind: "identity", actionId: id, memoryId: id });
  }
  await f.pool.query("UPDATE core_owner_state SET legacy_facts_ready = true WHERE user_id = $1", [owner]);
  await f.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
    SELECT 'legacy', user_id, 'text', 'forget', text_hash, embedding FROM memories WHERE user_id = $1 AND id = $2`, [owner, legacy.id]);
  await f.pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, 'archive', 'session', 'denied')`, [owner]);

  const { uow, fence, hydrate } = f.storage;
  const siblingReceipts = async () => {
    const [row] = await uow.run(owner, { readOnly: true }, tx => hydrate.hydrate(tx, readSet,
      [{ type: "memory", id: sibling.id, namespace: null }], "read"));
    return row.receipts;
  };
  assert.deepEqual(await siblingReceipts(), [shared]);
  await f.pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, 'removed', 'archive', 'session', 'shared', 'user', now())`, [owner]);

  const lexical = async depth => {
    f.statements.length = 0;
    const result = await cut(f.storage, "heron", depth);
    return { ...result, pools: f.statements.filter(({ sql }) => isPool(sql)) };
  };
  const large = await lexical(refs.length);
  assert.deepEqual(large.rows.map(row => row.ref), visibleRefs);
  assert.equal(large.matched, 3);
  assert.equal(large.pools.length, 1);
  const admitted = await uow.run(owner, { readOnly: true }, tx => fence.assertVisible(tx, readSet,
    refs.map(({ id, type }) => ({ id, type, namespace: null }))));
  assert.deepEqual(admitted.map(ref => ref.id), visibleRefs.map(ref => ref.id));

  assert.deepEqual(await siblingReceipts(), []);
  const { items: [item] } = await f.service().fetchEvidence(readSet, { refs: [sibling], intent: "current" });
  assert.deepEqual(item.provenance.coverage, { status: "complete", included: 0, omitted: 0 });
  assert.deepEqual(item.provenance.sources, []);
  assert.deepEqual(item.provenance.receiptMetadata, []);

  const extended = await lexical(1);
  assert.deepEqual(extended.rows.map(row => row.ref), [sibling]);
  assert.equal(extended.matched, 3);
  assert.equal(extended.pools.length, 2);
  assert.ok(extended.pools.every(({ sql }) => !/\bOFFSET\b/iu.test(sql)));
  assert.equal(extended.pools[1].values[9], fourthHidden.id);
  assert.deepEqual(extended.pools[1].values[10], hiddenRefs.map(ref => ref.id));
  for (let i = 0; i < 5; i++) {
    const hidden = await f.insert(`heron extra ${i}`);
    const id = `heron-0${i}`;
    await f.pool.query("UPDATE memories SET id = $1 WHERE user_id = $2 AND id = $3", [id, owner, hidden.id]);
    await f.seedFact(owner, { ...scope, origin: "forget", kind: "identity", actionId: id, memoryId: id });
  }
  const truncated = await lexical(1);
  assert.deepEqual(truncated.rows, []);
  assert.equal(truncated.matched, null);
  assert.equal(truncated.pools.length, 2);
});

test("capped admission reports a short result as partial at depth one and the public horizons", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  await f.hideHigherMatches(await f.insert("tern migration"), 512);
  const service = f.service();
  const { contextRead } = f.storage;
  const lexical = contextRead.lexical;
  const query = "tern";
  const shortAtOne = await cut(f.storage, query, 1);
  assert.deepEqual(shortAtOne, { rows: [], matched: null });

  for (const forcedDepth of [1, 24, undefined]) {
    for (const operation of ["find", "compact"]) {
      const depth = forcedDepth ?? (operation === "find" ? 24 : 64);
      await t.test(`${operation} at depth ${depth}${forcedDepth ? " (overridden)" : ""}`, async () => {
        contextRead.lexical = forcedDepth === undefined ? lexical :
          (tx, set, types, text, _, call) => lexical(tx, set, types, text, forcedDepth, call);
        f.statements.length = 0;
        let coverage;
        if (operation === "find") {
          const result = await service.findCandidates(readSet, { ...request, query, limit: depth });
          assert.deepEqual(result.items, []);
          assert.equal(result.nextCursor, null);
          coverage = result.coverage;
        } else {
          const result = await service.readContext(readSet, { ...compact, query, semantic: false });
          assert.deepEqual(result.assembly.items, []);
          coverage = result.diagnostics.candidates.coverage;
        }
        const caps = f.statements.filter(({ sql }) => isPool(sql)).map(({ values }) => values[7]);
        assert.deepEqual(caps, [depth * 4, depth * 4]);
        assert.equal(coverage.status, "partial");
        assert.equal(coverage.omitted.lexical, null);
      });
    }
  }

  await f.pool.query(`DELETE FROM core_forgotten_sources
    WHERE user_id = $1 AND (client, session_id, message_id) = ('archive', 'session', 'withdrawn')`, [owner]);
  const full = await service.findCandidates(readSet, { ...request, query, limit: 24 });
  assert.equal(full.items.length, 24);
  assert.equal(full.coverage.status, "complete");
  assert.equal(full.coverage.omitted.lexical, null);
});

test("the keyset crosses unequal scores without readmitting first-pool IDs after scores drop", migrationDbTest, async t => {
  const scoreSql = "pgroonga_score(tableoid, ctid)";
  const scores = "CASE WHEN id = 'z-visible' THEN 4 WHEN id = 'zz-next' THEN 2 ELSE 8 END";
  let changedPlan = false;
  const f = await openRanking(t, { intercept(sql, values, execute) {
    if (!isPool(sql)) return execute();
    const score = changedPlan && values.length > 8 ? "0::float8" : `(${scores})`;
    return execute(sql.replaceAll(scoreSql, score), values);
  } });
  await f.seedOwners();
  const first = await f.hideHigherMatches(await f.insert("oriole one"), 7);
  const second = await f.insert("oriole two");
  await f.pool.query("UPDATE memories SET id = 'zz-next' WHERE user_id = $1 AND id = $2", [owner, second.id]);
  for (const secondScore of [2, 0]) {
    changedPlan = secondScore === 0;
    f.statements.length = 0;
    const { rows, matched } = await cut(f.storage, "oriole", 2);
    assert.deepEqual(rows.map(row => [row.ref.id, row.score]), [[first.id, 4], ["zz-next", secondScore]]);
    assert.equal(matched, 2);
    assert.equal(f.statements.filter(({ sql }) => isPool(sql)).length, 2);
  }
});

test("a database statement timeout rolls back without leaking a partial read and the next run succeeds", migrationDbTest, async t => {
  let arm = false;
  let cancelled;
  let abort;
  const f = await openRanking(t, { async intercept(sql, values, execute) {
    if (!isPool(sql)) return execute();
    if (abort) {
      const result = await execute();
      abort.abort();
      return result;
    }
    if (!arm) return execute();
    try {
      const { rows: [setting] } = await execute("SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'", []);
      assert.ok(setting.ms > 0 && setting.ms < 200);
      return await execute("SELECT pg_sleep(1)", []);
    } catch (error) {
      cancelled = error.code;
      throw error;
    }
  } });
  await f.seedOwners();
  await f.insert("deadline penguin");
  const service = f.service();
  const query = { ...compact, semantic: false, query: "penguin" };
  arm = true;
  await assert.rejects(service.readContext(readSet, query, { deadlineAtMs: performance.now() + 175 }), error => {
    assert.equal(error.code, "index_unavailable");
    assert.equal(error.diagnostics.coverage.status, "unavailable");
    assert.equal(error.diagnostics.coverage.byType.memory.eligible, null);
    assert.ok(!JSON.stringify(error.diagnostics).includes("penguin"));
    return true;
  });
  assert.equal(cancelled, "57014");
  const pool = f.statements.findIndex(({ sql }) => isPool(sql));
  assert.equal(f.statements[pool + 1].sql, "ROLLBACK");
  arm = false;
  abort = new AbortController();
  await assert.rejects(service.readContext(readSet, query, { signal: abort.signal }), { code: "index_unavailable" });
  abort = undefined;
  const fresh = await service.readContext(readSet, query);
  assert.deepEqual(fresh.assembly.items, [{ date: null, body: "deadline penguin" }]);
});

test("compact hybrid memory delivers vector-only evidence and fences a retained candidate page after forget", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const lexical = await f.insert("petrel tracking", { axis: 1 });
  const close = await f.insert("albatross migration");
  let calls = 0;
  const service = f.service({ async embedQuery(requestOwner, text, { budgetClass }) {
    calls++;
    assert.deepEqual([requestOwner, text, budgetClass], [owner, "petrel", "recall"]);
    return { model: "fixture", vector: new Float32Array(vector(0)) };
  } });
  const query = { ...compact, query: "petrel" };
  const read = await service.readContext(readSet, query);
  assert.equal(read.diagnostics.candidates.trace.effective, "hybrid");
  assert.deepEqual(read.assembly.items.map(item => item.body).sort(), ["albatross migration", "petrel tracking"]);
  const coverage = read.diagnostics.candidates.coverage;
  assert.equal(coverage.byType.memory.eligible, null);
  assert.equal(coverage.byType.memory.indexed, null);
  assert.equal(coverage.byType.memory.scannedFraction, null);
  assert.equal(coverage.byType.memory.embeddedFraction, null);
  assert.equal(calls, 1);
  for (const probe of ["memoryVectorsStoredForTarget", "cardVectorsStored", "cardVectorsStoredForTarget", "cardVector"]) {
    assert.equal(f.storage.contextRead[probe], undefined);
  }

  // Compact ReadContext has no cursor input. The sibling Find API pages the same hybrid channel.
  const find = { ...selection, ...options, query: "petrel", semantic: true, limit: 1 };
  const first = await service.findCandidates(readSet, find);
  assert.equal(first.items[0].ref.id, lexical.id);
  assert.ok(first.nextCursor);
  const next = () => service.findCandidates(readSet, { ...find, cursor: first.nextCursor });
  assert.equal((await next()).items[0].ref.id, close.id);
  assert.equal((await service.forget(scope, close.id, sourceRef, { expectedRevision: close.revision })).status, "forgotten");
  await assert.rejects(next(), { code: "cursor_stale" });
  assert.deepEqual((await service.readContext(readSet, query)).assembly.items, [{ date: null, body: "petrel tracking" }]);
});
