import test from "node:test";
import { quoteCases, quoteChecks, blankedOutputs, budgetChecks, dispatchChecks, tokenChecks, sentenceChecks, deniedCatalog, cardChecks, refreshChecks, limits, cases, checkCase, now } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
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
    assert.deepEqual(await write(tx => storage.capture.deniedModelPositions(tx, key, [message], token)),
      change === "forget" || change === "copy" ? [0] : []);
    if (change !== "copy") assert.equal(classified(), change !== "none");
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

for (const [lang, forgotten, content] of quoteCases) {
  test("sqlite quote-led exact " + lang, async t => {
    const { userFingerprintKey, coreFingerprintLabels } = await import("../../core/src/index.mjs");
    const owner = "quote-" + lang;
    const signer = await userFingerprintKey("synthetic", owner, coreFingerprintLabels);
    await quoteChecks(await local(t), owner, signer, forgotten, content);
  });
}

for (const check of [blankedOutputs, budgetChecks, dispatchChecks]) {
  test("sqlite " + check.name, async t => {
    const { userFingerprintKey, coreFingerprintLabels } = await import("../../core/src/index.mjs");
    const signer = await userFingerprintKey("synthetic", check.name, coreFingerprintLabels);
    await check(await local(t), check.name, signer);
  });
}

test("sqlite hook computes sentence evidence outside the writer and checks live facts", async t => {
  const { default: assert } = await import("node:assert/strict");
  const { createMemoryService } = await import("../../core/src/service/index.mjs");
  const { coreDigest, factIncarnationBody } = await import("../../core/src/index.mjs");
  const { sha256 } = await import("./storage-fixtures.mjs");
  const storage = await local(t);
  const scope = { owner: "hook", namespace: null };
  const event = { client: "capture", sessionId: "hook", eventId: "first" };
  const sentence = "The orchard has green fruit on tree seven.";
  const content = Array.from({ length: 120 }, (_, i) => i ? "A tree grows in row " + i + "." : sentence).join(" ");
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "hook",
    text: { digests: [await coreDigest("Greenhouse seedlings.")] } };
  await storage.uow.run(scope.owner, { pauseLock: true },
    tx => storage.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact))));
  let writer = false;
  const observed = [];
  const { subtle } = globalThis.crypto;
  const digest = subtle.digest.bind(subtle);
  t.mock.method(subtle, "digest", (alg, input) => {
    if (new TextDecoder().decode(input) === sentence.toLowerCase()) observed.push(writer);
    return digest(alg, input);
  });
  const uow = { ...storage.uow, run: (owner, options, fn) => storage.uow.run(owner, options, async tx => {
    writer = !options.readOnly;
    try { return await fn(tx); } finally { writer = false; }
  }) };
  const service = createMemoryService({
    storage: { ...storage, uow }, clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha256, hmacHex() { throw new Error("keyless"); } },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, model: null, embedder: null,
    config: { rawCapture: { enabled: true }, documentCards: { enabled: true, amendments: false } },
    documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey(scope, client, sessionId),
  });
  const messages = [{ id: "one", role: "user", occurredAtMs: now, content }];
  assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.ok(observed.length > 0);
  assert.ok(observed.every(locked => !locked));
});
