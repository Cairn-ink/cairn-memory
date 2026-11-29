import test from "node:test";
import { forgottenImportRefusalTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { createMemoryAdapter } from "../src/index.mjs";

forgottenImportRefusalTests(test, () => {
  const storage = createMemoryAdapter({
    capabilities: { rawArchive: true, contextRead: true, inspect: true, semanticRetrieval: true, placement: true },
  });
  return { storage, async state(scope) {
    const [{ rawRows, rawFences, rawAnchors, claims, abandonedTokens, indexRevision }] = await storage.harness.dump();
    const [{ memory: epoch }] = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.contextRead.snapshotState(tx, { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] }, ["memory"]));
    return { epoch, revision: indexRevision, archive: { rawRows, rawFences, rawAnchors, claims, abandonedTokens } };
  } };
}, { spanSnapshotRefuses: false });
