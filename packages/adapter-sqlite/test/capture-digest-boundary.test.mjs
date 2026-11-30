import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const address = { client: "client", sessionId: "session", eventId: "event" };
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const firstContent = "Project plan alpha\n\nbeta";

async function fixture(t) {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openSqliteAdapter(path, { capabilities: { documentCards: true } });
  const countTokens = () => 1;
  const service = createMemoryService({
    storage,
    config: { documentCards: { enabled: true } },
    documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey(scope, client, sessionId),
    clock: { nowMs: () => 1000, monotonicMs: () => performance.now(), sha256Hex, hmacHex: assert.fail },
    gate: { assertOpen: assert.fail },
    tokens: { countTokens },
    model: { model: "fixture", contextWindow: 32_768, countTokens, call: assert.fail },
    embedder: { model: "fixture", dimensions: 1, embed: assert.fail },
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

test("moving the title/body split conflicts and preserves the first admission", async t => {
  const { enqueue, load } = await fixture(t);
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan\n\nalpha beta"), { code: "event_payload_conflict" });
  assert.deepEqual((await load()).messages.map(({ content }) => content), [firstContent]);
});

test("redelivering the identical payload returns duplicate", async t => {
  const { enqueue } = await fixture(t);
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("redelivering the identical payload for a legacy admission returns duplicate", async t => {
  const { admitLegacy, enqueue } = await fixture(t);
  assert.deepEqual(await admitLegacy(), { status: "admitted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("changing only a trailing space is a payload conflict", async t => {
  const { enqueue } = await fixture(t);
  assert.deepEqual(await enqueue("Project plan"), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan "), { code: "event_payload_conflict" });
});

test("redelivering a legacy admission across namespaces returns duplicate", async t => {
  const { admitLegacy, enqueue } = await fixture(t);
  assert.deepEqual(await admitLegacy(), { status: "admitted" });
  assert.deepEqual(await enqueue(firstContent, "other"), { status: "duplicate" });
});

test("redelivering a standalone legacy claim returns duplicate", async t => {
  const { claimLegacy, enqueue, load } = await fixture(t);
  assert.equal((await claimLegacy()).status, "claimed");
  assert.equal(await load(), null);
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});
