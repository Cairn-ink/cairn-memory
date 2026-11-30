import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const address = { client: "client", sessionId: "session", eventId: "event" };
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const firstContent = "Project plan alpha\n\nbeta";

function fixture() {
  const storage = createMemoryAdapter();
  const countTokens = () => 1;
  const service = createMemoryService({
    storage,
    config: {},
    clock: { nowMs: () => 1000, monotonicMs: () => performance.now(), sha256Hex, hmacHex: assert.fail },
    gate: { assertOpen: assert.fail },
    tokens: { countTokens },
    model: { model: "fixture", contextWindow: 32_768, countTokens, call: assert.fail },
    embedder: { model: "fixture", dimensions: 1, embed: assert.fail },
  });
  const message = (content = firstContent) => ({ id: "message", role: "user", content, occurredAtMs: 1000 });
  return {
    enqueue: content => service.enqueueCapture(scope, { ...address, messages: [message(content)] }),
    load: () => storage.uow.run(scope.owner, { readOnly: true },
      tx => storage.capture.load(tx, { scope, ...address })),
    admitLegacy: () => {
      const { client, sessionId, eventId } = address;
      const messages = [message()];
      const payloadDigest = sha256Hex(JSON.stringify([client, sessionId, eventId,
        messages.map(({ id, role, content, occurredAtMs }) => [id, role, content.replace(/\s+/gu, " ").trim(), occurredAtMs])]));
      return storage.uow.run(scope.owner, { pauseLock: true },
        tx => storage.capture.admit(tx, { scope, ...address, payloadDigest }, messages));
    },
  };
}

test("moving the title/body split conflicts and preserves the first admission", async () => {
  const { enqueue, load } = fixture();
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan\n\nalpha beta"), { code: "event_payload_conflict" });
  assert.deepEqual((await load()).messages.map(({ content }) => content), [firstContent]);
});

test("redelivering the identical payload returns duplicate", async () => {
  const { enqueue } = fixture();
  assert.deepEqual(await enqueue(firstContent), { status: "accepted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("redelivering the identical payload for a legacy admission returns duplicate", async () => {
  const { admitLegacy, enqueue } = fixture();
  assert.deepEqual(await admitLegacy(), { status: "admitted" });
  assert.deepEqual(await enqueue(firstContent), { status: "duplicate" });
});

test("changing only a trailing space is a payload conflict", async () => {
  const { enqueue } = fixture();
  assert.deepEqual(await enqueue("Project plan"), { status: "accepted" });
  await assert.rejects(() => enqueue("Project plan "), { code: "event_payload_conflict" });
});
