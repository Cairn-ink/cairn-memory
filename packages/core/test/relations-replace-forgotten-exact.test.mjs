// A forgotten wording T stays blocked when it is saved again with replaces or contradicts
// naming a visible target near T.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";
import { createMemoryService } from "@cairn-ink/core/service";

const source = { kind: "mcp", client: null, sessionId: null };
const targetText = "The spring shipment arrives on April 14.";
const T = "The spring shipment arrives on April 15.";
const sha = value => createHash("sha256").update(value).digest("hex");
const seeded = (id, text) => ({ ...memory(id, { text }), textHash: "sha256:" + sha(text.toLowerCase()) });
const forgotten = text => ({ ...scope, actionId: "forget-fixture", kind: "text", mode: "exact", origin: "forget",
  text: { digests: [{ alg: "sha256", value: sha(text.toLowerCase()), pipeline: "hosted-v1", redactionVersion: 1, keyId: null }] } });

async function attempt({ forgetRow, forgetFact, relation, text = T, forgottenText = T }) {
  const target = seeded("target", targetText);
  const rows = [target];
  const hidden = forgetRow ? seeded("forgotten", forgottenText) : null;
  if (hidden) rows.push(hidden);
  const fake = serviceFake({ writes: true, near: true, rows });
  // Relation ports, as service-near-duplicate-read-options.test.mjs sets them.
  fake.storage.supersession ??= {};
  fake.storage.conflicts ??= {};
  const service = createMemoryService(fake.deps);
  fake.hooks.nearDistance = row => row.id === "target" ? 0.01 : undefined;
  if (hidden) fake.forget(hidden);
  if (forgetFact) fake.seedFact(forgotten(forgottenText));
  const hint = { id: target.id, expectedRevision: target.revision };
  const relations = relation === "replaces" ? { replaces: hint } : relation === "contradicts" ? { contradicts: [hint] } : undefined;
  try {
    const result = await service.save(scope, text, source, "fact", relations ? { relations } : undefined);
    return { status: result.status, inserted: fake.mutations.filter(({ method }) => method === "memories.insert").length };
  } catch (error) {
    return { status: error instanceof CoreError ? "error:" + error.code : "throw:" + error.message, inserted: fake.mutations.filter(({ method }) => method === "memories.insert").length };
  }
}

const blockedCases = [];
for (const relation of ["replaces", "contradicts"])
  for (const [label, opts] of [["forgotten row", { forgetRow: true }], ["forget fact", { forgetFact: true }], ["row and fact", { forgetRow: true, forgetFact: true }]])
    blockedCases.push([`${relation}, ${label}`, { ...opts, relation }]);

for (const [label, opts] of blockedCases) test(`forgotten exact wording stays blocked: ${label}`, async t => {
  const result = await attempt(opts);
  t.diagnostic(JSON.stringify({ label, ...result }));
  assert.equal(result.status, "suppressed");
  assert.equal(result.inserted, 0);
});
