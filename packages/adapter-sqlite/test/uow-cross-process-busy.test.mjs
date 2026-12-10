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
    db.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('child released')");
    const start = once(process, "message");
    process.send("locked");
    await start;
    await setTimeout(Number(holdMs));
    db.exec("COMMIT");
    db.close();
    process.disconnect();
  `, filename, String(holdMs)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [status] = await Promise.race([once(child, "message"), exited.then(([code, signal]) => {
    assert.fail(`writer exited before taking the lock (${code ?? signal})`);
  })]);
  assert.equal(status, "locked");
  child.send("start");
  return async () => assert.deepEqual(await exited, [0, null]);
}

function events(store, tx) {
  return store.port(tx, owner, {}, db => db.prepare("SELECT name FROM events ORDER BY name").all().map(row => row.name));
}

test("a write waits for another process to commit a short transaction", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const released = await holdWriter(t, store.filename, 100);
  await store.uow.run(owner, {}, async tx => {
    // This signal from the child becomes visible only after its commit releases the lock.
    assert.deepEqual(await events(store, tx), ["child released"]);
    await store.port(tx, owner, { write: true }, db => db.exec("INSERT INTO events VALUES ('parent wrote')"));
  });
  await released();
  assert.deepEqual(await store.uow.run(owner, { readOnly: true }, tx => events(store, tx)),
    ["child released", "parent wrote"]);
});

test("a write reports storage_busy when another process holds the lock past the budget", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const released = await holdWriter(t, store.filename, 400);
  await assert.rejects(store.uow.run(owner, {}, () => assert.fail("writer callback ran")), {
    code: "storage_busy", retryable: true,
  });
  await released();
});

test("a WAL reader completes while another process holds the write lock", { timeout: 5000 }, async t => {
  const store = fixture(t);
  const released = await holdWriter(t, store.filename, 400);
  const read = () => store.uow.run(owner, { readOnly: true }, tx => events(store, tx));
  assert.deepEqual(await read(), []);
  await released();
  assert.deepEqual(await read(), ["child released"]);
});
