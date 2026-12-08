import assert from "node:assert/strict";
import { test } from "node:test";
import { RAW_CORRECTION_STORE_CASES } from "@cairn-ink/conformance/raw-correction-store";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";

for (const { id, title, needs, run } of RAW_CORRECTION_STORE_CASES) {
  test(`${id} ${title}`, async (t) => {
    const { raw, rawCorrections, uow, capabilities } = createMemoryAdapter({
      capabilities: { rawArchive: true, rawCorrections: true },
    });
    for (const flag of needs) assert.equal(capabilities[flag], true);
    await run({
      store: rawCorrections,
      uow,
      namespaceSupported: true,
      async seed(scope, { client, sessionId, messageId }, content, lineageContent = content) {
        const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
        const message = { id: messageId, role: "user", content, occurredAtMs: 1 };
        await uow.run(scope.owner, {}, async (tx) => {
          assert.deepEqual(await raw.archive(tx, key, [message]), { archived: 1 });
          await raw.recordLineage(tx, key, [{ ...message, content: lineageContent }]);
        });
      },
      async subcase(title, run, reason) {
        await t.test(title, { skip: run === null && reason }, run ?? (() => {}));
      },
    });
  });
}
