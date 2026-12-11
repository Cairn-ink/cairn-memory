import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { capabilities } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresCapturePorts, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const address = { client: "client", sessionId: "session", eventId: "event" };
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const firstContent = "Project plan alpha\n\nbeta";

async function fixture(t) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const lineageSecret = randomBytes(32).toString("hex");
  const storage = {
    name: "postgres",
    uow: createPostgresUnitOfWork(source),
    capture: createPostgresCapturePorts({ lineageSecret }),
    pause: createPostgresPauseStore(),
    suppressions: createPostgresSuppressionStore({ lineageSecret, allowNonNullNamespace: true }),
    memories: createPostgresMemoryStore(),
    ...createPostgresMemoryReads(),
    capabilities: capabilities({ embeddingRequiredOnInsert: true }),
  };
  const countTokens = () => 1;
  const service = createMemoryService({
    storage,
    config: {},
    clock: { nowMs: () => 1000, monotonicMs: () => performance.now(), sha256Hex, hmacHex: assert.fail },
    gate: { assertOpen: assert.fail },
    tokens: { countTokens },
    model: { model: "fixture", contextWindow: 32_768, countTokens, call: assert.fail },
    embedder: { model: "fixture", dimensions: 1536, embed: assert.fail },
  });
  const message = (content = firstContent) => ({ id: "message", role: "user", content, occurredAtMs: 1000 });
  const legacyKey = () => {
    const { client, sessionId, eventId } = address;
    const { id, role, content, occurredAtMs } = message();
    const payloadDigest = sha256Hex(JSON.stringify([client, sessionId, eventId,
      [[id, role, content.replace(/\s+/gu, " ").trim(), occurredAtMs]]]));
    return { scope, ...address, payloadDigest };
  };
  return {
    enqueue: (content, namespace = scope.namespace) =>
      service.enqueueCapture({ ...scope, namespace }, { ...address, messages: [message(content)] }),
    load: () => storage.uow.run(scope.owner, { readOnly: true },
      tx => storage.capture.load(tx, { scope, ...address })),
    admitLegacy: () => storage.uow.run(scope.owner, { pauseLock: true },
      tx => storage.capture.admit(tx, legacyKey(), [message()])),
    claimLegacy: () => storage.uow.run(scope.owner, { pauseLock: true },
      tx => storage.capture.claim(tx, legacyKey(), [message()], { leaseMs: 60_000 })),
  };
}

test("moving the title/body split conflicts and preserves the first admission", migrationDbTest, async t => {
  const { enqueue, load } = await fixture(t);
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan\n\nalpha beta"), { code: "event_payload_conflict" });
  assert.deepEqual((await load()).messages.map(({ content }) => content), [firstContent]);
});

test("redelivering the identical payload returns duplicate", migrationDbTest, async t => {
  const { enqueue } = await fixture(t);
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("redelivering the identical payload for a legacy admission returns duplicate", migrationDbTest, async t => {
  const { admitLegacy, enqueue } = await fixture(t);
  assert.deepEqual(await admitLegacy(), { status: "admitted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("changing only a trailing space is a payload conflict", migrationDbTest, async t => {
  const { enqueue } = await fixture(t);
  assert.deepEqual(await enqueue("Project plan"), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan "), { code: "event_payload_conflict" });
});

test("redelivering a legacy admission across namespaces returns duplicate", migrationDbTest, async t => {
  const { admitLegacy, enqueue } = await fixture(t);
  assert.deepEqual(await admitLegacy(), { status: "admitted" });
  assert.deepEqual(await enqueue(firstContent, "other"), { status: "duplicate" });
});

test("redelivering a standalone legacy claim returns duplicate", migrationDbTest, async t => {
  const { claimLegacy, enqueue, load } = await fixture(t);
  assert.equal((await claimLegacy()).status, "claimed");
  assert.equal(await load(), null);
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});
