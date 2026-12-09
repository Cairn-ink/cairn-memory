import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { sqlitePortScope } from "../src/port-scope.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { openSqliteUnitOfWork } from "../src/uow.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const owner = "owner";
const readOnly = { readOnly: true };
const select = "SELECT value FROM test_rows ORDER BY value";
const internal = { code: "internal_error" };

function fixture(t) {
  const file = scratch();
  const setup = new DatabaseSync(file.path);
  try {
    setup.exec("CREATE TABLE test_rows(value INTEGER); INSERT INTO test_rows VALUES (1), (2)");
  } finally {
    setup.close();
  }
  const store = openSqliteUnitOfWork(file.path);
  t.after(async () => {
    try { await store.close(); }
    finally { file.remove(); }
  });
  return store;
}

function read(store, body) {
  return store.uow.run(owner, readOnly, tx => store.port(tx, owner, {}, body));
}

function trackPrepares(t) {
  const prepare = DatabaseSync.prototype.prepare;
  const sqls = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    sqls.push(sql);
    return prepare.call(this, sql);
  });
  return sqls;
}

test("reader leases separate statements for nested iterators of identical SQL", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  await read(store, db => {
    const first = db.prepare(select);
    const second = db.prepare(select);
    const outer = first.iterate();
    assert.equal(outer.next().value.value, 1);
    assert.deepEqual(Array.from(second.iterate(), row => row.value), [1, 2]);
    assert.deepEqual(Array.from(db.prepare(select).iterate(), row => row.value), [1, 2]);
    assert.deepEqual(Array.from(outer, row => row.value), [2]);
    const again = db.prepare(select).iterate();
    assert.equal(outer.next().done, true);
    assert.deepEqual(Array.from(again, row => row.value), [1, 2]);
  });
  assert.equal(prepares.filter(sql => sql === select).length, 3);
});

test("the reader reuses the statement across transactions and sees a committed write", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const values = db => db.prepare(select).all().map(row => row.value);
  assert.deepEqual(await read(store, values), [1, 2]);
  await store.uow.run(owner, {}, tx => store.port(tx, owner, { write: true }, db =>
    db.prepare("INSERT INTO test_rows VALUES (3)").run()));
  assert.deepEqual(await read(store, values), [1, 2, 3]);
  assert.equal(prepares.filter(sql => sql === select).length, 1);
});

test("single SELECT and WITH statements stay reusable through ordinary reader controls", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const reads = ["; /* leading trivia */ sElEcT ';' AS value; -- trailing trivia",
    "-- leading trivia\n WiTh settings AS (SELECT query_only FROM pragma_query_only) SELECT query_only AS value FROM settings"];
  for (let i = 0; i < 2; i++) {
    await read(store, db => {
      db.exec("SELECT ';'; WITH ignored AS (SELECT 1) SELECT * FROM ignored");
      assert.equal(typeof db.prepare("PRAGMA data_version").get().data_version, "number");
      assert.deepEqual(reads.map(sql => db.prepare(sql).get().value), [";", 1]);
    });
  }
  for (const sql of reads) assert.equal(prepares.filter(text => text === sql).length, 1);
  assert.equal(prepares.filter(sql => sql === "PRAGMA data_version").length, 2);
});

test("preparing multiple statements as one string retires the reader cache", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const firstValue = db => db.prepare(select).get().value;
  assert.equal(await read(store, firstValue), 1);
  await read(store, db => {
    assert.equal(db.prepare("SELECT ';' AS value; /* separator */ SELECT 2").get().value, ";");
  });
  assert.equal(await read(store, firstValue), 1);
  assert.equal(await read(store, firstValue), 1);
  assert.equal(prepares.filter(sql => sql === select).length, 3);
});

test("compact and full Context Read leave the reader cache active", async t => {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { contextRead: true, contextRawRead: true } });
  const scope = { owner, namespace: null };
  const readSet = { owner, namespaces: [null], accessGenerations: [1] };
  const text = "The sextant log records a heading.";
  const session = { client: "fixture", sessionId: "observation" };
  await adapter.uow.run(owner, { pauseLock: true }, async tx => {
    await adapter.raw.importArchive(tx, scope, session, [{ id: "turn", role: "user", content: text, occurredAtMs: 10 }]);
    await adapter.memories.insert(tx, scope, {
      text, kind: "fact", origin: "explicit", confidence: 1, embedding: null,
      source: { kind: "mcp", client: null, sessionId: null }, textHash: "sha256:" + sha256(text),
    }, [{ ...session, messageId: "turn", role: "user", occurredAtMs: 10, excerpt: text }], 1);
  });
  const service = createMemoryService({ profile: "keyless-local", storage: adapter, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const prepares = trackPrepares(t);
  const sql = "SELECT 1 AS value";
  const cachedRead = db => db.prepare(sql).get().value;
  assert.equal(await read(storage, cachedRead), 1);
  for (const representation of ["memory-compact-v1", "representation-v2"]) {
    const result = await service.readContext(readSet, {
      query: "sextant", types: ["memory"], intent: "current", semantic: false, raw: false, representation,
    });
    assert.equal(result.assembly.items.length, 1);
    assert.equal(await read(storage, cachedRead), 1);
    assert.equal(prepares.filter(text => text === sql).length, 1);
  }
});

test("a new reader snapshot sees columns added by the writer", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const sql = "SELECT * FROM test_rows ORDER BY value";
  const rows = db => db.prepare(sql).all().map(row => ({ ...row }));
  assert.deepEqual(await read(store, rows), [{ value: 1 }, { value: 2 }]);
  await store.uow.run(owner, {}, tx => store.port(tx, owner, { write: true }, db => {
    db.exec("ALTER TABLE test_rows ADD COLUMN detail TEXT DEFAULT 'added'");
  }));
  assert.deepEqual(await read(store, rows), [{ value: 1, detail: "added" }, { value: 2, detail: "added" }]);
  await read(store, db => {
    const statement = db.prepare(sql);
    if (typeof statement.columns === "function") {
      assert.deepEqual(statement.columns().map(column => column.name), ["value", "detail"]);
    }
  });
  assert.equal(prepares.filter(text => text === sql).length, 2);
});

test("a new reader snapshot sees columns added by an attached database writer", async t => {
  const store = fixture(t);
  const file = scratch();
  const writer = new DatabaseSync(file.path);
  t.after(() => {
    try { writer.close(); }
    finally { file.remove(); }
  });
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE test_rows(value INTEGER); INSERT INTO test_rows VALUES (1)");
  const rows = db => db.prepare("SELECT * FROM aux.test_rows").all().map(row => ({ ...row }));
  assert.deepEqual(await read(store, db => {
    db.prepare("/* attach for this reader */ ATTACH DATABASE ? AS aux").run(file.path);
    return rows(db);
  }), [{ value: 1 }]);
  writer.exec("ALTER TABLE test_rows ADD COLUMN detail TEXT DEFAULT 'added'");
  assert.deepEqual(await read(store, rows), [{ value: 1, detail: "added" }]);
});

test("reader statements see temp schema changes between and within transactions", async t => {
  const store = fixture(t);
  const rows = db => db.prepare("SELECT * FROM temp.test_rows").all().map(row => ({ ...row }));
  assert.deepEqual(await read(store, db => {
    db.exec(`/* permit temp writes */ PRAGMA query_only = OFF;
      CREATE TEMP TABLE test_rows(value INTEGER);
      INSERT INTO temp.test_rows VALUES (1);
      PRAGMA query_only = ON`);
    return rows(db);
  }), [{ value: 1 }]);
  assert.deepEqual(await read(store, db => {
    db.exec(`PRAGMA query_only = OFF;
      ALTER TABLE temp.test_rows ADD COLUMN detail TEXT DEFAULT 'added';
      PRAGMA query_only = ON`);
    const before = rows(db);
    db.exec(`PRAGMA query_only = OFF;
      ALTER TABLE temp.test_rows ADD COLUMN note TEXT DEFAULT 'new';
      PRAGMA query_only = ON`);
    return [before, rows(db)];
  }), [[{ value: 1, detail: "added" }], [{ value: 1, detail: "added", note: "new" }]]);
});

for (const [method, disableQueryOnly] of [
  ["prepare", db => db.prepare("EXPLAIN PRAGMA query_only = OFF")],
  ["exec", db => db.exec("SELECT 1; /* reader control */ ExPlAiN PRAGMA query_only = OFF")],
]) {
  test(`EXPLAIN PRAGMA through ${method} retires the reader cache before temp schema changes`, async t => {
    const store = fixture(t);
    const sql = "SELECT * FROM temp.test_rows";
    const rows = db => db.prepare(sql).all().map(row => ({ ...row }));
    const prepares = trackPrepares(t);
    assert.deepEqual(await read(store, db => {
      disableQueryOnly(db);
      db.exec("CREATE TEMP TABLE test_rows(value INTEGER); INSERT INTO temp.test_rows VALUES (1)");
      return rows(db);
    }), [{ value: 1 }]);
    assert.deepEqual(await read(store, db => {
      db.exec("ALTER TABLE temp.test_rows ADD COLUMN detail TEXT DEFAULT 'added'");
      return rows(db);
    }), [{ value: 1, detail: "added" }]);
    await read(store, rows);
    assert.equal(prepares.filter(text => text === sql).length, 3);
  });
}

test("a nested port scope cannot borrow its caller's live statement", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  await store.uow.run(owner, readOnly, async tx => {
    let nested;
    await store.port(tx, owner, {}, db => {
      const outer = db.prepare(select).iterate();
      assert.equal(outer.next().value.value, 1);
      nested = store.port(tx, owner, {}, db => Array.from(db.prepare(select).iterate(), row => row.value));
      assert.deepEqual(Array.from(db.prepare(select).iterate(), row => row.value), [1, 2]);
      assert.deepEqual(Array.from(outer, row => row.value), [2]);
      assert.equal(db.prepare(select).get().value, 1);
    });
    assert.deepEqual(await nested, [1, 2]);
  });
  assert.equal(prepares.filter(sql => sql === select).length, 3);
});

test("statement discovery preserves own methods and overrides", async t => {
  const store = fixture(t);
  const prepare = DatabaseSync.prototype.prepare;
  const overrideSQL = "SELECT 1 AS value";
  const ownOnlySQL = "SELECT 2 AS value";
  const iterations = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const statement = prepare.call(this, sql);
    if (sql === overrideSQL || sql === ownOnlySQL) {
      const iterate = statement.iterate.bind(statement);
      const wrapped = function* (...args) {
        iterations.push(sql);
        yield* iterate(...args);
      };
      if (sql === ownOnlySQL) return { iterate: wrapped };
      statement.iterate = wrapped;
    }
    return statement;
  });
  const rows = await read(store, db => {
    const overridden = Array.from(db.prepare(overrideSQL).iterate(), row => row.value);
    const ownOnly = db.prepare(ownOnlySQL);
    return [overridden, typeof ownOnly.iterate === "function" ? Array.from(ownOnly.iterate(), row => row.value) : null];
  });
  assert.deepEqual({ rows, iterations }, { rows: [[1], [2]], iterations: [overrideSQL, ownOnlySQL] });
});

test("finalizing a reader wrapper invalidates its iterators without closing another wrapper", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const failure = await read(store, db => {
    try {
      for (const key of ["close", Symbol.dispose]) {
        const statement = db.prepare(select);
        if (typeof statement[key] !== "function") continue;
        const other = db.prepare(select);
        const iterator = statement.iterate();
        const overlapping = statement.iterate();
        assert.equal(iterator.next().value.value, 1);
        assert.equal(overlapping.next().value.value, 1);
        statement[key]();
        for (const closed of [iterator, overlapping]) {
          assert.throws(() => closed.next(), { code: "ERR_INVALID_STATE" });
          assert.throws(() => closed.return(), { code: "ERR_INVALID_STATE" });
        }
        const before = prepares.length;
        assert.equal(other.get().value, 1);
        assert.equal(prepares.length, before);
      }
    } catch (error) {
      // Preserve the assertion details across the port's error normalization.
      return error;
    }
  });
  if (failure) throw failure;
});

test("a cached SQL text still passes the outer transaction control guard", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("BEGIN");
  const sql = "/* comment */ COMMIT";
  const cache = { enabled: true, statements: new Map([[sql, db.prepare(sql)]]) };
  const scope = sqlitePortScope(db, operation => operation(), cache);
  try {
    assert.throws(() => scope.connection.prepare(sql), internal);
    assert.equal(db.isTransaction, true);
  } finally {
    scope.revoke();
    db.exec("ROLLBACK");
  }
});

test("revocation returns live native iterators and permits reuse in the next scope", async t => {
  const store = fixture(t);
  const probe = new DatabaseSync(":memory:");
  const iterator = probe.prepare("SELECT 1").iterate();
  const prototype = Object.getPrototypeOf(iterator);
  iterator.return();
  probe.close();
  const nativeReturn = prototype.return;
  const returned = t.mock.method(prototype, "return", function () { return nativeReturn.call(this); });
  const prepares = trackPrepares(t);
  let escaped;
  await read(store, db => {
    escaped = db.prepare(select).iterate();
    assert.equal(escaped.next().value.value, 1);
  });
  assert.equal(returned.mock.callCount(), 1);
  assert.throws(() => escaped.next(), internal);
  assert.equal(await read(store, db => db.prepare(select).get().value), 1);
  assert.equal(prepares.filter(sql => sql === select).length, 1);
});

test("the cache retains 128 exact SQL texts and evicts the least recently used", async t => {
  const store = fixture(t);
  const prepares = trackPrepares(t);
  const sql = index => "SELECT " + index + " AS value";
  await read(store, db => {
    for (let index = 0; index < 128; index++) assert.equal(db.prepare(sql(index)).get().value, index);
    assert.equal(db.prepare(sql(0)).get().value, 0);
    assert.equal(db.prepare(sql(128)).get().value, 128);
  });
  await read(store, db => {
    assert.equal(db.prepare(sql(0)).get().value, 0);
    assert.equal(db.prepare(sql(2)).get().value, 2);
    assert.equal(db.prepare(sql(1)).get().value, 1);
  });
  assert.equal(prepares.filter(text => text === sql(0)).length, 1);
  assert.equal(prepares.filter(text => text === sql(2)).length, 1);
  assert.equal(prepares.filter(text => text === sql(1)).length, 2);
});

test("statement options on one reader wrapper cannot change another wrapper", async t => {
  const store = fixture(t);
  await read(store, db => {
    const configured = db.prepare(select);
    const standard = db.prepare(select);
    configured.setReadBigInts(true);
    assert.equal(configured.get().value, 1n);
    assert.equal(standard.get().value, 1);
  });
  assert.equal(await read(store, db => db.prepare(select).get().value), 1);
});

test("expanded SQL uses only the current wrapper's bindings", async t => {
  const store = fixture(t);
  const sql = "SELECT ? AS value";
  await read(store, db => {
    const first = db.prepare(sql);
    first.get(1);
    const second = db.prepare(sql);
    assert.equal(second.expandedSQL, "SELECT NULL AS value");
    second.get(2);
    assert.equal(second.expandedSQL, "SELECT 2.0 AS value");
    assert.equal(first.expandedSQL, "SELECT 1.0 AS value");
  });
  await read(store, db => assert.equal(db.prepare(sql).expandedSQL, "SELECT NULL AS value"));
});
