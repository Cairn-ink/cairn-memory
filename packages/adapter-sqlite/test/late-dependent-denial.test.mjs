import test from "node:test";
import { tokenChecks, sentenceChecks, deniedCatalog, cardChecks, refreshChecks, limits, cases, checkCase, now } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

// Install counters before the first scoped statement caches its method descriptors.
test("sqlite denied catalog uses the original eleven statements", async t => {
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const { default: assert } = await import("node:assert/strict");
  let statements = 0;
  for (const [proto, names] of [[DatabaseSync.prototype, ["exec"]], [StatementSync.prototype, ["get", "all", "run", "iterate"]]]) {
    for (const name of names) {
      const original = proto[name];
      t.mock.method(proto, name, function(...args) {
        statements++;
        return original.apply(this, args);
      });
    }
  }
  const load = await deniedCatalog(await local(t));
  statements = 0;
  assert.deepEqual((await load()).items, []);
  assert.equal(statements, 11);
});

for (const name of [...cases, "conflict"]) {
  test("sqlite " + name, async t => {
    // Same scratch store as captureFixture, with the optional readers enabled.
    const file = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { file.remove(); }
    });
    const db = await openStorage(file.path);
    storage = createSqliteAdapter(db, {
      now: () => now,
      capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
    });
    await checkCase(t, name, owner => ({
      storage,
      storedMemories: () => storage.uow.run(owner, { readOnly: true }, tx => db.port(tx, owner, {}, connection =>
        connection.prepare("SELECT id, revision, body FROM cairn_memories WHERE owner_id = ? AND body IS NOT NULL")
          .all(owner).map(({ id, revision, body }) => ({ id, revision, text: JSON.parse(body).text })))),
      storedContent: turn => storage.uow.run(owner, { readOnly: true }, tx => db.port(tx, owner, {}, connection =>
        readRawRow(connection, { owner, namespace: null }, turn, turn.messageId)?.message.content)),
    }));
  });
}

async function local(t) {
  const file = scratch();
  const db = await openStorage(file.path);
  const storage = createSqliteAdapter(db, {
    now: () => now, capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
  });
  t.after(async () => {
    try { await storage.close(); }
    finally { file.remove(); }
  });
  return storage;
}

test("sqlite limits", async t => limits(await local(t)));
test("sqlite bound cards and amendments", async t => cardChecks(await local(t)));
test("sqlite extraction and document refresh", t => refreshChecks(() => local(t)));

for (const change of ["none", "forget", "copy", "ring"]) {
  test("sqlite preparation rechecks " + change, async t => {
    const { default: assert } = await import("node:assert/strict");
    const { createHash } = await import("node:crypto");
    const { DatabaseSync } = await import("node:sqlite");
    const { coreDigest, factIncarnationBody, userFingerprintKey, coreFingerprintLabels } =
      await import("../../core/src/index.mjs");
    const { fixture, sha256 } = await import("./storage-fixtures.mjs");
    const store = await fixture();
    t.after(() => store.close());
    const { adapter: storage } = store;
    assert.equal(storage.durableSourceDenials, true);
    const scope = { owner: "preparation", namespace: null };
    const key = { scope, client: "capture", sessionId: "session", eventId: "event", payloadDigest: sha256("event") };
    const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
    const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
    const install = async (content, actionId) => {
      const fact = { ...scope, kind: "text", origin: "forget", actionId, mode: "exact",
        text: { digests: [await coreDigest(content)] } };
      await write(tx => storage.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact))));
    };
    const original = "A greenhouse notebook records the temperature.";
    const forgotten = "The cedar tree has a yellow marker.";
    await install(forgotten, "first");
    // Native SQLite is keyless. Simulate a provider publishing its first
    // signer in a separate committed transaction, without changing the facts.
    const db = new DatabaseSync(store.path);
    t.after(() => db.close());
    db.exec("CREATE TABLE synthetic_ring (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE synthetic_inbox (content TEXT NOT NULL)");
    db.prepare("INSERT INTO synthetic_inbox VALUES (?)").run(original);
    const loadCopy = () => db.prepare("SELECT content FROM synthetic_inbox").get().content;
    const message = { id: "one", role: "user", occurredAtMs: now, content: loadCopy() };
    const signer = await userFingerprintKey("synthetic", scope.owner, coreFingerprintLabels);
    const native = storage.keys.userKey;
    const published = async () => signer;
    Object.defineProperty(storage.keys, "userKey", {
      get: () => db.prepare("SELECT id FROM synthetic_ring").get() ? published : native,
    });
    const update = t.mock.method(Object.getPrototypeOf(createHash("sha256")), "update");
    const classified = () => update.mock.calls.some(call => call.arguments[0] === original.toLowerCase());
    const token = await read(tx => storage.capture.prepareSourceDenials(tx, key, [message]));
    assert.ok(token);
    assert.ok(classified());
    if (change === "forget") await install(original, "second");
    if (change === "copy") {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE synthetic_inbox SET content = ?").run(forgotten);
      db.exec("COMMIT");
      message.content = loadCopy();
      assert.equal(message.content, forgotten);
    }
    if (change === "ring") db.prepare("INSERT INTO synthetic_ring VALUES (?)").run(signer.id);
    update.mock.resetCalls();
    assert.equal((await write(tx => storage.capture.admit(tx, key, [message], token))).status, "admitted");
    if (change !== "copy") assert.equal(classified(), change !== "none");
    const clean = { ...message, content: "An unrelated control." };
    assert.deepEqual(await read(tx => storage.capture.deniedModelPositions(tx, key, [clean])),
      change === "forget" || change === "copy" ? [0] : []);
    assert.deepEqual((await read(tx => storage.capture.load(tx, key))).messages, [message]);
  });
}

test("sqlite SHA sentences", async t => sentenceChecks(await local(t), "sha"));
test("sqlite tokenChecks", async t => tokenChecks(t, await local(t), "tokens"));
