import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { RAW_CORRECTION_READ_CASES } from "@cairn-ink/conformance/raw-correction-read";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const { title, run } of RAW_CORRECTION_READ_CASES) {
  test(title, async () => {
    const hashSessionKey = (client, sessionId) => createHash("sha256").update(JSON.stringify([client, sessionId])).digest("hex");
    const spanSessionHash = ({ client, sessionId }) => hashSessionKey(client, sessionId);
    const storage = createMemoryAdapter({ hashSessionKey, capabilities: {
      rawArchive: true, rawCorrections: true, rawSpans: true, documentCards: true, contextRead: true, contextRawRead: true, inspect: true,
    } });
    const scope = { owner: "owner", namespace: null };
    const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
    const { readContext } = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    await run({ storage, scope, other: { owner: "other", namespace: null },
      cardSessionKey: spanSessionHash, spanSessionHash,
      async deny(source) {
        const { client, sessionId, messageId } = source;
        const write = body => storage.uow.run(scope.owner, { pauseLock: true }, body);
        const retained = client === "mcp" ? (await storage.uow.run(scope.owner, { readOnly: true }, tx =>
          storage.raw.listRaw(tx, readSet, { cursor: null, limit: 10 }))).items.find(row => row.messageId === messageId) : undefined;
        if (retained) await write(tx => storage.raw.eraseSessions(tx, scope, [{ client, sessionId }]));
        const message = { id: messageId, content: retained?.content ?? "Withdrawn import.", occurredAtMs: 1200, role: "user" };
        assert.deepEqual(await write(tx => storage.raw.recordForgottenImportSources(tx, scope, source, [message],
          { forgotten: [0] })), { denied: 1 });
        if (retained) {
          const outcome = await write(tx => storage.raw.archive(tx, { scope, client, sessionId, eventId: messageId,
            payloadDigest: "a".repeat(64) }, [message]));
          assert.equal(outcome.archived, 1);
        }
      },
      async context(query) {
        const { assembly } = await readContext(readSet, { query, types: ["memory"], intent: "current",
          semantic: false, representation: "representation-v2" });
        return assembly.items.filter(item => item.layer === "Raw").map(item => ({ messageId: item.ref.messageId, text: item.body }));
      },
    });
  });
}
