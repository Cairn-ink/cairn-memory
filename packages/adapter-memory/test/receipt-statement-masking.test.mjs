import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../../core/src/privacy/text.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const masked = "The kiln contact is fixture@example.net.";
const unavailable = "Kiln order update. " + Array.from({ length: 95 }, (_, i) => `Order ${4100 + i} is $24.50.`).join(" ");

for (const inspect of [true, false]) {
  for (const [verdict, content] of [["masked", masked], ["unavailable", unavailable]]) {
    test(`memory receipt statements withhold ${verdict} Raw evidence with Inspect ${inspect ? "on" : "off"}`, async t => {
      if (verdict === "unavailable") assert.equal(maskedComparisonTexts(content, undefined, KEYLESS_MASK_WORK_UNITS), null);
      const adapter = createMemoryAdapter({ capabilities: { rawArchive: true, inspect, contextRead: false, fingerprintKey: false } });
      const write = run => adapter.uow.run(scope.owner, { pauseLock: true }, run);
      const read = run => adapter.uow.run(scope.owner, { readOnly: true }, run);
      const key = { scope, client: "fixture", sessionId: "session", eventId: "capture", payloadDigest: "a".repeat(64) };
      const user = { client: key.client, sessionId: key.sessionId, messageId: "turn", role: "user", occurredAtMs: 30,
        excerpt: verdict === "masked" ? masked : "Kiln order update." };
      assert.deepEqual(await write(tx => adapter.raw.archive(tx, key,
        [{ id: user.messageId, role: user.role, content, occurredAtMs: user.occurredAtMs }])), { archived: 1 });
      const text = "Kiln maintenance takes place on Mondays.";
      const textHash = "sha256:" + await sha256Hex(text.toLowerCase());
      const assistant = { ...user, sessionId: "separate", role: "assistant", occurredAtMs: 10,
        excerpt: "The kiln schedule is on the noticeboard." };
      const { id } = await write(tx => adapter.memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "inferred",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: null }, [user, assistant], 2));
      const { receiptRoles } = adapter;
      const refs = [{ type: "memory", id, namespace: null }];
      const roles = async () => (await read(tx => receiptRoles.roles(tx, selection, refs))).get(0);
      const statement = async () => (await read(tx => receiptRoles.statements(tx, selection, refs))).get(0);
      async function check(expectedRoles, latestAtMs) {
        const visible = await roles();
        assert.deepEqual([...visible].sort(), expectedRoles);
        assert.deepEqual(await statement(), { roles: visible, latestAtMs });
      }
      await check(["assistant", "user"], 30);
      await adapter.harness.seedFact(scope.owner, { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
      await check(["assistant"], 10);

      // With both roles already visible, a later receipt still needs a mask verdict.
      const second = { ...assistant, sessionId: "second", role: "user", occurredAtMs: 15, excerpt: "The workshop opens early." };
      const last = { ...second, sessionId: "third", occurredAtMs: 40, excerpt: "The backup contact is office@example.org." };
      for (const extra of [second, last]) {
        await write(tx => adapter.memories.touchDuplicate(tx, scope, id, [extra], { confidence: 1 }, extra.occurredAtMs));
      }
      await check(["assistant", "user"], 40);
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      let failures = 0;
      t.mock.method(crypto.subtle, "digest", async (algorithm, bytes) => {
        if (new TextDecoder().decode(bytes).toLowerCase().includes("backup contact is [redacted]")) {
          failures++;
          throw new Error("Mask digest unavailable");
        }
        return digest(algorithm, bytes);
      });
      const projected = await statement();
      assert.ok(failures > 0);
      assert.equal(projected.latestAtMs, 15);
      failures = 0;
      assert.deepEqual(await roles(), projected.roles);
      assert.ok(failures > 0, "roles and statements must check the same receipts on digest failure");
    });
  }
}
