import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CoreError, hostedV1Digest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

function setup(retryError, denialError, {
  content = "Before．Keep the door shut! After.", preparedContent = "Before.Keep the door shut! After.",
  passages, forgotten = [],
} = {}) {
  const { deps } = serviceFake({ capture: true, rawArchive: true, writes: true, forgetting: {} });
  const { storage } = deps;
  const session = { client: "archive", sessionId: randomUUID() };
  const messages = [{ id: randomUUID(), role: "user", content, occurredAtMs: 10 }];
  const candidatesSeen = [];
  const denialCalls = [];
  const service = createMemoryService({
    ...deps,
    storage: {
      ...storage,
      suppressions: {
        ...storage.suppressions,
        async snapshot(_tx, _scope, candidates) {
          candidatesSeen.push(candidates);
          if (candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
          if (passages) return { passages };
          throw retryError;
        },
      },
      raw: {
        ...storage.raw,
        async importArchive() { assert.fail("Refused batch reached the archive"); },
        async recordForgottenImportSources(_tx, scope, session, messages, options) {
          denialCalls.push({ scope, session, messages, options });
          if (denialError) throw denialError;
          return { denied: 1 };
        },
      },
    },
  });
  return {
    async check(publicCode, recordsDenial) {
      await assert.rejects(service.importRawMessages(scope, [{ ...session, messages }]),
        { name: "CoreError", code: publicCode, message: publicCode });
      assert.deepEqual(candidatesSeen, [{ ...session, occurredAtMs: [10] }, {}]);
      const prepared = messages.map(message => ({ ...message, content: preparedContent }));
      assert.deepEqual(denialCalls, recordsDenial ? [{ scope, session, messages: prepared, options: { forgotten } }] : []);
      if (recordsDenial) {
        assert.deepEqual(Object.getOwnPropertyDescriptor(denialCalls[0].options, "originals"), {
          value: messages.map(({ content }) => content), enumerable: false, writable: false, configurable: false,
        });
      }
    },
  };
}

test("two ineligible Raw snapshots defer forgotten source matching to the adapter", async () => {
  await setup(new CoreError("ineligible")).check("ineligible", true);
});

test("a normalized capture-disabled text-only refusal preserves the original Raw refusal", async () => {
  await setup({ code: "capture_disabled" }).check("ineligible", true);
});

test("a deny-only revision conflict takes precedence after two Raw snapshot refusals", async () => {
  await setup(new CoreError("ineligible"), new CoreError("revision_conflict")).check("revision_conflict", true);
});

test("a non-recoverable text-only snapshot error keeps the original Raw refusal without a denial call", async () => {
  await setup(new CoreError("storage_error")).check("ineligible", false);
});

test("a successful text-only retry ignores an original-only Raw passage cap", async () => {
  const fact = { ...scope, kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("Keep the door shut!")] } };
  const preparedContent = "An ordinary turn.";
  await setup(undefined, undefined, {
    content: "\0".repeat(200_001) + preparedContent, preparedContent, passages: [{ fact }],
  }).check("ineligible", true);
});

test("a successful text-only retry forwards the position of a definite original Raw match", async () => {
  const fact = { ...scope, kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("Keep the door shut!")] } };
  await setup(undefined, undefined, { passages: [{ fact }], forgotten: [0] }).check("ineligible", true);
});

for (const matches of [true, false]) {
  test(`a text-only Raw retry with unavailable legacy digest evidence forwards a forgotten position ${matches ? "with" : "without"} a definite match`, async () => {
    const fact = { ...scope, kind: "text", origin: "forget", mode: "full", text: {
      keyId: "retired", shingles: ["1".repeat(64)], digests: [{
        alg: "hmac", keyId: "retired", label: "legacy", pipeline: "hosted-v1", redactionVersion: 1, value: "0".repeat(64),
      }],
    } };
    const passages = [{ fact }];
    if (matches) passages.push({ fact: { ...fact, text: { digests: [await hostedV1Digest("Keep the door shut!")] } } });
    await setup(undefined, undefined, { passages, forgotten: [0] }).check("ineligible", true);
  });
}

for (const available of [true, false]) {
  test(`a successful text-only Raw retry ${available ? "forwards a legacy Core exact HMAC" : "aborts on a key lookup failure"}`, async () => {
    const { coreFingerprintLabels, legacyExactMac, userFingerprintKey } = await import("@cairn-ink/core");
    const { importRawMethod } = await import("../src/service/import.mjs");
    const key = await userFingerprintKey(randomUUID(), scope.owner, coreFingerprintLabels);
    const content = "Keep the door shut!";
    const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", text: { digests: [{
      alg: "hmac", keyId: key.id, pipeline: "core", redactionVersion: 1,
      value: await legacyExactMac(content, key, coreFingerprintLabels),
    }] } };
    const forwarded = [];
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true, fingerprintKey: true },
      uow: { run: (owner, _options, action) => action({ owner }) },
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      keys: { async userKey() {
        if (available) return key;
        throw new CoreError("fingerprint_unavailable");
      } },
      suppressions: { async snapshot(_tx, _scope, candidates) {
        if (candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
        return { passages: [{ fact }] };
      } },
      raw: {
        importArchive() { assert.fail("Refused batch reached the archive"); },
        recordForgottenImportSources(_tx, _scope, _session, _messages, { forgotten }) {
          forwarded.push(forgotten);
          return { denied: forgotten.length };
        },
      },
    } });
    await assert.rejects(importRaw(scope, [{ client: "archive", sessionId: "fixture", messages: [
      { id: "target", role: "user", content, occurredAtMs: 10 },
    ] }]), { code: "ineligible", message: "ineligible" });
    assert.deepEqual(forwarded, available ? [[0]] : []);
  });
}

test("a text-only Raw retry forwards the prepared sentence cap with fingerprint keys disabled", async () => {
  const content = "Go. ".repeat(2001).trimEnd();
  const fact = { ...scope, kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("An unrelated sentence.")] } };
  await setup(undefined, undefined, { content, preparedContent: content, passages: [{ fact }], forgotten: [0] })
    .check("ineligible", true);
});

for (const domain of ["Core HMAC", "hosted SHA"]) {
  test(`a text-only Raw retry forwards a deterministic ${domain} denial with a working key`, async () => {
    const { coreDigest, coreFingerprintLabels, userFingerprintKey } = await import("@cairn-ink/core");
    const { importRawMethod } = await import("../src/service/import.mjs");
    const key = await userFingerprintKey(randomUUID(), scope.owner, coreFingerprintLabels);
    const digest = await (domain === "Core HMAC" ? coreDigest("An unrelated turn.", key) : hostedV1Digest("An unrelated turn."));
    const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full", text: { digests: [digest] } };
    const forwarded = [];
    let ownerKeys = 0;
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true, fingerprintKey: true },
      uow: { run: (owner, _options, action) => action({ owner }) },
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      keys: { async userKeyForWrite() { ownerKeys++; return key; } },
      suppressions: { async snapshot(_tx, _scope, candidates) {
        if (candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
        return { passages: [{ fact }] };
      } },
      raw: {
        importArchive() { assert.fail("Refused batch reached the archive"); },
        recordForgottenImportSources(_tx, _scope, _session, _messages, { forgotten }) {
          forwarded.push(forgotten);
          return { denied: forgotten.length };
        },
      },
    } });
    await assert.rejects(importRaw(scope, [{ client: "archive", sessionId: "fixture", messages: [
      { id: "target", role: "user", content: "An ordinary turn.", occurredAtMs: 10 },
    ] }]), { code: "ineligible", message: "ineligible" });
    assert.equal(ownerKeys, 1);
    assert.deepEqual(forwarded, [[0]]);
  });
}
