import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMarkerEnrichmentCache } from "../../conformance/test/mask-marker-cache-case.mjs";
import { fixture } from "./storage-fixtures.mjs";

test("marker enrichment invalidates masked verdicts and the retrieval snapshot", async t => {
  const { adapter, close } = await fixture();
  t.after(close);
  const scope = { owner: "owner", namespace: null };
  const { before, after } = await checkMarkerEnrichmentCache(adapter, scope,
    tx => adapter.snapshot.stateToken(tx, { owner: scope.owner, namespaces: [scope.namespace] }));
  assert.notEqual(after, before);
});
