import assert from "node:assert/strict";
import test from "node:test";
import { CoreError, coreFingerprintLabels, hostedV1Digest } from "@cairn-ink/core";
import { forgottenImportRefusalTests, forgottenSourceFixture } from "@cairn-ink/conformance/forgotten-source-memories";
import { CoreError as ServiceCoreError } from "../../core/src/errors.mjs";
import { importRawMethod } from "../../core/src/service/import.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
import { createRawPorts } from "../src/raw.mjs";
import { receiptAddressKey } from "../src/receipt-read-safety.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

forgottenImportRefusalTests(test, () => {
  const storage = createMemoryAdapter({
    capabilities: { rawArchive: true, contextRead: true, inspect: true, semanticRetrieval: true, placement: true },
  });
  return { storage, async state(scope) {
    const [{ rawRows, rawFences, rawAnchors, claims, abandonedTokens, indexRevision }] = await storage.harness.dump();
    const [{ memory: epoch }] = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.contextRead.snapshotState(tx, { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] }, ["memory"]));
    return { epoch, revision: indexRevision, archive: { rawRows, rawFences, rawAnchors, claims, abandonedTokens } };
  } };
}, { spanSnapshotRefuses: false });

test("Memory Raw import uses the matched positions from its successful text-only retry", async t => {
  const storage = createMemoryAdapter({
    capabilities: { rawArchive: true, contextRead: true, semanticRetrieval: true, placement: true },
  });
  const attempts = [];
  const optionsSeen = [];
  let importing = false;
  const f = await forgottenSourceFixture(() => ({
    ...storage,
    suppressions: {
      ...storage.suppressions,
      async snapshot(tx, scope, candidates) {
        if (importing && candidates.occurredAtMs !== undefined) {
          attempts.push("refused");
          throw new CoreError("ineligible");
        }
        const snapshot = await storage.suppressions.snapshot(tx, scope, candidates);
        if (importing) attempts.push("text-only succeeded");
        return snapshot;
      },
    },
    raw: {
      ...storage.raw,
      recordForgottenImportSources(tx, scope, session, messages, options) {
        optionsSeen.push(options);
        return storage.raw.recordForgottenImportSources(tx, scope, session, messages, options);
      },
    },
  }), t, { omittedArchiveIds: ["target"] });
  const { receipts: [{ client, sessionId, messageId: id, role, occurredAtMs }] } =
    await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  const content = "The checklist is kept in the top drawer.";
  await f.recordText(content, "forget");

  importing = true;
  await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [{ id, role, content, occurredAtMs }] }]),
    { code: "ineligible" });
  importing = false;
  assert.deepEqual(attempts, ["refused", "text-only succeeded"]);
  assert.deepEqual(optionsSeen, [{ forgotten: [0] }]);
  await f.visibility(f.control);
});

test("Memory refused Raw import matches the original fullwidth sentence boundary", async t => {
  const storage = createMemoryAdapter({
    capabilities: { rawArchive: true, semanticRetrieval: true, placement: true },
  });
  const sentence = "Keep the door shut!";
  const content = `Before．${sentence} After.`;
  const attempts = [];
  let importing = false;
  const f = await forgottenSourceFixture(() => ({
    ...storage,
    suppressions: {
      ...storage.suppressions,
      snapshot(tx, scope, candidates) {
        if (!importing) return storage.suppressions.snapshot(tx, scope, candidates);
        attempts.push(candidates);
        throw new CoreError("ineligible");
      },
    },
  }), t, { omittedArchiveIds: ["target"] });
  const { receipts: [{ client, sessionId, messageId: id, role, occurredAtMs }] } =
    await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  const fact = { kind: "text", origin: "forget", mode: "full", text: { digests: [await hostedV1Digest(sentence)] } };
  await f.record(fact);
  await f.visibility(f.ids);
  assert.deepEqual(await f.rawIds(), ["control"]);

  const logs = [];
  for (const method of ["log", "info", "debug", "warn", "error"]) t.mock.method(console, method, (...args) => logs.push(args));
  importing = true;
  await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [{ id, role, content, occurredAtMs }] }]),
    { code: "ineligible" });
  importing = false;
  assert.deepEqual(attempts, [{ client, sessionId, occurredAtMs: [occurredAtMs] }, {}]);
  await f.visibility(f.control);
  assert.deepEqual(await f.rawIds(), ["control"]);
  const [{ rawRows, claims }] = await storage.harness.dump();
  assert.deepEqual(rawRows.map(row => row.messageId), ["control"]);

  // The adapter harness omits denial addresses. Inspect a real Raw port's
  // committed state through the unit of work that owns it.
  const work = createUnitOfWork({});
  const { raw } = createRawPorts(work, { userKey: async () => null }, async () => [], coreFingerprintLabels);
  const session = { client, sessionId };
  await work.appendFact(f.scope.owner, { ...f.scope, ...fact, actionId: "fixture" });
  assert.deepEqual(await work.uow.run(f.scope.owner, { pauseLock: true }, tx =>
    raw.recordForgottenImportSources(tx, f.scope, session,
      [{ id, role, content: `Before.${sentence} After.`, occurredAtMs }], { forgotten: [], originals: [content] })),
  { denied: 1 });
  const denials = await work.uow.run(f.scope.owner, { readOnly: true }, tx =>
    work.port.read(tx, f.scope, getState => [...getState().forgottenSources]));
  assert.deepEqual(denials, [receiptAddressKey(f.scope.namespace, { ...session, messageId: id })]);
  assert.ok(!JSON.stringify([rawRows, claims, denials, logs]).includes(content));
});

test("Memory deny-only Raw import validates originals as positional data", async t => {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "session" };
  const messages = [{ id: "target", role: "user", content: "Prepared text.", occurredAtMs: 10 }];
  const deny = options => storage.uow.run(scope.owner, { pauseLock: true },
    tx => storage.raw.recordForgottenImportSources(tx, scope, session, messages, options));
  assert.deepEqual(await deny({ forgotten: [], originals: ["Original text."] }), { denied: 0 });
  for (const options of [
    { forgotten: [], originals: [] },
    { forgotten: [], originals: [10] },
    { forgotten: [], originals: ["Original text."], unknown: true },
    { forgotten: [], get originals() { assert.fail("Read an accessor"); } },
    Object.assign(Object.create({ originals: ["Original text."] }), { forgotten: [] }),
  ]) {
    await assert.rejects(deny(options), { code: "invalid_input" });
  }
});

test("Memory refused Raw import forwards a NUL-padded original without denying the address", async () => {
  const work = createUnitOfWork({});
  const { raw } = createRawPorts(work, { userKey: async () => null }, async () => [], coreFingerprintLabels);
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "session" };
  const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("Keep the door shut!")] } };
  await work.appendFact(scope.owner, fact);
  const prepared = "An ordinary turn.";
  const content = "\0".repeat(20_001) + prepared;
  const seen = [];
  const importRaw = importRawMethod({ storage: {
    capabilities: { rawArchive: true },
    uow: work.uow,
    pause: { get: async () => ({ paused: false, generation: 0 }) },
    suppressions: {
      async snapshot(_tx, _scope, candidates) {
        if (candidates.occurredAtMs !== undefined) throw new ServiceCoreError("ineligible");
        return { passages: [{ fact }] };
      },
    },
    raw: {
      ...raw,
      recordForgottenImportSources(tx, scope, source, messages, options) {
        seen.push({ originals: options.originals, content: messages[0].content });
        return raw.recordForgottenImportSources(tx, scope, source, messages, options);
      },
    },
  } });
  await assert.rejects(importRaw(scope, [{ ...session, messages: [{ id: "target", role: "user", content, occurredAtMs: 10 }] }]),
    { code: "ineligible" });
  assert.deepEqual(seen, [{ originals: [content], content: prepared }]);
  const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
    work.port.read(tx, scope, getState => [...getState().forgottenSources]));
  assert.deepEqual(denials, []);
});

test("Memory deny-only Raw import ignores unavailable digest evidence from the original", async () => {
  const work = createUnitOfWork({});
  const keyId = "fixture";
  const label = "fixture";
  const { raw } = createRawPorts(work, {
    userKey: async () => null,
    retainedDigesters: async () => [{
      alg: "hmac", keyId, label,
      async mac(text) {
        if (text.includes("synthetic-value")) throw new CoreError("fingerprint_unavailable");
        return "1".repeat(64);
      },
    }],
  }, async () => [], coreFingerprintLabels);
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "session" };
  await work.appendFact(scope.owner, { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [{ alg: "hmac", keyId, label, pipeline: "core", redactionVersion: 3, value: "0".repeat(64) }] } });
  const messages = [{ id: "target", role: "user", content: "password=[REDACTED]", occurredAtMs: 10 }];
  const deny = options => work.uow.run(scope.owner, { pauseLock: true }, tx =>
    raw.recordForgottenImportSources(tx, scope, session, messages, options));
  assert.deepEqual(await deny({ forgotten: [] }), { denied: 0 });
  assert.deepEqual(await deny({ forgotten: [], originals: ["password=synthetic-value"] }), { denied: 0 });
});

for (const matches of [true, false]) {
  test(`Memory refused import with a missing shingle key and ${matches ? "an original SHA match" : "no definite match"}`, async () => {
    const work = createUnitOfWork({});
    const { raw } = createRawPorts(work, { userKey: async () => null }, async () => [], coreFingerprintLabels);
    const scope = { owner: "fixture", namespace: null };
    const session = { client: "capture", sessionId: "session" };
    const sentence = "Keep the door shut!";
    const fact = { ...scope, kind: "text", origin: "forget", mode: "full" };
    await work.appendFact(scope.owner, { ...fact, actionId: "shingles",
      text: { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: "retired", shingles: ["0".repeat(64)] } });
    await work.appendFact(scope.owner, { ...fact, actionId: "digest", text: { digests: [await hostedV1Digest(sentence)] } });
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true }, uow: work.uow, raw,
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      suppressions: { async snapshot() { throw new ServiceCoreError("ineligible"); } },
    } });
    const content = matches ? `Before．${sentence} After.` : "An ordinary turn.";
    const messages = [{ id: "target", role: "user", content, occurredAtMs: 10 }];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
      work.port.read(tx, scope, getState => [...getState().forgottenSources]));
    assert.deepEqual(denials, [receiptAddressKey(scope.namespace, { ...session, messageId: "target" })]);
  });
}

for (const originalFails of [false, true]) {
  test(`Memory denies a prepared sentence cap ${originalFails ? "when only original signing fails" : "with a usable active key and a SHA-only fact"}`, async t => {
    const { userFingerprintKey } = await import("../../core/src/index.mjs");
    const work = createUnitOfWork({});
    const scope = { owner: "fixture", namespace: null };
    const session = { client: "capture", sessionId: "fixture" };
    const key = await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels);
    const { raw } = createRawPorts(work, { userKey: async () => key }, async () => [key], coreFingerprintLabels);
    const fact = { ...scope, kind: "text", origin: "forget", mode: "full", actionId: "forget",
      text: { digests: [await hostedV1Digest("An unrelated sentence.")],
        ...(originalFails && { keyId: key.id, shingles: [] }) } };
    await work.appendFact(scope.owner, fact);
    if (originalFails) {
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      t.mock.method(crypto.subtle, "sign", (algorithm, signingKey, bytes) => {
        if (new TextDecoder().decode(bytes).includes("synthetic-value")) {
          return Promise.reject(new CoreError("fingerprint_unavailable"));
        }
        return sign(algorithm, signingKey, bytes);
      });
    }
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true, fingerprintKey: originalFails }, uow: work.uow, raw, keys: { userKey: async () => key },
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      suppressions: { async snapshot(_tx, _scope, candidates) {
        if (!originalFails || candidates.occurredAtMs !== undefined) throw new ServiceCoreError("ineligible");
        return { passages: [{ fact }] };
      } },
    } });
    const content = (originalFails ? "password=synthetic-value\n" : "") + "Go. ".repeat(2001).trimEnd();
    const messages = [{ id: "target", role: "user", content, occurredAtMs: 10 }];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
      work.port.read(tx, scope, getState => [...getState().forgottenSources]));
    assert.deepEqual(denials, [receiptAddressKey(scope.namespace, { ...session, messageId: "target" })]);
  });
}

test("Memory keeps a legacy Core exact HMAC in a refused import", async () => {
  const { legacyExactMac, userFingerprintKey } = await import("../../core/src/index.mjs");
  const work = createUnitOfWork({});
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "fixture" };
  const content = "Keep the door shut!";
  const key = await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels);
  const { raw } = createRawPorts(work, { userKey: async () => key }, async () => [key], coreFingerprintLabels);
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "forget", text: { digests: [{
    alg: "hmac", pipeline: "core", redactionVersion: 1, keyId: key.id, value: await legacyExactMac(content, key, coreFingerprintLabels),
  }] } };
  await work.appendFact(scope.owner, fact);
  const importRaw = importRawMethod({ storage: {
    capabilities: { rawArchive: true, fingerprintKey: true }, uow: work.uow, raw, keys: { userKey: async () => key },
    pause: { get: async () => ({ paused: false, generation: 0 }) },
    suppressions: { async snapshot(_tx, _scope, candidates) {
      if (candidates.occurredAtMs !== undefined) throw new ServiceCoreError("ineligible");
      return { passages: [{ fact }] };
    } },
  } });
  await assert.rejects(importRaw(scope, [{ ...session, messages: [{ id: "target", role: "user", content, occurredAtMs: 10 }] }]),
    { code: "ineligible", message: "ineligible" });
  const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
    work.port.read(tx, scope, getState => [...getState().forgottenSources]));
  assert.deepEqual(denials, [receiptAddressKey(scope.namespace, { ...session, messageId: "target" })]);
});

for (const batch of [false, true]) {
  test(`Memory commits denials with a missing shingle key ${batch ? "for a mixed batch" : "for an unrelated turn"}`, async () => {
    const work = createUnitOfWork({});
    const scope = { owner: "fixture", namespace: null };
    const session = { client: "capture", sessionId: "fixture" };
    const outcomes = [];
    let adapterKeys = 0;
    let ownerKeys = 0;
    const keys = { async userKey() { adapterKeys++; return null; } };
    const { raw } = createRawPorts(work, keys, async () => [], coreFingerprintLabels);
    const fact = { ...scope, kind: "text", origin: "forget", mode: "full" };
    await work.appendFact(scope.owner, { ...fact, actionId: "shingles",
      text: { digests: [await hostedV1Digest("An unrelated turn.")], keyId: "retired", shingles: ["0".repeat(64)] } });
    const sentence = "Keep the door shut!";
    if (batch) await work.appendFact(scope.owner, { ...fact, actionId: "digest",
      text: { digests: [await hostedV1Digest(sentence)] } });
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true, fingerprintKey: true }, raw,
      keys: { async userKey() { ownerKeys++; return null; } },
      uow: { async run(...args) {
        try {
          const result = await work.uow.run(...args);
          outcomes.push("COMMIT");
          return result;
        } catch (error) {
          outcomes.push("ROLLBACK");
          throw error;
        }
      } },
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      suppressions: { async snapshot() { throw new ServiceCoreError("ineligible"); } },
    } });
    const messages = [{ id: "unrelated", role: "user", content: "An ordinary turn.", occurredAtMs: 10 }];
    if (batch) messages.push({ ...messages[0], id: "definite", content: sentence });
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
    const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
      work.port.read(tx, scope, getState => [...getState().forgottenSources]));
    assert.equal(adapterKeys, 1);
    assert.equal(ownerKeys, 0);
    assert.deepEqual(outcomes, ["COMMIT"]);
    assert.deepEqual(denials, messages.map(({ id }) => receiptAddressKey(scope.namespace, { ...session, messageId: id })));
  });
}

for (const failure of ["lookup", "signing"]) {
  test(`Memory commits a refused-import denial after a key ${failure} failure`, async t => {
    const { coreDigest, userFingerprintKey } = await import("../../core/src/index.mjs");
    const work = createUnitOfWork({});
    const scope = { owner: "fixture", namespace: null };
    const session = { client: "capture", sessionId: "fixture" };
    const key = await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels);
    await work.appendFact(scope.owner, { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "forget",
      text: { digests: [await coreDigest("An unrelated turn.", key)] } });
    let adapterKeys = 0;
    const { raw } = createRawPorts(work, { async userKey() {
      adapterKeys++;
      if (failure === "lookup") throw new CoreError("fingerprint_unavailable");
      return key;
    } }, async () => [], coreFingerprintLabels);
    if (failure === "signing") {
      t.mock.method(crypto.subtle, "sign", async () => { throw new CoreError("fingerprint_unavailable"); });
    }
    const messages = [{ id: "target", role: "user", content: "An ordinary turn.", occurredAtMs: 10 }];
    const result = await work.uow.run(scope.owner, { pauseLock: true },
      tx => raw.recordForgottenImportSources(tx, scope, session, messages, { forgotten: [] }));
    assert.equal(adapterKeys, 1);
    assert.deepEqual(result, { denied: 1 });
    const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
      work.port.read(tx, scope, getState => [...getState().forgottenSources]));
    assert.deepEqual(denials, [receiptAddressKey(scope.namespace, { ...session, messageId: messages[0].id })]);
  });
}

test("a core-forwarded position records a Memory denial without an adapter key read", async () => {
  const { coreDigest, userFingerprintKey } = await import("../../core/src/index.mjs");
  const work = createUnitOfWork({});
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "fixture" };
  const retired = await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels);
  const key = await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels);
  const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: "forget",
    text: { digests: [await coreDigest("An unrelated turn.", retired)] } };
  await work.appendFact(scope.owner, fact);
  let adapterKeys = 0;
  let ownerKeys = 0;
  const { raw } = createRawPorts(work, { async userKey() { adapterKeys++; return key; } }, async () => [], coreFingerprintLabels);
  const importRaw = importRawMethod({ storage: {
    capabilities: { rawArchive: true, fingerprintKey: true }, raw, uow: work.uow,
    keys: { async userKey() { ownerKeys++; return key; } },
    pause: { get: async () => ({ paused: false, generation: 0 }) },
    suppressions: { async snapshot(_tx, _scope, candidates) {
      if (candidates.occurredAtMs !== undefined) throw new ServiceCoreError("ineligible");
      return { passages: [{ fact }] };
    } },
  } });
  const messages = [{ id: "target", role: "user", content: "An ordinary turn.", occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.equal(ownerKeys, 1);
  assert.equal(adapterKeys, 0);
  const denials = await work.uow.run(scope.owner, { readOnly: true }, tx =>
    work.port.read(tx, scope, getState => [...getState().forgottenSources]));
  assert.deepEqual(denials, [receiptAddressKey(scope.namespace, { ...session, messageId: messages[0].id })]);
});
