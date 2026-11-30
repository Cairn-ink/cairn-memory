import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CoreError } from "../src/errors.mjs";
import { captureMethods } from "../src/service/capture.mjs";

const scope = { owner: "owner", namespace: null };
const address = { client: "client", sessionId: "session", eventId: "event" };
const message = { id: "message", role: "user", content: "Project plan alpha\n\nbeta", occurredAtMs: 1000 };
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const v2Input = ({ id, role, content, occurredAtMs }) =>
  JSON.stringify(["cairn.capture.admission.v2", address.client, address.sessionId, address.eventId,
    [[id, role, content, occurredAtMs]]]);
const legacyInput = ({ id, role, content, occurredAtMs }) =>
  JSON.stringify([address.client, address.sessionId, address.eventId,
    [[id, role, content.replace(/\s+/gu, " ").trim(), occurredAtMs]]]);
const v2Digest = sha256Hex(v2Input(message));
const legacyDigest = sha256Hex(legacyInput(message));

function fixture({ storedDigest, replay = "duplicate", load = true, hash = sha256Hex,
  betweenRuns, retryGate, failure } = {}) {
  const hashInputs = [];
  const attempts = [];
  const lineage = [];
  const transactions = [];
  let row = storedDigest;
  let active;
  const storage = {
    capabilities: { rawArchive: true },
    uow: {
      async run(owner, options, operation) {
        assert.equal(owner, scope.owner);
        assert.deepEqual(options, { pauseLock: true });
        assert.equal(active, undefined);
        const tx = { outcome: "pending", staged: row };
        transactions.push(tx);
        active = tx;
        try {
          const result = await operation(tx);
          row = tx.staged;
          tx.outcome = "committed";
          return result;
        } catch (error) {
          tx.outcome = "rolled back";
          if (transactions.length === 1 && betweenRuns) row = betweenRuns();
          throw error;
        } finally {
          active = undefined;
        }
      },
    },
    pause: {
      async get() { return { paused: transactions.length === 2 && retryGate === "paused", generation: 0 }; },
    },
    suppressions: {
      async snapshot() {
        return { blockedSession: transactions.length === 2 && retryGate === "blocked", passages: [] };
      },
    },
    capture: {
      ...(load && { load: assert.fail }),
      async eligible(tx, key) {
        assert.equal(tx, active);
        tx.eligible = key;
        return [0];
      },
      async admit(tx, key, messages) {
        assert.equal(tx, active);
        assert.equal(key, tx.eligible);
        attempts.push({ tx, key, messages });
        if (failure) throw failure;
        if (tx.staged !== undefined) {
          if (key.payloadDigest !== tx.staged) throw new CoreError("event_payload_conflict");
          return { status: replay };
        }
        tx.staged = key.payloadDigest;
        return { status: "admitted" };
      },
    },
    raw: {
      async recordLineage(tx, key, messages) {
        assert.equal(tx, active);
        lineage.push({ tx, key, messages });
      },
    },
  };
  const clock = { sha256Hex(input) { hashInputs.push(input); return hash(input); } };
  const { enqueueCapture } = captureMethods({ storage, clock, model: {}, embedder: {}, config: {} });
  return {
    enqueue: (input = message) => enqueueCapture(scope, { ...address, messages: [input] }),
    row: () => row,
    hashInputs, attempts, lineage, transactions,
  };
}

test("a fresh admission hashes only the exact prepared v2 preimage", async () => {
  const { enqueue, hashInputs, attempts, lineage, transactions, row } = fixture();
  assert.deepEqual(await enqueue({ ...message, content: "Project plan ａｌｐｈａ\n\nbeta" }), { status: "accepted" });
  assert.deepEqual(hashInputs, [v2Input(message)]);
  assert.deepEqual(attempts, [{ tx: transactions[0], key: { scope, ...address, payloadDigest: v2Digest }, messages: [message] }]);
  assert.deepEqual(lineage, attempts);
  assert.equal(row(), v2Digest);
});

test("a v2 duplicate uses one transaction and one hash", async () => {
  const { enqueue, hashInputs, attempts, lineage, transactions } = fixture({ storedDigest: v2Digest });
  assert.deepEqual(await enqueue(), { status: "duplicate" });
  assert.deepEqual(hashInputs, [v2Input(message)]);
  assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [v2Digest]);
  assert.equal(transactions.length, 1);
  assert.deepEqual(lineage, []);
});

for (const replay of ["duplicate", "processing", "rawReplay"]) {
  test(`a legacy ${replay} replays in a fresh transaction without load`, async () => {
    const { enqueue, hashInputs, attempts, lineage, transactions, row } =
      fixture({ storedDigest: legacyDigest, replay, load: false });
    assert.deepEqual(await enqueue(), { status: "duplicate" });
    assert.deepEqual(hashInputs, [v2Input(message), legacyInput(message)]);
    assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [v2Digest, legacyDigest]);
    assert.notEqual(attempts[0].tx, attempts[1].tx);
    assert.deepEqual(transactions.map(({ outcome }) => outcome), ["rolled back", "committed"]);
    assert.deepEqual(lineage, []);
    assert.equal(row(), legacyDigest);
  });
}

test("a different prepared split conflicts on both attempts", async () => {
  const input = { ...message, content: "Project plan\n\nalpha beta" };
  const { enqueue, hashInputs, attempts, lineage, transactions, row } = fixture({ storedDigest: v2Digest });
  await assert.rejects(enqueue(input), { code: "event_payload_conflict" });
  assert.deepEqual(hashInputs, [v2Input(input), legacyInput(message)]);
  assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [sha256Hex(v2Input(input)), legacyDigest]);
  assert.deepEqual(transactions.map(({ outcome }) => outcome), ["rolled back", "rolled back"]);
  assert.deepEqual(lineage, []);
  assert.equal(row(), v2Digest);
});

test("equal digest outputs skip the retry", async () => {
  const input = { ...message, content: "Project plan alpha beta" };
  // The preimages have different framing even for single spaces. Inject equal hash outputs.
  const { enqueue, hashInputs, attempts, transactions } =
    fixture({ storedDigest: v2Digest, hash: () => legacyDigest });
  await assert.rejects(enqueue(input), { code: "event_payload_conflict" });
  assert.deepEqual(hashInputs, [v2Input(input), legacyInput(input)]);
  assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [legacyDigest]);
  assert.deepEqual(transactions.map(({ outcome }) => outcome), ["rolled back"]);
});

test("a vanished row rolls back the legacy admission before lineage", async () => {
  const { enqueue, hashInputs, attempts, lineage, transactions, row } =
    fixture({ storedDigest: legacyDigest, betweenRuns: () => undefined, load: false });
  await assert.rejects(enqueue(), { code: "event_payload_conflict" });
  assert.deepEqual(hashInputs, [v2Input(message), legacyInput(message)]);
  assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [v2Digest, legacyDigest]);
  assert.deepEqual(transactions.map(({ outcome }) => outcome), ["rolled back", "rolled back"]);
  assert.deepEqual(lineage, []);
  assert.equal(row(), undefined);
});

for (const retryGate of ["paused", "blocked"]) {
  test(`the legacy retry rechecks whether capture is ${retryGate}`, async () => {
    const { enqueue, attempts, transactions } = fixture({ storedDigest: legacyDigest, retryGate, load: false });
    assert.deepEqual(await enqueue(), { status: retryGate });
    assert.deepEqual(attempts.map(({ key }) => key.payloadDigest), [v2Digest]);
    assert.deepEqual(transactions.map(({ outcome }) => outcome), ["rolled back", "committed"]);
  });
}

for (const [name, failure, code] of [
  ["another CoreError code", new CoreError("storage_busy"), "storage_busy"],
  ["an error with the conflict message", new Error("event_payload_conflict"), "internal_error"],
  ["a non-CoreError with a conflict code", { code: "event_payload_conflict" }, "internal_error"],
]) {
  test(`${name} does not trigger a legacy retry`, async () => {
    const { enqueue, hashInputs, transactions } = fixture({ failure, load: false });
    await assert.rejects(enqueue(), { code });
    assert.deepEqual(hashInputs, [v2Input(message)]);
    assert.equal(transactions.length, 1);
  });
}
