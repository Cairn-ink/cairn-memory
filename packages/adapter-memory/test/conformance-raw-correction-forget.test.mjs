import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { RAW_CORRECTION_FORGET_CASES } from "@cairn-ink/conformance/raw-correction-forget";
import { createMemoryService } from "../../core/src/service/index.mjs";

const corrections = new URL("../src/raw-corrections.mjs", import.meta.url);
const hooks = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== corrections.href) return result;
    const source = result.source.toString().replace(/function deleteBatch\([^)]*\) \{/u,
      "$& cleanupBatches.push([...ids]);");
    return { ...result, source: source + "\nexport const cleanupBatches = [];" };
  },
});
const { cleanupBatches } = await import(corrections.href);
hooks.deregister();
const { createMemoryAdapter } = await import("../src/index.mjs");

for (const { title, adapter, run } of RAW_CORRECTION_FORGET_CASES) {
  if (adapter && adapter !== "memory") continue;
  test(title, async () => {
    const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");
    const storage = createMemoryAdapter({ hashSessionKey, capabilities: {
      rawArchive: true, rawCorrections: true, rawSpans: true, documentCards: true, documentCardSearch: true, contextRead: true, contextRawRead: true, inspect: true,
    } });
    const scope = { owner: "owner", namespace: null };
    const { readContext } = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    await run({ storage, scope, other: { owner: "other", namespace: null },
      sessionHash: at => hashSessionKey(at.client, at.sessionId),
      eraseSession: (tx, at) => storage.raw.eraseSessions(tx, scope, [at]),
      async observeCleanup(erase) {
        const start = cleanupBatches.length;
        await erase();
        return cleanupBatches.slice(start);
      },
      async context(query) {
        const { assembly } = await readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
          { query, types: ["memory"], intent: "current", semantic: false, representation: "representation-v2" });
        return assembly.items.filter(item => item.layer === "Raw").map(item => JSON.parse(item.ref.conversationId)[1]);
      },
      async checkPurgedCard(id) {
        const entry = (await storage.harness.dump()).find(row => row.owner === scope.owner);
        const card = new Map(entry.documentCards[0].cards).get(id);
        assert.equal(card.card, null);
        assert.equal(card.hiddenCard, undefined);
      },
    });
  });
}
