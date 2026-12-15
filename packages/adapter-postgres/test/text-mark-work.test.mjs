import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { allDigests, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";
import { coreDigest, engineLegacyDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareTrustedRowMatchFact } from "../../core/src/privacy/fact-match.mjs";
import { scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import * as adapter from "../src/index.mjs";
import { setUnicodeIdentityForTest, unicodeIdentity } from "../src/text-marks.mjs";
import { readCandidate } from "../src/memory-rows.mjs";
import { createRowFactCheck, rowFactCandidate, rowVisibilityPolicy } from "../src/memory-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const { core, v1 } = PRIVACY_REDACTION_VERSIONS;
const { owner } = scope;
const options = () => ({ owner, deadlineMs: Date.now() + 10_000 });

async function fixture(t, count = 1) {
  const { pool, source } = await migrationDatabase(t);
  const query = pool.query.bind(pool);
  async function seed(user, size) {
    await query("INSERT INTO users(id) VALUES ($1)", [user]);
    await query(`INSERT INTO memories(id,user_id,text,kind,text_hash,embedding,embedding_model,source_kind)
      SELECT $1 || i, $1, 'kiln ' || i, 'fact', md5(i::text), array_fill(1::real, ARRAY[1536])::vector,
        'fixture','mcp' FROM generate_series(1,$2::integer) i`, [user, size]);
  }
  await seed(owner, count);
  const hook = {};
  const uow = adapter.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { release: connection.release, async query(sql, values) {
      const result = await connection.query(sql, values);
      await hook.after?.(sql, result);
      return result;
    } };
  } });
  const advance = (args = options()) => adapter.advanceTextMarkWork(uow, args);
  const rows = async () => (await query("SELECT *, core_text_marks AS marks FROM memories ORDER BY id")).rows;
  const state = async () => (await query("SELECT * FROM core_text_mark_state WHERE user_id=$1", [owner])).rows[0];
  return { pool, query, uow, advance, rows, state, hook, seed };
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

test("backfilled marks agree with recomputing each verdict", migrationDbTest, async t => {
  const { uow, advance, rows: read } = await fixture(t, 0);
  const memories = adapter.createPostgresMemoryStore({ textMarks: false, nearDuplicate: false, lineageSecret: randomUUID() });
  await uow.run(owner, { pauseLock: true }, async tx => {
    for (const text of ["kiln supplies", "下星期整理 glazes", "窯".repeat(4001)]) {
      await memories.insert(tx, scope, { text, textHash: "sha256:" + (await coreDigest(randomUUID())).value,
        kind: "fact", origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null },
        embedding: { model: "test", vector: [0, 1, ...Array(1534).fill(0)] } }, [], 1);
    }
  });
  assert.deepEqual((await read()).map(r => r.marks), [null, null, null]);
  assert.equal((await advance()).status, "done");
  const rows = await read();
  const facts = [];
  const long = "窯".repeat(4001);
  for (const r of rows) {
    await usable(r);
    facts.push(exact(await coreDigest(r.text)), exact(await hostedV1Digest(r.text)));
    if (r.text !== long) facts.push(exact(await engineLegacyDigest(r.text)));
  }
  assert.ok(!rows.find(r => r.text === long).marks.sha.some(d => d.pipeline === "engine-legacy"));
  for (const stored of facts) {
    const baseline = await Promise.all(rows.map(r => hides(stored, r, null)));
    assert.ok(baseline.includes(true) && baseline.includes(false));
    assert.deepEqual(await Promise.all(rows.map(r => hides(stored, r, r.marks))), baseline);
  }
});

for (const change of ["text = 'changed'", "revision = revision + 1"]) {
  test(`concurrent ${change} skips the stale write`, migrationDbTest, async t => {
    const { query, hook, advance, rows } = await fixture(t);
    const control = new AbortController();
    let changed = false;
    hook.after = async sql => {
      if (!changed && sql.includes("sha256") && !sql.includes("UPDATE memories")) {
        changed = true;
        await query("UPDATE memories SET " + change);
      }
      if (sql.includes("UPDATE memories")) control.abort();
    };
    assert.equal((await advance({ owner, signal: control.signal })).status, "more");
    assert.ok(changed);
    assert.equal((await rows())[0].marks, null);
    assert.equal((await advance()).status, "done");
    await usable((await rows())[0]);
  });
}

test("identity change sweeps rows outside the pending index", migrationDbTest, async t => {
  const { advance, state, rows } = await fixture(t);
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(async () => "cp:1:0123456789abcdef");
  await advance();
  const before = await state();
  setUnicodeIdentityForTest();
  assert.equal((await advance()).status, "done");
  await usable((await rows())[0]);
  assert.notEqual((await state()).swept_key, before.swept_key);
  assert.equal((await state()).swept_key, JSON.stringify({ core, v1, unicode: await unicodeIdentity() }));
});

test("active lease is busy, expired lease can be taken over", migrationDbTest, async t => {
  const { hook, advance, query, state } = await fixture(t);
  let busy;
  hook.after = async sql => {
    if (sql.includes("sha256")) {
      hook.after = undefined;
      busy = (await advance()).status;
      await query("UPDATE core_text_mark_state SET lease_until = now() - interval '1 second'");
      assert.equal((await advance()).status, "done");
    }
  };
  assert.equal((await advance()).status, "more");
  assert.equal(busy, "busy");
  assert.equal((await state()).lease_token, null);
});

test("paused owner has no writes", migrationDbTest, async t => {
  const { advance, query, rows, state } = await fixture(t);
  await query("INSERT INTO memory_pause(user_id,paused) VALUES ($1,true)", [owner]);
  assert.equal((await advance()).status, "paused");
  assert.equal(await state(), undefined);
  assert.equal((await rows())[0].marks, null);
});

for (const [phase, status] of [["lease", "busy"], ["write", "more"]]) {
  test(`owner lock timeout during ${phase} returns ${status}`, migrationDbTest, async t => {
    const { advance, pool, rows, hook } = await fixture(t);
    const client = await pool.connect();
    const lock = () => client.query("SELECT pg_advisory_xact_lock(hashtext('w3:' || $1))", [owner]);
    try {
      await client.query("BEGIN");
      if (phase === "lease") await lock();
      else hook.after = async sql => {
        if (sql.includes("sha256")) await lock();
      };
      const start = Date.now();
      assert.equal((await advance({ owner, deadlineMs: start + 900 })).status, status);
      assert.ok(Date.now() - start < 2500);
      assert.equal((await rows())[0].marks, null);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
}

test("slow writes halve the next page cap down to one", migrationDbTest, async t => {
  const { hook, advance } = await fixture(t, 65);
  const sizes = [];
  hook.after = async (sql, result) => {
    if (sql.includes("UPDATE memories")) {
      sizes.push(result.rowCount);
      await new Promise(resolve => setTimeout(resolve, 260));
    }
  };
  const { status, timing } = await advance();
  assert.equal(status, "done");
  assert.deepEqual(sizes, [32, 16, 8, 4, 2, 1, 1, 1]);
  assert.deepEqual(timing.rowCaps, [...sizes, 1]);
  assert.ok(timing.maxWriteLockMs > 250);
});

for (const kind of ["deadline", "signal"]) {
  test(`${kind} stops between commits and a rerun is idempotent`, migrationDbTest, async t => {
    const { hook, advance, query, state } = await fixture(t, 140);
    const control = new AbortController();
    const now = Date.now;
    let written = false;
    hook.after = async sql => {
      if (sql.includes("UPDATE memories")) written = true;
      if (written && sql === "COMMIT") {
        control.abort();
        if (kind === "deadline") t.mock.method(Date, "now", () => now() + 20_000);
        hook.after = undefined;
      }
    };
    const args = kind === "deadline" ? options() : { owner, signal: control.signal };
    assert.equal((await advance(args)).status, "more");
    t.mock.restoreAll();
    const marked = async () => (await query("SELECT id,xmin::text FROM memories WHERE core_text_marks IS NOT NULL ORDER BY id")).rows;
    const partial = await marked();
    assert.ok(partial.length > 0 && partial.length < 140);
    assert.ok((await state()).cursor);
    assert.equal((await advance()).status, "done");
    const done = await marked();
    assert.equal(done.length, 140);
    assert.deepEqual(done.slice(0, partial.length), partial);
    await advance();
    assert.deepEqual(await marked(), done);
  });
}

test("stable owner pages include pending, stale and stateless owners only", migrationDbTest, async t => {
  const { seed, advance, uow, query } = await fixture(t);
  for (const user of ["a", "b", "c", owner]) {
    if (user !== owner) await seed(user, 1);
    await advance({ ...options(), owner: user });
  }
  await query("UPDATE memories SET revision=revision+1 WHERE user_id='a'");
  await query("UPDATE core_text_mark_state SET swept_key='old' WHERE user_id='b'");
  await query("DELETE FROM core_text_mark_state WHERE user_id='c'");
  const list = after => adapter.listTextMarkWorkOwners(uow, { limit: 2, after });
  assert.deepEqual(await list(null), { owners: ["a", "b"], next: "b" });
  assert.deepEqual(await list("b"), { owners: ["c"], next: null });
});

test("account deletion cascades to state", migrationDbTest, async t => {
  const { advance, query, state } = await fixture(t);
  await advance();
  assert.ok(await state());
  await query("DELETE FROM users WHERE id=$1", [owner]);
  assert.equal(await state(), undefined);
});

test("unavailable identity does no work", migrationDbTest, async t => {
  const { advance, rows, state } = await fixture(t);
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(async () => { throw new Error(); });
  assert.equal((await advance()).status, "noop");
  assert.equal(await state(), undefined);
  assert.equal((await rows())[0].marks, null);
});

test("pending mode repairs later revision changes and direct edits", migrationDbTest, async t => {
  const { advance, rows, query } = await fixture(t, 2);
  await advance();
  await query("UPDATE memories SET revision=revision+1 WHERE id=$1", [owner + 1]);
  await query("UPDATE memories SET text='different' WHERE id=$1", [owner + 2]);
  assert.equal((await advance()).status, "done");
  for (const row of await rows()) await usable(row);
});

test("interrupted sweep under a new identity can revert to the original runtime", migrationDbTest, async t => {
  const { hook, advance, rows, query } = await fixture(t, 3);
  await query("UPDATE memories SET text=repeat('窯', 33000)");
  await advance();
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(async () => "cp:1:0123456789abcdef");
  const control = new AbortController();
  hook.after = sql => {
    if (sql.includes("UPDATE memories")) control.abort();
  };
  assert.equal((await advance({ owner, signal: control.signal })).status, "more");
  assert.equal((await rows()).filter(r => r.marks.versions.unicode.startsWith("cp:1:")).length, 2);
  setUnicodeIdentityForTest();
  assert.equal((await advance()).status, "done");
  for (const row of await rows()) await usable(row);
});

test("pause after selection prevents a mark write", migrationDbTest, async t => {
  const { hook, advance, rows, query } = await fixture(t);
  hook.after = async sql => {
    if (sql.includes("sha256")) {
      hook.after = undefined;
      await query("INSERT INTO memory_pause(user_id,paused) VALUES ($1,true)", [owner]);
    }
  };
  assert.equal((await advance()).status, "paused");
  assert.equal((await rows())[0].marks, null);
});

test("invalid cursor and connection failures expose distinct retry policies", migrationDbTest, async t => {
  const { advance, query } = await fixture(t);
  await query("INSERT INTO core_text_mark_state(user_id,cursor) VALUES ($1,'{')", [owner]);
  await assert.rejects(advance(), { code: "text_mark_invalid_data", retryable: false });
  const uow = adapter.createPostgresUnitOfWork({ async connect() {
    throw Object.assign(new Error(), { code: "08006" });
  } });
  await assert.rejects(adapter.advanceTextMarkWork(uow, options()), { code: "text_mark_connection", retryable: true });
});
