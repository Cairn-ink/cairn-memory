import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { allDigests, coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { registerHooks } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";

const lane = new AsyncLocalStorage();
const probe = Symbol.for("cairn.test.unmarked.hydrate");
const work = { preparation: 0, reader: 0, signing: 0 };
globalThis[probe] = { lane, work };
let instrumented = false;
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== new URL("../src/masked-judgment.mjs", import.meta.url).href) return loaded;
    const code = Buffer.from(loaded.source).toString();
    const start = "async function prepareOwner(scope, facts, loadKeys, surface) {";
    const reader = "if (!markedTextFacts(facts).length) return;";
    assert.ok(code.includes(start) && code.includes(reader));
    instrumented = true;
    const access = 'globalThis[Symbol.for("cairn.test.unmarked.hydrate")]';
    const source = code.replace(reader, reader + " " + access + ".work.reader++;")
      .replace(start, `${start}
        const { lane, work } = ${access};
        work.preparation++;
        const check = await lane.run(true, () => prepare(scope, facts, loadKeys, surface));
        return texts => lane.run(true, () => check(texts));
      }
      async function prepare(scope, facts, loadKeys, surface) {`);
    return { ...loaded, source };
  },
});
const {
  createPostgresDocumentCardStore, createPostgresFingerprintKeyProvider, createPostgresMemoryCandidates,
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} = await import("../src/index.mjs").finally(() => hook.deregister());
assert.ok(instrumented);
const { migrationDatabase, migrationDbTest } = await import("./migration-database.mjs");

const scope = { owner: "hydrate-owner", namespace: null };
const origin = { kind: "mcp", client: null, sessionId: null };
const vector = Float32Array.of(1, ...Array(1535).fill(0));
const sha256Hex = text => createHash("sha256").update(text).digest("hex");

// Visibility predicates and snapshot versions also reference receipt rows.
const delivery = sql => /SELECT memory_id, client, session_id, message_id, role,|SELECT message_id FROM core_memory_receipts/i.test(sql);
const rawRead = sql => /\b(?:raw_messages|capture_raw_lineage|capture_events)\b/i.test(sql);
export function exerciseHydration(ringOnly = false) {
for (const shape of ringOnly ? ["ring", "outage"] : ["empty", "unmarked"]) test("Postgres hydrate without a mask marker " + shape, migrationDbTest, async t => {
  let providers = 0, measuring = false;
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const signing = t.mock.method(crypto.subtle, "sign", (...args) => {
    if (lane.getStore()) work.signing++;
    return sign(...args);
  }).mock;
  const { pool, source } = await migrationDatabase(t);
  const units = [];
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    const statements = [];
    units.push(statements);
    return { release: connection.release, query(sql, values) {
      statements.push(sql);
      return connection.query(sql, values);
    } };
  } });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  const secret = "hydrate-fixture";
  const keys = createPostgresFingerprintKeyProvider(secret, { uow });
  const key = await userFingerprintKey(secret, scope.owner, HOSTED_FINGERPRINT_LABELS);
  await keys.publish(scope.owner, key.id);
  const options = { lineageSecret: "hydrate-lineage", fingerprintKeys: () => { providers++; if (measuring && shape === "outage") throw new Error("unavailable"); return [key]; } };
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ pipeline: "core", key }] });
  const memories = createPostgresMemoryStore({ nearDuplicate: false });
  const suppressions = createPostgresSuppressionStore(options);
  const cards = createPostgresDocumentCardStore(options);
  const service = config => createMemoryService({
    storage: {
      name: "postgres", uow, keys, memories, raw, suppressions, pause: createPostgresPauseStore(),
      ...createPostgresMemoryReads(ringOnly ? { fingerprintKeys: options.fingerprintKeys } : options), ...createPostgresMemoryCandidates(options),
      capabilities: capabilities({ fingerprintKey: true, rawArchive: true, documentCards: true,
        nearDuplicate: false, embeddingRequiredOnInsert: true }),
      documentCards: cards,
    },
    config, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    clock: { nowMs: () => 50_000, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") },
    model: { model: "fixture", contextWindow: 32_768, countTokens: () => 1, async call() { return { items: [] }; } },
    embedder: { model: "fixture", dimensions: vector.length, async embed(texts) { return texts.map(() => vector); } },
  });

  const seed = [];
  for (const name of ["oak", "elm", "ash"]) {
    const session = { client: "fixture", sessionId: name };
    const turns = [1, 2].map(n => ({ id: name + n, role: "user", occurredAtMs: n, content: name + " note " + n }));
    await write(tx => raw.archive(tx, { ...session, scope, eventId: name, payloadDigest: sha256Hex(name) }, turns));
    const receipts = turns.map(({ id, role, occurredAtMs }) => ({ ...session, messageId: id, role, occurredAtMs }));
    const text = "Cabinet made of " + name;
    const digests = await allDigests(text, key);
    const { id } = await write(tx => memories.insert(tx, scope, {
      text, digests, textHash: "sha256:" + sha256Hex(text), kind: "fact", origin: "explicit", confidence: 1,
      source: origin, embedding: { model: "fixture", vector },
    }, receipts, 1000 * (seed.length + 1)));
    seed.push({ id, text, receipts });
  }
  if (shape !== "empty") {
    const fact = { ...scope, actionId: "miss", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest("Unrelated hardware.", ringOnly ? undefined : key)] } };
    await write(tx => suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact))));
  }

  function reset() {
    units.length = 0;
    measuring = true;
    providers = 0;
    signing.resetCalls();
    Object.assign(work, { preparation: 0, reader: 0, signing: 0 });
  }
  function report(step) {
    assert.deepEqual(work, { preparation: 0, reader: 0, signing: 0 });
    if (ringOnly) assert.equal(providers, 0);
    t.diagnostic("HYDRATE_PROFILE " + JSON.stringify({
      shape, step, statements: units.map(unit => unit.length), providers, signing: signing.callCount(), mask: work,
    }));
  }

  const normal = service({});
  const ref = { type: "memory", id: seed[0].id };
  await t.test("recall returns the seed in newest-first tie order without receipt delivery", async () => {
    reset();
    const { items } = await normal.recall(scope, "cabinet", { mode: "search" });
    const identity = ({ id, text }) => ({ id, text });
    assert.deepEqual(items.map(identity), seed.map(identity).reverse());
    assert.equal(units.flat().some(delivery), false);
    assert.equal(units.flat().some(rawRead), false);
    report("recall");
  });

  reset();
  const result = await normal.read(scope, ref);
  await t.test("default read delivers both receipts only in the second unit", () => {
    assert.equal(result.status, "found");
    assert.equal(result.item.text, seed[0].text);
    assert.deepEqual(result.receipts, seed[0].receipts);
    assert.deepEqual(result.sourceDates, { firstMs: 1, lastMs: 2 });
    assert.deepEqual(units.map(sql => sql.some(delivery)), [false, true]);
    assert.deepEqual(units.map(sql => sql.some(rawRead)), [false, true]);
    report("read");
  });

  await t.test("readReceipts false skips both units' receipt work", async () => {
    const omit = service({ readReceipts: false });
    reset();
    assert.deepEqual(await omit.read(scope, ref), { ...result, receipts: [], sourceDates: null });
    assert.equal(units.flat().some(delivery), false);
    assert.equal(units.flat().some(rawRead), false);
    report("omit");
  });
});
}
