import assert from "node:assert/strict";
import { test } from "node:test";
import { captureReceiptRoleFixture } from "../../conformance/src/receipt-role-cases.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const transition = {
  replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0], statementKind: "lasting_single_value",
  changeStated: "stated", predecessorRemainder: "none", relation: "supersedes", valueChange: "changed", adoption: "explicit",
};

for (const phase of ["before judging", "during the model callback"]) {
  test(`forgetting the derived excerpt ${phase} cannot retire the predecessor`, async t => {
    const file = scratch();
    let adapter;
    t.after(async () => {
      try { await adapter?.close(); } finally { file.remove(); }
    });
    adapter = await openSqliteAdapter(file.path, {
      capabilities: { rawArchive: true, contextRead: true, semanticRetrieval: true, supersession: true, conflictEdges: true },
    });
    const before = phase === "before judging";
    let requestRole;
    const f = await captureReceiptRoleFixture(adapter, scope, 2, async (_stage, { input }) => {
      requestRole = input.messages[0].role;
      if (!before) await forgetAndCheckRead();
      return { transitions: [transition] };
    });

    async function forgetAndCheckRead() {
      await f.forgetPrefix();
      const { assembly } = await f.service.readContext(
        { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] },
        { query: "compass", types: ["memory"], intent: "current", raw: false, semantic: false },
      );
      const evidence = assembly.items.find(item => item.body === f.inferred);
      assert.ok(evidence && evidence.sources.length === 0, "Context Read must withhold the source");
    }

    if (before) {
      await forgetAndCheckRead();
      await assert.rejects(f.service.judgeRelations(scope, f.evidence), { code: "invalid_model_output" });
      assert.equal(requestRole, "assistant");
    } else {
      const result = await f.service.judgeRelations(scope, f.evidence);
      assert.equal(requestRole, "user", "Control: the role was visible before the model callback forgot the save");
      assert.ok(result.status === "judged" && result.superseded.length === 0, "Expected no supersessions");
      assert.equal(result.skipped, 1);
    }

    const { uow, memories, supersession } = adapter;
    await uow.run(scope.owner, { readOnly: true }, async tx => {
      const previous = await memories.get(tx, scope, f.previous.id);
      assert.equal(previous?.historical, false);
      assert.equal(await supersession.incomingCount(tx, scope, f.evidence.id), 0, "Expected no supersession edge");
    });
  });
}
