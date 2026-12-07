import assert from "node:assert/strict";
import { test } from "node:test";
import { RAW_CORRECTION_VERSION_CASES } from "@cairn-ink/conformance/raw-correction-versions";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";

for (const { title, run } of RAW_CORRECTION_VERSION_CASES) {
  test(title, async () => {
    const { raw, rawCorrections: store, uow } = createMemoryAdapter({
      capabilities: { rawArchive: true, rawCorrections: true },
    });
    await run({
      store, uow,
      async seed(scope, { client, sessionId, messageId }, content) {
        const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
        await uow.run(scope.owner, {}, async (tx) => {
          assert.deepEqual(await raw.archive(tx, key, [{ id: messageId, role: "user", content, occurredAtMs: 1 }]),
            { archived: 1 });
        });
      },
    });
  });
}
