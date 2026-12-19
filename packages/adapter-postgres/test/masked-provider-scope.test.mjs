import assert from "node:assert/strict";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { absent, clock, openService } from "../../core/test/helpers/masked-dependents.mjs";
import { createPostgresMemoryReads } from "../src/index.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

test("personal signer outages affect only project citations with a matching personal root", migrationDbTest, async t => {
  const { storage, scope, options } = await fixture(t, "gardener");
  const { owner } = scope;
  const project = { owner, namespace: "garden" };
  const service = openService(storage);
  const client = "desk", sessionId = "greenhouse";
  const local = { id: "sprout", content: "The seedlings need shade.", role: "user", occurredAtMs: 1 };
  const linked = { ...local, id: "tools", content: "The rake is under the bench." };
  assert.equal((await service.enqueueCapture(scope, {
    client, sessionId: "personal", eventId: "root", messages: [linked],
  })).status, "accepted");
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const messages = [local, linked];
  const event = { scope: project, client, sessionId, eventId: "project",
    payloadDigest: clock.sha256Hex(JSON.stringify(messages)) };
  assert.equal((await write(tx => storage.capture.admit(tx, event, messages))).status, "admitted");
  const refs = [];
  for (const message of messages) {
    const text = "Garden notes for " + message.id;
    const { id } = await write(tx => storage.memories.insert(tx, project, {
      text, textHash: "sha256:" + clock.sha256Hex(text.toLowerCase()), kind: "fact", origin: "explicit",
      source: { kind: "mcp", client: null, sessionId: null }, confidence: 1,
      embedding: { model: "fixture", vector: Float32Array.of(1, ...Array(1535).fill(0)) },
    }, [{ client, sessionId, messageId: message.id, role: message.role, occurredAtMs: message.occurredAtMs }], 2));
    refs.push({ type: "memory", namespace: project.namespace, id });
  }

  const { lineageSecret, hashSessionKey, allowNonNullNamespace } = options;
  const bare = { lineageSecret, hashSessionKey, allowNonNullNamespace };
  const readers = [bare, { ...bare, fingerprintKeys() { throw new Error("offline"); } }].map(createPostgresMemoryReads);
  const hydrate = reader => storage.uow.run(owner, { readOnly: true }, tx =>
    reader.hydrate.hydrate(tx, { owner, namespaces: [project.namespace] }, refs, "read", { receipts: false }));
  for (const reader of readers) assert.deepEqual((await hydrate(reader)).map(row => row.memory.id), refs.map(ref => ref.id));

  const key = await userFingerprintKey("synthetic-absent", owner, coreFingerprintLabels);
  const text = "Terminal contact [REDACTED].";
  const fact = { ...scope, actionId: "personal", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest(text), await coreDigest(text, key)], maskedSpans: 1 } };
  await write(tx => storage.suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact))));
  for (const [i, reader] of readers.entries()) {
    await t.test(i ? "throwing provider" : "omitted provider", async () => {
      const result = await hydrate(reader);
      absent(result, [refs[1].id, linked.content, linked.id, "Garden notes for tools"], "project");
      assert.deepEqual(result.map(row => row.memory.id), [refs[0].id]);
    });
  }
});
