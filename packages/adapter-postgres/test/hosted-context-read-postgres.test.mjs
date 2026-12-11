import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_READ_CASES } from "@cairn-ink/conformance/context-read";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { readSetBinding } from "../../core/src/service/context-read-input.mjs";
import { readTokenSigner } from "../../core/src/service/context-read-tokens.mjs";
import * as pg from "../src/index.mjs";
import { hostedContextReadDeps, hostedContextReadFactory } from "./hosted-context-read-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

// Built here, not imported from the kit's sources: those resolve @cairn-ink/core from the kit's own install, which CI skips.
let nextAxis = 0;
async function row(ctx, text) {
  const vector = Array(1536).fill(0);
  vector[nextAxis++] = 1;
  return {
    kind: "fact", origin: "explicit", text, textHash: await ctx.hash(text), confidence: 0.4,
    source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture-only", vector },
  };
}

function hostedCase(title, run) {
  test(title, migrationDbTest, async t => {
    const reason = await runCase(hostedContextReadFactory(t), {
      id: title, title, needs: ["contextRead"],
      async run(ctx) {
        await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
        await run(ctx, { owner: ctx.owner, namespaces: [null], accessGenerations: [1] });
      },
    });
    assert.equal(reason, null);
  });
}

hostedCase("the full Postgres service registers Context Read only with matching ports and flags", async ({ adapter }, readSet) => {
  assert.throws(() => pg.createPostgresContextReadStore(), { code: "invalid_input" });
  const deps = hostedContextReadDeps(adapter);
  const service = createMemoryService(deps);
  const { contextRead, ...base } = adapter;
  const disabled = { ...base, capabilities: { ...base.capabilities, contextRead: false } };
  const find = { query: "fixture", types: ["memory"], intent: "current" };
  await assert.rejects(createMemoryService({ ...deps, storage: disabled }).findCandidates(readSet, find),
    { code: "capability_unavailable" });
  for (const storage of [base, { ...disabled, contextRead },
    { ...adapter, capabilities: { ...adapter.capabilities, contextRawRead: true } },
    { ...adapter, contextRead: { ...contextRead, raw: {} } },
    { ...adapter, capabilities: { ...adapter.capabilities, inspect: true } },
    { ...adapter, inspect: {} },
  ]) {
    assert.throws(() => createMemoryService({ ...deps, storage }), { code: "capability_unavailable" });
  }
  assert.throws(() => createMemoryService({ ...deps, storage: { ...adapter, fence: {} } }), { code: "invalid_input" });
  await assert.rejects(service.findCandidates(readSet, { ...find, semantic: true }), { code: "invalid_input" });
  const candidates = await service.findCandidates(readSet, find);
  assert.deepEqual(candidates.items, []);
  assert.equal(candidates.nextCursor, null);
  const compact = await service.readContext(readSet, {
    ...find, raw: false, representation: "memory-compact-v1", budget: { maxItems: 24, maxTokens: 1500 },
  });
  assert.deepEqual(compact.assembly.items, []);
  const unknown = { eligible: null, indexed: null, embedded: null, scanned: null, embeddedFraction: null, scannedFraction: null };
  assert.deepEqual(candidates.coverage.byType.memory, unknown);
  assert.deepEqual(compact.diagnostics.candidates.coverage.byType.memory, unknown);
  const refs = [{ type: "memory", scope: { owner: readSet.owner, namespace: null }, id: "fixture", revision: 1 }];
  await assert.rejects(service.fetchEvidence(readSet, { refs, intent: "current" }), { code: "evidence_unavailable" });
});

hostedCase("Postgres read identity is replica-stable and requires a live transaction", async ({ adapter, owner }) => {
  const { contextRead: first, uow } = adapter;
  const config = await first.identityForFind();
  const replica = pg.createPostgresContextReadStore(config);
  const rotated = pg.createPostgresContextReadStore({ ...config, cursorKey: randomBytes(32) });
  let closedTx;
  const sign = async identity => readTokenSigner(await identity).bind("test", []);
  const expected = await sign(first.identityForFind());
  await uow.run(owner, { readOnly: true }, async tx => {
    closedTx = tx;
    assert.equal(await sign(first.identity(tx)), expected);
    assert.equal(await sign(replica.identity(tx)), expected);
    assert.equal(await sign(replica.identityForFind()), expected);
    assert.notEqual(await sign(rotated.identity(tx)), expected);
  });
  config.cursorKey.fill(0);
  assert.equal(await sign(first.identityForFind()), expected);
  assert.equal(await sign(replica.identityForFind()), expected);
  await assert.rejects(first.identity(closedTx), { code: "internal_error" });
});

hostedCase("a Postgres snapshot expires on an owner write and survives another owner's write", async ctx => {
  const { adapter, owner, otherOwner } = ctx;
  const { contextRead, uow, memories } = adapter;
  const readSet = { owner, namespaces: [null], accessGenerations: [1] };
  const state = tx => contextRead.snapshotState(tx, readSet, ["memory"]);
  const insert = async (owner, text) => {
    const input = await row(ctx, text);
    return uow.run(owner, {}, tx => memories.insert(tx, { owner, namespace: null }, input, [], 1));
  };
  const { id, revision } = await insert(owner, "Referenced memory");
  const snapshot = await uow.run(owner, { readOnly: true }, async tx => {
    const signer = readTokenSigner(await contextRead.identity(tx));
    const { qualifyEvidence } = await import("../../core/src/service/context-read-evidence.mjs");
    const { evidenceFence } = await import("../../core/src/service/context-read-fetch.mjs");
    const ref = { type: "memory", scope: { owner, namespace: null }, id, revision };
    const evidence = {
      type: "memory", ref, text: "Referenced memory", qualification: null, sourceAccess: "available", receipts: [],
      metadata: { state: "active", reviewState: "none", filing: { status: "unfiled" }, kind: "fact",
        origin: "explicit", confidence: 0.4 },
      receiptCoverage: { status: "complete", included: 0, omitted: 0 },
    };
    return signer.encode("snapshot", {
      v: 1, scope: await signer.bind("snapshot-scope", readSetBinding(readSet)), intent: "current",
      refs: [[0, "memory", id, revision]], generations: await state(tx), access: [1],
      fences: [await evidenceFence(signer, await qualifyEvidence(evidence, signer), evidence, false)],
    });
  });
  const service = createMemoryService(hostedContextReadDeps(adapter));
  await insert(otherOwner, "Another owner's memory");
  const { items: [delivered] } = await service.fetchEvidence(readSet, { snapshot });
  assert.deepEqual([delivered.ref.id, delivered.ref.revision, delivered.text], [id, revision, "Referenced memory"]);
  await uow.run(owner, { readOnly: true }, async tx => {
    assert.deepEqual(await state(tx), [{ memory: 1 }]);
    await insert(owner, "An unrelated same-owner memory");
    assert.deepEqual(await state(tx), [{ memory: 1 }]);
  });
  await assert.rejects(service.fetchEvidence(readSet, { snapshot }), { code: "snapshot_stale" });
  await uow.run(otherOwner, { readOnly: true }, tx => assert.rejects(state(tx), { code: "internal_error" }));
});

const transactionCase = CONTEXT_READ_CASES.find(({ id }) => id === "T-CONTEXT-READ-4");
hostedCase(`${transactionCase.id} ${transactionCase.title}`, transactionCase.run);
