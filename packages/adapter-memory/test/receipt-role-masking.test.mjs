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
    test(`memory receipt roles withhold ${verdict} Raw evidence with Inspect ${inspect ? "on" : "off"}`, async () => {
      if (verdict === "unavailable") assert.equal(maskedComparisonTexts(content, undefined, KEYLESS_MASK_WORK_UNITS), null);
      const adapter = createMemoryAdapter({ capabilities: { rawArchive: true, inspect, contextRead: false, fingerprintKey: false } });
      const write = run => adapter.uow.run(scope.owner, { pauseLock: true }, run);
      const read = run => adapter.uow.run(scope.owner, { readOnly: true }, run);
      const key = { scope, client: "fixture", sessionId: "session", eventId: "capture", payloadDigest: "a".repeat(64) };
      const user = { client: key.client, sessionId: key.sessionId, messageId: "turn", role: "user", occurredAtMs: 1,
        excerpt: verdict === "masked" ? masked : "Kiln order update." };
      assert.deepEqual(await write(tx => adapter.raw.archive(tx, key,
        [{ id: user.messageId, role: user.role, content, occurredAtMs: user.occurredAtMs }])), { archived: 1 });
      const text = "Kiln maintenance takes place on Mondays.";
      const textHash = "sha256:" + await sha256Hex(text.toLowerCase());
      const { id } = await write(tx => adapter.memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "inferred",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: null },
        [user, { ...user, sessionId: "separate", role: "assistant", excerpt: "The kiln schedule is on the noticeboard." }], 2));
      const ref = { type: "memory", id, namespace: null };
      const roles = async () => (await read(tx => adapter.receiptRoles.roles(tx, selection, [ref]))).get(0)?.sort();
      assert.deepEqual(await roles(), ["assistant", "user"]);
      await adapter.harness.seedFact(scope.owner, { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
      if (inspect) {
        const result = await read(tx => adapter.inspect.item(tx, scope, id, { limit: 10 }));
        assert.equal(result.item, null);
        for (const marker of [id, text, user.excerpt, content]) assert.ok(!JSON.stringify(result).includes(marker));
      }
      assert.deepEqual(await roles(), ["assistant"], "A withheld memory receipt must not contribute its role");
    });
  }
}
