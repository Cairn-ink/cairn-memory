import assert from "node:assert/strict";
import test from "node:test";
import { CoreError } from "@cairn-ink/core";
import { forgottenImportRefusalTests, forgottenSourceFixture } from "@cairn-ink/conformance/forgotten-source-memories";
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

test("Memory Raw import uses the matched positions from its successful text-only retry", async t => {
  const storage = createMemoryAdapter({
    capabilities: { rawArchive: true, contextRead: true, semanticRetrieval: true, placement: true },
  });
  const attempts = [];
  const optionsSeen = [];
  let importing = false;
  const f = await forgottenSourceFixture(() => ({
    ...storage,
    suppressions: {
      ...storage.suppressions,
      async snapshot(tx, scope, candidates) {
        if (importing && candidates.occurredAtMs !== undefined) {
          attempts.push("refused");
          throw new CoreError("ineligible");
        }
        const snapshot = await storage.suppressions.snapshot(tx, scope, candidates);
        if (importing) attempts.push("text-only succeeded");
        return snapshot;
      },
    },
    raw: {
      ...storage.raw,
      recordForgottenImportSources(tx, scope, session, messages, options) {
        optionsSeen.push(options);
        return storage.raw.recordForgottenImportSources(tx, scope, session, messages, options);
      },
    },
  }), t, { omittedArchiveIds: ["target"] });
  const { receipts: [{ client, sessionId, messageId: id, role, occurredAtMs }] } =
    await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  const content = "The checklist is kept in the top drawer.";
  await f.recordText(content, "forget");

  importing = true;
  await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [{ id, role, content, occurredAtMs }] }]),
    { code: "ineligible" });
  importing = false;
  assert.deepEqual(attempts, ["refused", "text-only succeeded"]);
  assert.deepEqual(optionsSeen, [{ forgotten: [0] }]);
  await f.visibility(f.control);
});
