import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { openSqliteAdapter } from "../src/index.mjs";
import { forgottenReceiptAddressDenial, forgottenSharerReceiptDenial, receiptAddressDenial } from "../src/receipt-identity.mjs";
import { olderStoreClients, sessionHasher } from "../src/suppressions.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "library", namespace: null };
const keys = [scope.owner, "null"];
const reserved = "mcp-save:library";
const client = "paper-notebook";

// Exhaustive reference over this fixture's Raw-only addresses. Keep the
// original per-message fence test and all three separate digest computations.
function exhaustive(db, hash) {
  const names = ["mcp", ...olderStoreClients(db, scope.owner)];
  const insert = db.prepare("INSERT OR IGNORE INTO cairn_legacy_denials VALUES (?, ?, ?)");
  const fence = db.prepare("SELECT 1 FROM cairn_raw_fences WHERE owner_id=? AND namespace_key=? AND session_hash=?");
  const denied = db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id=? AND namespace_key=? AND fingerprint=?");
  const rows = db.prepare("SELECT session_key, message_key FROM cairn_raw_messages WHERE owner_id=? AND namespace_key=?").all(...keys);
  for (const row of rows) {
    const sessionId = JSON.parse(row.session_key), messageId = JSON.parse(row.message_key);
    for (const client of names) {
      const address = {client, sessionId, messageId};
      const prefix = "alias-removal-v1:" + (client === "mcp" ? "mcp:" : "other:");
      if (fence.get(...keys, hash(scope, client, sessionId)) && explicitSaveAlias(address)) {
        insert.run(...keys, prefix + "session:" + sha256(JSON.stringify(sessionId)));
      }
      for (const token of [forgottenReceiptAddressDenial(address), forgottenSharerReceiptDenial(address), receiptAddressDenial(address)]) {
        if (!denied.get(...keys, token)) continue;
        insert.run(...keys, "alias-resolved-v1:" + token);
        if (explicitSaveAlias(address)) insert.run(...keys, prefix + "message:" + sha256(JSON.stringify([sessionId, messageId])));
      }
    }
  }
}

function snapshot(db) {
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name);
  const tables = db.prepare("PRAGMA table_list").all()
    .filter(row => row.schema === "main" && row.name !== "sqlite_schema").map(row => row.name).sort();
  assert.deepEqual(names, tables);
  return new Map(names.map(name => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]));
}

for (const ordinary of [true, false]) {
  test(ordinary ? "a fence does not skip resolution of an ordinary exact address" :
    "a client known in another namespace resolves a reserved session fence", async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path);
    try {
      async function archive(at, client, sessionId) {
        const key = {scope: at, client, sessionId, eventId:crypto.randomUUID(), payloadDigest:sha256("delivery")};
        await storage.uow.run(at.owner, {pauseLock:true}, tx => storage.raw.archive(tx, key, [
          {id:"entry", role:"user", content:"Library returns", occurredAtMs:100},
          {id:"other", role:"user", content:"Library loans", occurredAtMs:200},
        ]));
      }
      await archive(scope, "mcp", reserved);
      if (ordinary) await archive(scope, client, "ordinary");
      else await archive({...scope, namespace:"books"}, client, "unrelated");
    } finally {
      await storage.close();
    }
    const db = new DatabaseSync(path);
    try {
      const hash = sessionHasher(db.prepare("SELECT session_hash_key FROM cairn_store").get().session_hash_key);
      const sessionId = ordinary ? "ordinary" : reserved;
      db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(...keys, hash(scope, client, sessionId));
      const digest = forgottenSharerReceiptDenial({client, sessionId, messageId:"entry"});
      if (ordinary) db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...keys, digest);
      db.exec("BEGIN IMMEDIATE");
      exhaustive(db, hash);
      const expected = snapshot(db);
      db.exec("ROLLBACK");
      // Compare the resolver in isolation. Both transactions start from the
      // same database before the opener publishes its scheduling checkpoint.
      db.exec("BEGIN IMMEDIATE");
      const { recoverAliases } = await import("../src/alias-removal.mjs");
      recoverAliases(db, scope, hash, olderStoreClients);
      const actual = snapshot(db);
      assert.equal(actual.size, expected.size);
      for (const [name, rows] of expected) assert.deepEqual(actual.get(name), rows, name);
      const proof = ordinary ? "alias-resolved-v1:" + digest :
        "alias-removal-v1:other:session:" + sha256(JSON.stringify(sessionId));
      assert.ok(actual.get("cairn_legacy_denials").some(row => row.fingerprint === proof));
      db.exec("ROLLBACK");
      db.close();
      for (let pass = 0; pass < 2; pass++) {
        const storage = await openSqliteAdapter(path);
        await storage.close();
        const check = new DatabaseSync(path, {readOnly:true});
        try {
          assert.ok(check.prepare("SELECT 1 FROM cairn_legacy_denials WHERE fingerprint=?").get(proof));
        } finally { check.close(); }
      }
      t.diagnostic("Compared " + actual.size + " tables");
    } finally { if (db.isOpen) db.close(); }
  });
}

test("only a new clue for a pending owner repeats recovery", async t => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => { try { await storage?.close(); } finally { remove(); } });
  storage = await openSqliteAdapter(path);
  async function archive(at, client, sessionId, id) {
    const key = {scope:at, client, sessionId, eventId:crypto.randomUUID(), payloadDigest:sha256(id)};
    await storage.uow.run(at.owner, {pauseLock:true}, tx => storage.raw.archive(tx, key,
      [{id, role:"user", content:"Library returns", occurredAtMs:100}]));
  }
  async function close() {
    await storage.close();
    storage = undefined;
  }
  await archive(scope, "mcp", reserved, "entry");
  await close();
  const db = new DatabaseSync(path);
  try {
    const digest = forgottenSharerReceiptDenial({client, sessionId:reserved, messageId:"entry"});
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...keys, digest);
  } finally { db.close(); }
  const prepare = DatabaseSync.prototype.prepare;
  let scans = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (sql.startsWith("SELECT session_hash FROM cairn_raw_fences WHERE owner_id=? AND namespace_key=?")) scans++;
    return prepare.call(this, sql);
  });
  storage = await openSqliteAdapter(path);
  assert.equal(scans, 1);
  await close();
  storage = await openSqliteAdapter(path);
  await storage.uow.run(scope.owner, {}, () => {});
  await archive({...scope, owner:"other"}, client, "elsewhere", "one");
  assert.equal(scans, 1);
  await archive({...scope, namespace:"books"}, client, "elsewhere", "two");
  assert.equal(scans, 2);
  await archive(scope, "mcp", reserved, "three");
  await close();
  storage = await openSqliteAdapter(path);
  assert.equal(scans, 2);
});
