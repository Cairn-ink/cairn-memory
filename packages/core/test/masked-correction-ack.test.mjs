import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";

for (const action of ["forget", "commitForget", "keep"]) {
  test("post-commit correction acknowledgement with " + action, async () => {
    const original = memory("marker-tern-204", { text: "The tern nested on the pier." });
    const replacement = "The tern nested on the breakwater.";
    const fake = serviceFake({ rows: [original], writes: true, capture: true, hasKey: false });
    fake.storage.capabilities.fingerprintKey = false;
    fake.hooks.beforeRun = (_, options) => {
      if (options.readOnly && fake.mutations.some(m => m.method === "memories.replaceContent") && action !== "keep") {
        fake[action](original);
      }
    };
    const result = await createMemoryService(fake.deps).correct(scope, original.id, original.revision,
      replacement, { kind: "web", client: "editor", sessionId: "correction" });
    const retained = fake.committed(scope.owner).rows.find(row => row.id === original.id);
    if (action === "commitForget") assert.equal(retained, undefined);
    else assert.equal(retained.text, replacement);
    const json = JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value);
    if (action === "keep") {
      assert.equal(result.status, "saved");
      assert.ok(json.includes(original.id) && json.includes(replacement));
    } else {
      assert.deepEqual(result, { status: action === "forget" ? "suppressed" : "not_found" });
      for (const value of [original.id, original.text, replacement, "relations"]) assert.ok(!json.includes(value));
    }
  });
}
