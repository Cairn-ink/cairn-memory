import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { allDigests, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";
import { coreDigest, engineLegacyDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareTrustedRowMatchFact } from "../../core/src/privacy/fact-match.mjs";
import { scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import * as adapter from "../src/index.mjs";
import { encodeTextMarks, setUnicodeIdentityForTest, unicodeIdentity } from "../src/text-marks.mjs";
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
      await hook.after?.(sql, result, values, connection);
      return result;
    } };
  } });
  const advance = (args = options()) => adapter.advanceTextMarkWork(uow, args);
  const rows = async () => (await query("SELECT *, core_text_marks AS marks FROM memories ORDER BY id")).rows;
  const state = async () => (await query("SELECT *, xmin::text AS version FROM core_text_mark_state WHERE user_id=$1", [owner])).rows[0];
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
    const cursor = (await state()).pending_cursor;
    assert.equal(cursor, partial.at(-1).id);
    const resumed = [];
    hook.after = (sql, result, values) => {
      if (sql.includes("WITH candidates")) resumed.push(values[1]);
    };
    assert.equal((await advance()).status, "done");
    assert.equal(resumed[0], cursor);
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
  const { advance, rows, query, hook } = await fixture(t, 2);
  await advance();
  await query("UPDATE memories SET revision=revision+1 WHERE id=$1", [owner + 1]);
  await query("UPDATE memories SET text='different' WHERE id=$1", [owner + 2]);
  const pages = [];
  hook.after = (sql, result, values) => {
    if (sql.includes("WITH candidates")) pages.push({ sql, values });
  };
  assert.equal((await advance()).status, "done");
  assert.deepEqual(pages[0].values, [owner, null]);
  assert.doesNotMatch(pages[0].sql, /versions/);
  assert.match(pages[0].sql, /jsonb_typeof/);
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
  const { hook, advance, rows, query, state } = await fixture(t);
  let paused;
  let releases = 0;
  hook.after = async sql => {
    if (sql.includes("SET lease_token=NULL")) releases++;
    if (sql.includes("sha256")) {
      await query("INSERT INTO memory_pause(user_id,paused) VALUES ($1,true)", [owner]);
      paused = await state();
    }
  };
  assert.equal((await advance()).status, "paused");
  assert.deepEqual(await state(), paused);
  assert.equal(releases, 0);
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

// Encode as the old writer, then restore the worker's runtime before resuming.
async function lateWriter(query, id) {
  const { rows: [row] } = await query("SELECT text, revision FROM memories WHERE id=$1", [id]);
  setUnicodeIdentityForTest(async () => "cp:1:0123456789abcdef");
  try {
    await query("UPDATE memories SET core_text_marks=$2 WHERE id=$1", [id, await encodeTextMarks(row.text, row.revision)]);
  } finally {
    setUnicodeIdentityForTest();
  }
}

test("daily verification repairs a late writer only after expiry", migrationDbTest, async t => {
  const { advance, uow, query, rows, state } = await fixture(t);
  const list = async () => (await adapter.listTextMarkWorkOwners(uow, { limit: 1 })).owners;
  await advance();
  const verified = (await state()).verified_at;
  assert.ok(verified);
  await lateWriter(query, owner + 1);
  assert.deepEqual(await list(), []);
  assert.equal((await advance()).status, "done");
  assert.deepEqual((await state()).verified_at, verified);
  assert.match((await rows())[0].marks.versions.unicode, /^cp:1:/);
  await query("UPDATE core_text_mark_state SET verified_at=now()-interval '25 hours'");
  assert.deepEqual(await list(), [owner]);
  assert.equal((await advance()).status, "done");
  await usable((await rows())[0]);
  assert.deepEqual(await list(), []);
  await query("UPDATE core_text_mark_state SET verified_at=NULL");
  assert.deepEqual(await list(), [owner]);
});

test("bounded discovery continues through 2000 verified owners", migrationDbTest, async t => {
  const { query, uow, seed, hook } = await fixture(t, 0);
  await query("DELETE FROM users WHERE id=$1", [owner]);
  await seed("aa", 1);
  await seed("zz", 1);
  const key = JSON.stringify({ core, v1, unicode: await unicodeIdentity() });
  await query(`WITH added AS (
    INSERT INTO users(id) SELECT 'm'||lpad(i::text,4,'0') FROM generate_series(1,2000) i RETURNING id
  ) INSERT INTO core_text_mark_state(user_id,swept_key,verified_at) SELECT id,$1,now() FROM added`, [key]);
  await query(`INSERT INTO memories(id,user_id,text,kind,text_hash,embedding,embedding_model,source_kind,core_text_marks)
    SELECT user_id,user_id,'kiln','fact',md5(user_id),array_fill(1::real,ARRAY[1536])::vector,'fixture','mcp',$1
    FROM core_text_mark_state`, [await encodeTextMarks("kiln", 1)]);
  const examined = [];
  hook.after = (sql, result) => { if (sql.includes("FROM users")) examined.push(result.rowCount); };
  let after = null;
  const found = [];
  for (let i = 0; i < 8; i++) {
    const page = await adapter.listTextMarkWorkOwners(uow, { limit: 1, after });
    assert.ok(page.owners.length <= 1);
    found.push(...page.owners);
    if (page.next === null) break;
    assert.ok(!after || page.next > after);
    after = page.next;
  }
  assert.deepEqual(found, ["aa", "zz"]);
  assert.ok(examined.length >= 6 && examined.every(n => n <= 500));
  assert.deepEqual(await adapter.listTextMarkWorkOwners(uow, { limit: 1, after: "aa", scanLimit: 7 }),
    { owners: [], next: "m0007" });
  assert.equal(examined.at(-1), 7);
});

test("large verified owner uses only indexed discovery and bounded clean sweep pages", migrationDbTest, async t => {
  const { query, uow, advance, hook, state } = await fixture(t, 2001);
  const key = JSON.stringify({ core, v1, unicode: await unicodeIdentity() });
  await query("UPDATE memories SET core_text_marks=jsonb_build_object('revision',revision,'versions',$1::jsonb)", [key]);
  await query("INSERT INTO core_text_mark_state(user_id,swept_key,verified_at) VALUES ($1,$2,now())", [owner,key]);
  const captured = [];
  hook.after = (sql, result, values) => { if (sql.includes("memories")) captured.push({ sql, values }); };
  assert.deepEqual((await adapter.listTextMarkWorkOwners(uow, { limit: 1 })).owners, []);
  assert.equal(captured.length, 1);
  assert.doesNotMatch(captured[0].sql, /versions|sha256/);
  assert.equal(captured[0].sql.match(/EXISTS \(SELECT 1 FROM memories WHERE user_id=u.id/g)?.length, 2);
  await query("UPDATE core_text_mark_state SET verified_at=NULL");
  const ids = (await query("SELECT id FROM memories ORDER BY id")).rows;
  const control = new AbortController();
  hook.after = sql => { if (sql.includes("WITH check_work")) control.abort(); };
  assert.equal((await advance({ owner, signal: control.signal })).status, "more");
  assert.deepEqual(JSON.parse((await state()).cursor), [key, ids[999].id]);
  assert.equal((await state()).verified_at, null);
  const pages = [];
  let writes = 0;
  hook.after = (sql, result, values) => {
    if (sql.includes("versions")) pages.push(values[1]);
    if (sql.includes("UPDATE memories")) writes++;
  };
  assert.equal((await advance()).status, "done");
  assert.deepEqual(pages, [ids[999].id, ids[1999].id]);
  assert.equal(writes, 0);
});

test("blocked page stays inside the read budget", migrationDbTest, async t => {
  const { pool, advance, hook } = await fixture(t);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    let locked = false;
    let timeout;
    hook.after = async (sql, result, values, connection) => {
      if (!locked && sql === "COMMIT") {
        await c.query("LOCK TABLE memories IN ACCESS EXCLUSIVE MODE");
        locked = true;
      }
      if (locked && sql.startsWith("SET LOCAL statement_timeout") && sql.includes("ms")) {
        timeout = (await connection.query("SHOW lock_timeout")).rows[0].lock_timeout;
      }
    };
    const start = Date.now();
    const { status, timing } = await advance({ owner, deadlineMs: start + 900 });
    assert.equal(status, "more");
    assert.match(timeout, /^(?:[1-7]?[0-9]{1,2}|800)ms$/);
    assert.ok(timing.elapsedMs < 1150, String(timing.elapsedMs));
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

test("abort at lease commit starts no read and cleanup respects a new pause", migrationDbTest, async t => {
  const { advance, hook, state, query } = await fixture(t);
  const control = new AbortController();
  let paused;
  let reads = 0;
  hook.after = async sql => {
    if (sql.includes("READ ONLY")) reads++;
    if (sql === "COMMIT" && !paused) {
      control.abort();
      await query("INSERT INTO memory_pause(user_id,paused) VALUES ($1,true)", [owner]);
      paused = await state();
    }
  };
  assert.equal((await advance({ owner, signal: control.signal })).status, "more");
  assert.equal(reads, 0);
  assert.deepEqual(await state(), paused);
});

test("effective timeouts follow remaining budget and page statement timeout preserves progress", migrationDbTest, async t => {
  const { advance, hook, query } = await fixture(t, 33);
  let now = Date.now();
  const deadlineMs = now + 1900;
  t.mock.method(Date, "now", () => now);
  const settings = [];
  const writes = [];
  let commits = 0;
  hook.after = async (sql, result, values, connection) => {
    if (sql.includes("WITH leased") || sql.includes("FOR UPDATE")) {
      writes.push((await connection.query("SHOW lock_timeout")).rows[0].lock_timeout);
    }
    if (sql === "COMMIT") {
      now += 200;
      commits++;
    }
    if (sql.startsWith("SET LOCAL statement_timeout") && sql.includes("ms")) {
      settings.push((await connection.query("SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s")).rows[0]);
      if (commits >= 4) await connection.query("SELECT pg_sleep(2)");
    }
  };
  assert.equal((await advance({ owner, deadlineMs })).status, "more");
  assert.deepEqual(writes, ["1800ms", "1400ms", "1200ms"]);
  assert.deepEqual(settings, [{ l: "1600ms", s: "1700ms" }, { l: "1s", s: "1100ms" }]);
  assert.equal((await query("SELECT id FROM memories WHERE core_text_marks IS NOT NULL")).rowCount, 32);
});

for (const target of ["owner", "row"]) {
  test(`long budget bounds cleanup after ${target} contention`, migrationDbTest, async t => {
    const { advance, pool, hook } = await fixture(t);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      hook.after = async sql => {
        if (sql.includes("WITH candidates")) {
          if (target === "row") await c.query("SELECT id FROM memories FOR UPDATE");
          else await c.query("SELECT pg_advisory_xact_lock(hashtext('w3:' || $1))", [owner]);
        }
        if (sql.includes("SET lease_token=NULL")) await new Promise(resolve => setTimeout(resolve, 100));
      };
      const start = performance.now();
      const { status, timing } = await advance();
      const elapsed = performance.now() - start;
      assert.equal(status, "more");
      assert.ok(elapsed < 2900, String(elapsed));
      assert.ok(elapsed - timing.elapsedMs < 35);
      assert.equal(timing.maxWriteLockMs, 0);
      if (target === "row") assert.ok(timing.maxFailedWriteLockMs >= 1800);
      else assert.equal(timing.maxFailedWriteLockMs, 0);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
}

test("pending position passes a conflicting first row and wraps across calls", migrationDbTest, async t => {
  const { advance, hook, rows, query } = await fixture(t, 2);
  await advance();
  await query("UPDATE memories SET text=repeat('k',262144) WHERE id=$1", [owner + 1]);
  await query("UPDATE memories SET revision=revision+1 WHERE id=$1", [owner + 2]);
  for (let i = 0; i < 3; i++) {
    const control = new AbortController();
    hook.after = async sql => {
      if (sql.includes("WITH candidates")) await query("UPDATE memories SET revision=revision+1 WHERE id=$1", [owner + 1]);
      if (sql.includes("UPDATE memories")) control.abort();
    };
    assert.equal((await advance({ owner, signal: control.signal })).status, "more");
    if (i === 1) await usable((await rows())[1]);
  }
  hook.after = undefined;
  assert.equal((await rows())[0].marks, null);
  assert.equal((await advance()).status, "done");
  await usable((await rows())[0]);
});

test("lease expiry without takeover prevents writes", migrationDbTest, async t => {
  const { advance, query, hook, rows } = await fixture(t);
  hook.after = async sql => {
    if (sql.includes("WITH candidates")) await query("UPDATE core_text_mark_state SET lease_until=now()");
  };
  assert.equal((await advance()).status, "more");
  assert.equal((await rows())[0].marks, null);
});

test("decoded cursor rejects unbindable characters and non-string positions before reads", migrationDbTest, async t => {
  const { advance, hook, query } = await fixture(t);
  const key = JSON.stringify({ core, v1, unicode: await unicodeIdentity() });
  await query("INSERT INTO core_text_mark_state(user_id) VALUES ($1)", [owner]);
  let reads = 0;
  hook.after = sql => { if (sql.includes("READ ONLY")) reads++; };
  for (const pair of [[key, "a\0"], [key, ["x"]], [key, "\ud800"], [key, 1], [false, "x"], null]) {
    await query("UPDATE core_text_mark_state SET cursor=$1", [JSON.stringify(pair)]);
    await assert.rejects(advance(), { code: "text_mark_invalid_data", retryable: false });
  }
  assert.equal(reads, 0);
});

test("database invalid text is permanent and uncertain commit is retryable", migrationDbTest, async t => {
  const { advance, hook } = await fixture(t);
  let code;
  hook.after = async (sql, result, values, connection) => {
    if (sql.includes("WITH candidates")) {
      try {
        await connection.query("SELECT 'bad'::integer");
      } catch (error) {
        code = error.code;
        throw error;
      }
    }
  };
  await assert.rejects(advance(), { code: "text_mark_invalid_data", retryable: false });
  assert.equal(code, "22P02");
  hook.after = sql => { if (sql === "COMMIT") throw new Error(); };
  await assert.rejects(advance(), { code: "text_mark_connection", retryable: true });
});

async function beforeState(t) {
  const db = await migrationDatabase(t, { migrate: false });
  await adapter.applyMigrations(db.source, db.migrations.filter(m => m.id < "0035"));
  return db;
}

test("malformed revisions on 0034 build the index and remain pending", migrationDbTest, async t => {
  const { source, pool, migrations } = await beforeState(t);
  const key = JSON.stringify({ core, v1, unicode: await unicodeIdentity() });
  await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO memories(id,user_id,text,kind,text_hash,embedding,embedding_model,source_kind,core_text_marks)
    SELECT i::text,$1,'kiln '||i,'fact',md5(i::text),array_fill(1::real,ARRAY[1536])::vector,'fixture','mcp',
      jsonb_build_object('revision',r,'versions',$2::jsonb)
    FROM jsonb_array_elements('[1.5,"bad","1",999999999999999999999999]') WITH ORDINALITY AS a(r,i)`, [owner, key]);
  await adapter.applyMigrations(source, migrations);
  await pool.query("INSERT INTO core_text_mark_state(user_id,swept_key) VALUES ($1,$2)", [owner, key]);
  const index = migrations.find(m => m.id.startsWith("0036"));
  const predicate = index.sql.split("WHERE ")[1].trim().replace(/;$/, "");
  assert.equal((await pool.query("SELECT id FROM memories WHERE " + predicate)).rowCount, 4);
  const uow = adapter.createPostgresUnitOfWork(source);
  assert.deepEqual((await adapter.listTextMarkWorkOwners(uow, { limit: 1 })).owners, [owner]);
  assert.equal((await adapter.advanceTextMarkWork(uow, options())).status, "done");
  assert.equal((await pool.query("SELECT id FROM memories WHERE " + predicate)).rowCount, 0);
});

test("0035 releases the users lock queue between attempts", migrationDbTest, async t => {
  const { pool, source, migrations } = await beforeState(t);
  const first = await pool.connect();
  await first.query("BEGIN");
  await first.query("INSERT INTO users(id) VALUES ('first')");
  const applying = adapter.applyMigrations(source, migrations.filter(m => m.id < "0036"));
  try {
    const until = Date.now() + 3000;
    while (!(await pool.query(`SELECT 1 FROM pg_locks WHERE relation='users'::regclass
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND mode='ShareRowExclusiveLock' AND NOT granted`)).rowCount) {
      assert.ok(Date.now() < until, "expected a waiting FK");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const start = performance.now();
    await pool.query("INSERT INTO users(id) VALUES ('second')");
    assert.ok(performance.now() - start < 1000);
  } finally {
    await first.query("ROLLBACK");
    first.release();
    await applying;
  }
});

for (const mode of ["pending", "sweep"]) {
  test(`legacy tab id resumes in ${mode} position`, migrationDbTest, async t => {
    const { advance, hook, query, rows, state } = await fixture(t, 2);
    await query("UPDATE memories SET id=$1,text=repeat('a',262144) WHERE id=$2", ["a\tb", owner + 1]);
    if (mode === "sweep") {
      await lateWriter(query, "a\tb");
      await lateWriter(query, owner + 2);
    }
    const control = new AbortController();
    hook.after = sql => { if (sql.includes("UPDATE memories")) control.abort(); };
    assert.equal((await advance({ owner, signal: control.signal })).status, "more");
    const saved = await state();
    assert.equal(mode === "pending" ? saved.pending_cursor : JSON.parse(saved.cursor)[1], "a\tb");
    const positions = [];
    hook.after = (sql, result, values) => {
      if (sql.includes("WITH candidates") && sql.includes("versions") === (mode === "sweep")) positions.push(values[1]);
    };
    assert.equal((await advance()).status, "done");
    assert.equal(positions[0], "a\tb");
    await usable((await rows())[1]);
  });
}

test("pending position is validated before any scan", migrationDbTest, async t => {
  const { advance, hook } = await fixture(t);
  let reads = 0;
  hook.after = (sql, result) => {
    if (sql.includes("WITH leased")) result.rows[0].pending_cursor = "bad\0id";
    if (sql.includes("READ ONLY")) reads++;
  };
  await assert.rejects(advance(), { code: "text_mark_invalid_data", retryable: false });
  assert.equal(reads, 0);
});

for (const api of ["list", "advance"]) {
  test(`${api} distinguishes transient connect and query failures from data errors`, async () => {
    for (const phase of ["connect", "query"]) {
      for (const code of ["ECONNRESET", "57014", "55P03", "22P02"]) {
        const fail = () => { throw Object.assign(new Error(), { code }); };
        const uow = adapter.createPostgresUnitOfWork({ async connect() {
          if (phase === "connect") fail();
          return { release() {}, async query(sql) {
            if (sql.includes("FROM users")) fail();
            return { rows: [] };
          } };
        } });
        const run = api === "list" ? adapter.listTextMarkWorkOwners(uow, { limit: 1 }) :
          adapter.advanceTextMarkWork(uow, options());
        if (api === "advance" && ["57014", "55P03"].includes(code)) {
          assert.equal((await run).status, code === "57014" ? "more" : "busy");
        } else {
          const retryable = code !== "22P02";
          await assert.rejects(run, { retryable, code: retryable ? "text_mark_connection" : "text_mark_invalid_data" });
        }
      }
    }
  });
}

test("exclusive lock during discovery is retryable", migrationDbTest, async t => {
  const { pool, uow } = await fixture(t);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE memories IN ACCESS EXCLUSIVE MODE");
    await assert.rejects(adapter.listTextMarkWorkOwners(uow, { limit: 1 }),
      { code: "text_mark_connection", retryable: true });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

for (const stop of ["abort", "deadline"]) {
  test(`${stop} during SET LOCAL prevents scan dispatch`, migrationDbTest, async t => {
    const { hook, advance } = await fixture(t);
    const control = new AbortController();
    const args = stop === "abort" ? { owner, signal: control.signal } : options();
    let settings = 0;
    let scans = 0;
    hook.after = sql => {
      if (sql.startsWith("SET LOCAL statement_timeout") && sql.includes("ms")) {
        settings++;
        if (stop === "abort") control.abort();
        else t.mock.method(Date, "now", () => args.deadlineMs - 99);
      }
      if (sql.includes("FROM memories")) scans++;
    };
    assert.equal((await advance(args)).status, "more");
    assert.equal(settings, 1);
    assert.equal(scans, 0);
  });
}

test("alternating identities reach the pending suffix in two turns", migrationDbTest, async t => {
  const { advance, hook, rows } = await fixture(t, 33);
  t.after(() => setUnicodeIdentityForTest());
  const writes = [];
  for (const identity of ["cp:1:0123456789abcdef", "cp:2:0123456789abcdef"]) {
    setUnicodeIdentityForTest(async () => identity);
    const control = new AbortController();
    hook.after = (sql, result) => {
      if (sql.includes("UPDATE memories")) {
        writes.push(result.rowCount);
        control.abort();
      }
    };
    assert.equal((await advance({ owner, signal: control.signal })).status, "more");
  }
  assert.ok((await rows())[32].marks);
  assert.deepEqual(writes, [32, 1]);
});
