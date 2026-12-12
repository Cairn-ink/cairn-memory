import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMarkerEnrichmentCache } from "../../conformance/test/mask-marker-cache-case.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("marker enrichment invalidates masked verdicts and both inspect epochs", async () => {
  const adapter = createMemoryAdapter({ capabilities: { rawArchive: true, inspect: true } });
  const scope = { owner: "owner", namespace: null };
  await adapter.uow.run(scope.owner, {}, tx => adapter.raw.recordLineage(tx, {
    scope, client: "client", sessionId: "conversation", eventId: "event", payloadDigest: "a".repeat(64),
  }, [{ id: "message", role: "user", content: "Kiln maintenance notes.", occurredAtMs: 1 }]));
  const { before, after } = await checkMarkerEnrichmentCache(adapter, scope, async tx => {
    const epoch = async namespace => (await adapter.inspect.list(tx, { ...scope, namespace }, {
      limit: 1, states: ["active"],
    })).epoch;
    return { local: await epoch(scope.namespace), other: await epoch("other") };
  });
  // The other namespace sees the owner-wide Raw epoch alone.
  assert.equal(after.other, before.other + 1);
  assert.equal(after.local, before.local + 2);
});
