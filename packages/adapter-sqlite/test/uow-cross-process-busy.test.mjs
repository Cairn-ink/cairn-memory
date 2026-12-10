import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteUnitOfWork } from "@cairn-ink/adapter-sqlite";

const owner = "test-owner";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "sqlite-busy-"));
  const filename = join(directory, "store.sqlite");
  let store;
  t.after(async () => {
    try { await store?.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const setup = new DatabaseSync(filename);
  try { setup.exec("CREATE TABLE events (name TEXT PRIMARY KEY) STRICT"); }
  finally { setup.close(); }
  store = openSqliteUnitOfWork(filename);
  return { ...store, filename };
}

async function holdWriter(t, filename, holdMs) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { once } from "node:events";
    import { DatabaseSync } from "node:sqlite";
    import { setTimeout } from "node:timers/promises";
    const [filename, holdMs] = process.argv.slice(1);
    const db = new DatabaseSync(filename);
    db.exec("BEGIN IMMEDIATE");
    const lockedAt = performance.now();
    db.exec("INSERT INTO events VALUES ('child released')");
    const release = once(process, "message");
    process.send("locked");
    await release;
    if (holdMs !== "") await setTimeout(Number(holdMs));
    db.exec("COMMIT");
    process.send(performance.now() - lockedAt);
    db.close();
    process.disconnect();
  `, filename, holdMs === undefined ? "" : String(holdMs)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [status] = await Promise.race([once(child, "message"), exited.then(([code, signal]) => {
    assert.fail(`writer exited before taking the lock (${code ?? signal})`);
  })]);
  assert.equal(status, "locked");
  let heldMs;
  child.once("message", duration => { heldMs = duration; });
  const release = () => child.send("release");
  if (holdMs !== undefined) release();
  return {
    release,
    async released() {
      assert.deepEqual(await exited, [0, null]);
      assert.equal(typeof heldMs, "number");
      return heldMs;
    },
  };
}

function events(store, tx) {
  return store.port(tx, owner, {}, db => db.prepare("SELECT name FROM events ORDER BY name").all().map(row => row.name));
}

test("a write waits for another process to commit a short transaction", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const { release, released } = await holdWriter(t, store.filename);
  const exec = DatabaseSync.prototype.exec;
  let attempted = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    try {
      return exec.call(this, sql);
    } finally {
      if (sql === "BEGIN IMMEDIATE" && !attempted) {
        attempted = true;
        release();
      }
    }
  });
  const written = store.uow.run(owner, {}, async tx => {
    // This signal from the child becomes visible only after its commit releases the lock.
    assert.deepEqual(await events(store, tx), ["child released"]);
    await store.port(tx, owner, { write: true }, db => db.exec("INSERT INTO events VALUES ('parent wrote')"));
  }).then(() => ({ ok: true }), error => ({ ok: false, error }));
  const heldMs = await released();
  assert.deepEqual(await written, { ok: true }, `child held the write lock for ${heldMs.toFixed(1)} ms`);
  assert.deepEqual(await store.uow.run(owner, { readOnly: true }, tx => events(store, tx)),
    ["child released", "parent wrote"]);
});

test("a write reports storage_busy when another process holds the lock past the budget", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const { release, released } = await holdWriter(t, store.filename);
  const started = performance.now();
  await assert.rejects(store.uow.run(owner, {}, () => assert.fail("writer callback ran")), {
    code: "storage_busy", retryable: true,
  });
  const waitedMs = performance.now() - started;
  release();
  await released();
  assert.ok(waitedMs >= 250, `write returned storage_busy after ${waitedMs.toFixed(1)} ms`);
});

test("a WAL reader completes while another process holds the write lock", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const { released } = await holdWriter(t, store.filename, 400);
  const read = () => store.uow.run(owner, { readOnly: true }, tx => events(store, tx));
  assert.deepEqual(await read(), []);
  await released();
  assert.deepEqual(await read(), ["child released"]);
});
