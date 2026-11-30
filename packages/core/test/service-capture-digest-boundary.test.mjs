import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { captureMethods } from "../src/service/capture.mjs";

const scope = { owner: "owner", namespace: null };
const address = { client: "client", sessionId: "session", eventId: "event" };
const selection = { scope, ...address };
const message = { id: "message", role: "user", content: "  Project A\n\nbeta  ", occurredAtMs: 1000 };
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const digest = ({ id, role, content, occurredAtMs }) =>
  sha256Hex(JSON.stringify(["cairn.capture.admission.v2", address.client, address.sessionId, address.eventId,
    [[id, role, content, occurredAtMs]]]));
const legacyDigest = sha256Hex(JSON.stringify([address.client, address.sessionId, address.eventId,
  [[message.id, message.role, message.content.replace(/\s+/gu, " ").trim(), message.occurredAtMs]]]));

function fixture({ storedDigest, load = true } = {}) {
  const calls = [];
  const tx = {};
  const storage = {
    capabilities: { rawArchive: true },
    uow: {
      async run(owner, options, operation) {
        calls.push(["run", owner, options]);
        return operation(tx);
      },
    },
    pause: { async get() { return { paused: false, generation: 0 }; } },
    suppressions: { async snapshot() { return { blockedSession: false, passages: [] }; } },
    capture: {
      ...(load && {
        async load(transaction, input) {
          calls.push(["load", transaction, input]);
          return storedDigest === undefined ? null :
            { key: { ...selection, payloadDigest: storedDigest }, messages: [message] };
        },
      }),
      async eligible(transaction, key) {
        calls.push(["eligible", transaction, key]);
        return [0];
      },
      async admit(transaction, key, messages) {
        calls.push(["admit", transaction, key, messages]);
        return { status: storedDigest === undefined ? "admitted" : "duplicate" };
      },
    },
    raw: {
      async recordLineage(transaction, key, messages) {
        calls.push(["recordLineage", transaction, key, messages]);
      },
    },
  };
  const { enqueueCapture } = captureMethods({ storage, clock: { sha256Hex }, model: {}, embedder: {}, config: {} });
  return {
    enqueue: (input = message) => enqueueCapture(scope, { ...address, messages: [input] }),
    calls, tx,
  };
}

for (const { name, storedDigest, load, expectedDigest } of [
  { name: "missing stored row uses the new digest", load: true, expectedDigest: digest(message) },
  { name: "stored legacy digest is reused on a duplicate", load: true, storedDigest: legacyDigest, expectedDigest: legacyDigest },
  { name: "stored new digest is reused on a duplicate", load: true, storedDigest: digest(message), expectedDigest: digest(message) },
  { name: "missing load uses the new digest", load: false, expectedDigest: digest(message) },
]) {
  test(name, async () => {
    const { enqueue, calls, tx } = fixture({ storedDigest, load });
    const key = { ...selection, payloadDigest: expectedDigest };
    const fresh = storedDigest === undefined;
    assert.deepEqual(await enqueue({ ...message, content: "  Project Ａ\n\nbeta  " }),
      { status: fresh ? "accepted" : "duplicate" });
    assert.deepEqual(calls, [
      ["run", scope.owner, { pauseLock: true }],
      ...(load ? [["load", tx, selection]] : []),
      ["eligible", tx, key],
      ["admit", tx, key, [message]],
      ...(fresh ? [["recordLineage", tx, key, [message]]] : []),
    ]);
  });
}

test("moving the blank line produces different new digests", async () => {
  const digests = [];
  for (const content of ["Project plan alpha\n\nbeta", "Project plan\n\nalpha beta"]) {
    const input = { ...message, content };
    const { enqueue, calls } = fixture();
    assert.deepEqual(await enqueue(input), { status: "accepted" });
    const payloadDigest = calls.find(([method]) => method === "admit")[2].payloadDigest;
    assert.equal(payloadDigest, digest(input));
    digests.push(payloadDigest);
  }
  assert.notEqual(...digests);
});
