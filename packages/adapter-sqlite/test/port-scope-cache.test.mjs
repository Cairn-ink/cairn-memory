import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sqlitePortScope } from "../src/port-scope.mjs";
import { openSqliteUnitOfWork } from "../src/uow.mjs";
import { scratch } from "./storage-fixtures.mjs";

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
    });
    assert.deepEqual(await nested, [1, 2]);
  });
  assert.equal(prepares.filter(sql => sql === select).length, 3);
});

test("a cached SQL text still passes the outer transaction control guard", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("BEGIN");
  const sql = "/* comment */ COMMIT";
  const scope = sqlitePortScope(db, operation => operation(), new Map([[sql, db.prepare(sql)]]));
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
