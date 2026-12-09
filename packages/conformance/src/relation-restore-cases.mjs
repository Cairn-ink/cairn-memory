import { allDigests, CoreError, PRIVACY_REDACTION_VERSIONS } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { check, equal, fixtureEmbedding, rejects, source } from "./support.mjs";

/** @import { MemoryRow, SaveOptions, Scope } from "@cairn-ink/core/ports" */
/** @import { MemoryServiceDeps } from "@cairn-ink/core/service" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const restoreSource = { ...source, kind: /** @type {const} */ ("web") };

/** @param {CaseContext} ctx @param {Partial<MemoryServiceDeps["storage"]>} [overrides] */
function service(ctx, overrides) {
  const countTokens = () => 0;
  let time = 1_700_000_000_000;
  return createMemoryService({
    storage: { name: "relation-restore-conformance", ...ctx.adapter, ...overrides },
    clock: { ...assemblyClock(), nowMs: () => ++time },
    config: {},
    model: { model: "unused", contextWindow: 1, countTokens, async call() { throw new Error("Unexpected model call"); } },
    embedder: ctx.adapter.capabilities.embeddingRequiredOnInsert ? {
      model: "fixture-only", dimensions: ctx.embeddingDimensions ?? 1,
      async embed(texts) {
        return texts.map(() => {
          const embedding = fixtureEmbedding(ctx);
          check(embedding, "Expected a fixture embedding");
          return Float32Array.from(embedding.vector);
        });
      },
    } : null,
    gate: { async assertOpen() {} },
    tokens: { countTokens },
  });
}

/** @param {MemoryRow} row */
const hint = ({ id, revision }) => ({ id, expectedRevision: revision });

/** @param {ReturnType<typeof service>} api @param {Scope} scope @param {string} text
 * @param {SaveOptions["relations"]} [relations] */
async function save(api, scope, text, relations) {
  const result = await api.save(scope, text, source, "fact", relations ? { relations } : undefined);
  check(result.status === "saved", "Expected a new memory");
  return result.item;
}

/** @param {CaseContext} ctx @param {Scope} scope @param {...string} ids */
function state({ adapter: { uow, memories, snapshot, supersession, conflicts } }, scope, ...ids) {
  check(supersession, "Expected a supersession store");
  return uow.run(scope.owner, { readOnly: true }, async tx => {
    const rows = [];
    for (const id of ids) {
      rows.push({
        item: await memories.get(tx, scope, id),
        links: await supersession.read(tx, scope, id),
        incoming: await supersession.incomingCount(tx, scope, id),
        conflictDegree: await conflicts?.degree(tx, scope, id),
      });
    }
    return {
      rows, index: await memories.indexRevision?.(tx),
      token: await snapshot.stateToken(tx, { owner: scope.owner, namespaces: [scope.namespace] }),
    };
  });
}

/** @param {CaseContext} ctx */
async function pair(ctx) {
  const api = service(ctx);
  const scope = ctx.scope(null);
  const a = await save(api, scope, "The orchid shelf is upstairs.");
  const b = await save(api, scope, "The orchid shelf moved to the basement.", { replaces: hint(a) });
  return { api, scope, a, b, retiredRevision: a.revision + 1 };
}

/** @param {Scope} scope @param {string} id @returns {import("@cairn-ink/core/ports").ItemRef} */
const ref = ({ namespace }, id) => ({ type: "memory", id, namespace });

/** @param {CaseContext} ctx @param {Scope} scope @param {string} id @param {"read"} [intent] */
function visible({ adapter: { uow, fence } }, scope, id, intent) {
  return uow.run(scope.owner, { readOnly: true }, tx =>
    fence.assertVisible(tx, { owner: scope.owner, namespaces: [scope.namespace] }, [ref(scope, id)], intent));
}

/** @param {CaseContext} ctx @param {Awaited<ReturnType<typeof pair>>} [fixture] */
async function forgetAndRestore(ctx, fixture) {
  const { api, scope, a, b, retiredRevision } = fixture ?? await pair(ctx);
  equal((await api.forget(scope, b.id, source)).status, "forgotten", "Expected to forget the replacement");
  const { rows: [previous] } = await state(ctx, scope, a.id);
  equal([previous.item?.historical, previous.item?.revision, previous.links.supersededBy],
    [false, retiredRevision + 1, null], "Forget did not restore the predecessor at its next revision");
}

/** @param {CaseContext} ctx @param {string} replacementText @param {boolean} staysHistorical */
async function checkReplacementForget(ctx, replacementText, staysHistorical) {
  const api = service(ctx);
  const scope = ctx.scope(null);
  const previous = await save(api, scope, "I live at 12 Oak St.");
  const replacement = await save(api, scope, replacementText, { replaces: hint(previous) });
  const { rows: [retired] } = await state(ctx, scope, previous.id);
  check(retired.item?.historical && retired.links.supersededBy === replacement.id,
    "Expected the saved replacement to retire the predecessor");

  equal((await api.forget(scope, replacement.id, source)).status, "forgotten", "Expected to forget the replacement");
  const { rows: [after] } = await state(ctx, scope, previous.id);
  equal([after.item?.historical, after.item?.revision],
    [staysHistorical, retired.item.revision + (staysHistorical ? 0 : 1)], "Unexpected predecessor state after forget");

  const { uow, fence, hydrate } = ctx.adapter;
  const selection = { owner: scope.owner, namespaces: [scope.namespace] };
  const refs = [ref(scope, previous.id)];
  const { visible, hydrated } = await uow.run(scope.owner, { readOnly: true }, async tx => ({
    visible: await fence.assertVisible(tx, selection, refs),
    hydrated: await hydrate.hydrate(tx, selection, refs, "recall"),
  }));
  const page = { limit: 10, cursor: null };
  const recall = await api.recall(scope, "Oak", { ...page, mode: "search" });
  const find = await api.find(scope, "Oak", { kinds: ["memory"] });
  equal(find.layers.memory.status, "ok", "Find could not search memories");
  const exported = await api.exportMemories(scope, page);
  const expected = staysHistorical ? [] : [previous.id];
  equal(recall.items.map(({ id }) => id), expected, "Unexpected predecessor in recall search");
  equal(find.memories.map(({ id }) => id), expected, "Unexpected predecessor in find");
  equal(visible.map(({ id }) => id), expected, "Unexpected predecessor at the default fence");
  equal(hydrated.map(({ memory }) => memory?.id), expected, "Unexpected predecessor in recall hydration");
  equal(exported.items.map(({ id }) => id), expected, "Unexpected predecessor in service export");
}

/** @param {CaseContext} ctx @param {Scope} scope @param {MemoryRow} replacement
 * @param {{ id: string, revision: number }} previous */
async function retire(ctx, scope, replacement, previous) {
  const { uow, supersession } = ctx.adapter;
  check(supersession, "Expected the supersession port");
  await uow.run(scope.owner, { pauseLock: true }, async tx => {
    await supersession.record(tx, scope, { previous, replacement }, [], replacement.updatedAtMs);
    await supersession.markHistorical(tx, scope, previous.id, replacement.updatedAtMs);
  });
}

/** @param {CaseContext} ctx @param {Awaited<ReturnType<typeof pair>>} fixture
 * @param {"not_found" | "paused" | "conflict"} status @param {number} expectedRevision */
async function refused(ctx, { api, scope, a, b }, status, expectedRevision) {
  const before = await state(ctx, scope, a.id, b.id);
  const index = before.index === undefined ? {} : { indexRevision: before.index };
  equal(await api.restore(scope, a.id, expectedRevision, restoreSource), { status, ...index }, "Unexpected restore response");
  equal(await state(ctx, scope, a.id, b.id), before, "Refusal changed the stored state");
}

/** @type {ConformanceCase["needs"]} */
const needs = ["supersession"];

/** @type {readonly ConformanceCase[]} */
export const RELATION_RESTORE_CASES = [
  {
    id: "K-RESTORE-1", title: "restores a predecessor to current reads and search", needs,
    async run(ctx) {
      const { api, scope, a, b, retiredRevision } = await pair(ctx);
      const { uow, fence } = ctx.adapter;
      const target = { type: /** @type {const} */ ("memory"), id: a.id };
      const visible = () => uow.run(scope.owner, { readOnly: true }, tx =>
        fence.assertVisible(tx, { owner: scope.owner, namespaces: [scope.namespace] }, [{ ...target, namespace: scope.namespace }]));
      const recall = async () => (await api.recall(scope, "orchid", { limit: 10, cursor: null, mode: "search" })).items.map(({ id }) => id).sort();
      const find = async () => (await api.find(scope, "orchid", { kinds: ["memory"] })).memories.map(({ id }) => id).sort();
      equal(await visible(), [], "Historical memory passed the default fence");
      equal(await recall(), [b.id], "Recall included the historical memory");
      equal(await find(), [b.id], "Find included the historical memory");
      const before = await state(ctx, scope, a.id, b.id);

      const restored = await api.restore(scope, a.id, retiredRevision, restoreSource);
      check(restored.status === "restored", "Expected restore to succeed");
      const after = await state(ctx, scope, a.id, b.id);
      equal(restored.item, { ...a, historical: false, revision: retiredRevision + 1,
        updatedAtMs: restored.item.updatedAtMs, updatedAtUs: restored.item.updatedAtUs }, "Restore changed memory content or provenance");
      check(before.rows[0].item && restored.item.updatedAtMs > before.rows[0].item.updatedAtMs,
        "Restore did not update the timestamp");
      equal(restored.item.updatedAtMs, after.rows[0].item?.updatedAtMs, "Restore returned a different timestamp from the store");
      const read = await api.read(scope, target);
      check(read.status === "found" && !read.item.historical && read.item.revision === retiredRevision + 1,
        "Read did not deliver the current revision");
      equal(after.rows.map(({ links }) => links), [
        { supersededBy: null, supersedes: [] }, { supersededBy: null, supersedes: [] },
      ], "The supersession edge survived");
      if (before.index !== undefined) {
        equal(after.index, before.index + 1, "Restore did not advance the index once");
        equal(restored.indexRevision, after.index, "Restore did not report its committed index");
      }
      equal(await visible(), [{ ...target, namespace: scope.namespace }], "Restored memory is missing from the default fence");
      equal(await recall(), [a.id, b.id].sort(), "Restored memory is missing from recall");
      equal(await find(), [a.id, b.id].sort(), "Restored memory is missing from find");
    },
  },
  {
    id: "K-RESTORE-2", title: "rejects a stale revision", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      await refused(ctx, fixture, "conflict", fixture.a.revision);
    },
  },
  {
    id: "K-RESTORE-3", title: "leaves an already current memory unchanged", needs,
    async run(ctx) {
      const { api, scope, b } = await pair(ctx);
      const before = await state(ctx, scope, b.id);
      const result = await api.restore(scope, b.id, b.revision, restoreSource);
      check(result.status === "unchanged", "Expected an unchanged response");
      equal(result.item, b, "Unchanged restore returned a different memory");
      equal(result.indexRevision, before.index, "Unchanged restore returned a different index revision");
      equal(await state(ctx, scope, b.id), before, "Unchanged restore modified the row or its incoming edge");
      equal((await api.restore(scope, b.id, b.revision + 1, restoreSource)).status, "conflict",
        "Revision checking must precede the currentness check");
    },
  },
  {
    id: "K-RESTORE-4", title: "preserves an identity-forgotten predecessor and its stored edge", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { scope, a, b } = fixture;
      await ctx.harness.seedFact(scope.owner, {
        ...scope, kind: "identity", origin: "forget", actionId: "forgotten-predecessor", memoryId: a.id,
      });
      const { rows } = await state(ctx, scope, a.id, b.id);
      check(rows[0].item?.historical && rows[1].incoming === 1, "Expected a stored historical row and edge");
      await refused(ctx, fixture, "not_found", a.revision);
    },
  },
  {
    id: "K-RESTORE-5", title: "respects an exact-text suppression", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { scope, a, retiredRevision } = fixture;
      await ctx.harness.seedFact(scope.owner, {
        ...scope, kind: "text", origin: "forget", actionId: "suppressed-predecessor", mode: "exact",
        text: { digests: [{
          alg: "sha256", value: a.textHash.slice("sha256:".length),
          pipeline: "core", redactionVersion: PRIVACY_REDACTION_VERSIONS.core, keyId: null,
        }] },
      });
      await refused(ctx, fixture, "not_found", retiredRevision);
    },
  },
  {
    id: "K-RESTORE-6", title: "refuses other namespaces and owners", needs,
    async run(ctx) {
      const { api, scope, a, b, retiredRevision } = await pair(ctx);
      const before = await state(ctx, scope, a.id, b.id);
      for (const other of [ctx.scope("another-project"), { ...scope, owner: ctx.otherOwner }]) {
        equal((await api.restore(other, a.id, retiredRevision, restoreSource)).status, "not_found", "Restore crossed its scope");
      }
      equal(await state(ctx, scope, a.id, b.id), before, "Wrong-scope restore modified the predecessor or edge");
    },
  },
  {
    id: "K-RESTORE-7", title: "refuses a paused owner before visibility or revision checks", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { api, scope, a } = fixture;
      await api.setPause(scope.owner, true);
      await refused(ctx, fixture, "paused", a.revision);
      equal((await api.restore(scope, "missing-memory", 1, restoreSource)).status, "paused", "Pause must precede visibility");
      await api.setPause(scope.owner, false);

      const { uow } = ctx.adapter;
      const interrupted = service(ctx, {
        uow: {
          async run(owner, options, work) {
            const result = await uow.run(owner, options, work);
            if (options.readOnly && options.pauseLock) {
              await api.setPause(owner, true);
              await api.setPause(owner, false);
            }
            return result;
          },
        },
      });
      equal((await interrupted.restore(scope, a.id, fixture.retiredRevision, restoreSource)).status, "paused",
        "A pause and resume between the snapshot and write must abort restore");
      check((await state(ctx, scope, a.id)).rows[0].item?.historical, "Pause interrupted restore after it wrote");
    },
  },
  {
    id: "K-RESTORE-8", title: "restores an orphan after forgetting its replacement", needs,
    async run(ctx) {
      const { api, scope, a, b, retiredRevision } = await pair(ctx);
      const withoutSupersession = service(ctx, { supersession: undefined });
      equal((await withoutSupersession.forget(scope, b.id, source)).status, "forgotten", "Expected to forget the replacement");
      const { rows: [orphan] } = await state(ctx, scope, a.id);
      check(orphan.item?.historical && orphan.links.supersededBy === null, "Expected a historical orphan");
      equal((await api.restore(scope, a.id, retiredRevision, restoreSource)).status, "restored", "Orphan restore failed");
    },
  },
  {
    id: "K-RESTORE-9", title: "removes only the restored memory's outgoing edge in a chain", needs,
    async run(ctx) {
      const { api, scope, a, b } = await pair(ctx);
      const c = await save(api, scope, "The orchid shelf is now in the greenhouse.", { replaces: hint(b) });
      equal((await api.restore(scope, b.id, b.revision + 1, restoreSource)).status, "restored", "Middle memory restore failed");
      const { rows } = await state(ctx, scope, a.id, b.id, c.id);
      check(rows[0].item?.historical, "Restoring the middle memory made its predecessor current");
      equal(rows.map(({ links }) => links), [
        { supersededBy: b.id, supersedes: [] }, { supersededBy: null, supersedes: [a.id] },
        { supersededBy: null, supersedes: [] },
      ], "Restore changed a different supersession edge");
    },
  },
  {
    id: "K-RESTORE-10", title: "leaves conflicts removed by supersession deleted", needs: ["supersession", "conflictEdges"],
    async run(ctx) {
      const api = service(ctx);
      const scope = ctx.scope(null);
      const a = await save(api, scope, "The greenhouse opens on Thursdays.");
      const contrary = await save(api, scope, "Thursday is a greenhouse maintenance day.", { contradicts: [hint(a)] });
      const degrees = async () => (await state(ctx, scope, a.id, contrary.id)).rows.map(({ conflictDegree }) => conflictDegree);
      equal(await degrees(), [1, 1], "Expected a stored conflict");
      await save(api, scope, "The greenhouse opens on Tuesdays now.", { replaces: hint(a) });
      equal(await degrees(), [0, 0], "Supersession did not remove the conflict");
      equal((await api.restore(scope, a.id, a.revision + 1, restoreSource)).status, "restored", "Restore failed");
      equal(await degrees(), [0, 0], "Restore recreated a conflict");
    },
  },
  {
    id: "K-RESTORE-11", title: "frees the incoming edge and allows another save to supersede the restored row", needs,
    async run(ctx) {
      const { api, scope, a, b, retiredRevision } = await pair(ctx);
      const incoming = async () => (await state(ctx, scope, b.id)).rows[0].incoming;
      const before = await incoming();
      check(before === 1, "Expected an incoming edge");
      const result = await api.restore(scope, a.id, retiredRevision, restoreSource);
      check(result.status === "restored", "Restore failed");
      equal(await incoming(), before - 1, "Restore did not free the incoming edge");
      const c = await save(api, scope, "The orchid shelf was put in storage.", { replaces: hint(result.item) });
      const { rows: [predecessor] } = await state(ctx, scope, a.id);
      check(predecessor.item?.historical, "A later save must be able to make the restored row historical");
      equal(predecessor.links.supersededBy, c.id, "Later save did not record the new edge");
    },
  },
  {
    id: "K-RESTORE-12", title: "requires both the supersession port and its restore method", needs,
    async run(ctx) {
      const { scope, a, b, retiredRevision } = await pair(ctx);
      const supersession = ctx.adapter.supersession;
      check(supersession, "Expected the supersession port");
      const { restore: _restore, ...withoutRestore } = supersession;
      const before = await state(ctx, scope, a.id, b.id);
      for (const port of [undefined, withoutRestore]) {
        const api = service(ctx, { supersession: port });
        await rejects(() => api.restore(scope, a.id, retiredRevision, restoreSource), "capability_unavailable");
      }
      equal(await state(ctx, scope, a.id, b.id), before, "An unsupported restore changed the stored state");
    },
  },
  {
    id: "K-RESTORE-13", title: "forgetting the current replacement returns its predecessor to search", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { api, scope, a, b, retiredRevision } = fixture;
      equal(await visible(ctx, scope, a.id), [], "The predecessor was already current");
      await forgetAndRestore(ctx, fixture);
      equal(await visible(ctx, scope, a.id), [ref(scope, a.id)], "Default visibility did not return the predecessor");
      const read = await api.read(scope, { type: "memory", id: a.id });
      check(read.status === "found" && !read.item.historical && read.item.revision === retiredRevision + 1,
        "Read did not return the restored revision");
      equal((await api.read(scope, { type: "memory", id: b.id })).status, "not_found", "The replacement was visible");
      equal((await api.recall(scope, "orchid", { limit: 10, cursor: null, mode: "search" })).items.map(({ id }) => id),
        [a.id], "Recall did not return the predecessor");
      equal((await api.find(scope, "orchid", { kinds: ["memory"] })).memories.map(({ id }) => id),
        [a.id], "Find did not return the predecessor");
    },
  },
  {
    id: "K-RESTORE-14", title: "forgetting a replacement withholds a predecessor matched by its new text fact", needs,
    async run(ctx) {
      const { api, scope, a: control, b, retiredRevision } = await pair(ctx);
      const { uow, memories } = ctx.adapter;
      // A retained row can have a different stored hash and still match the canonical text digest.
      const textHash = "sha256:" + await assemblyClock().sha256Hex("retained spelling of " + b.text);
      const digests = await allDigests(b.text);
      const a = await uow.run(scope.owner, { pauseLock: true }, tx =>
        memories.insert(tx, scope, { ...b, textHash, digests, embedding: b.embedding ?? null }, [], b.createdAtMs));
      await retire(ctx, scope, b, a);
      equal(await visible(ctx, scope, a.id, "read"), [ref(scope, a.id)], "The predecessor was already withheld");
      equal((await api.forget(scope, b.id, source)).status, "forgotten", "Expected to forget the replacement");
      const { rows: [withheld, restored] } = await state(ctx, scope, a.id, control.id);
      equal([withheld.item?.historical, withheld.item?.revision], [true, a.revision + 1], "Forget restored matching text");
      equal(await visible(ctx, scope, a.id, "read"), [], "The new suppression did not withhold the matching text");
      equal([restored.item?.historical, restored.item?.revision], [false, retiredRevision + 1],
        "The same forget did not restore its eligible predecessor");
    },
  },
  {
    id: "K-RESTORE-15", title: "forgetting a replacement respects existing identity and text suppressions", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { api, scope, b } = fixture;
      const forgotten = await save(api, scope, "The weekend train leaves at dawn.");
      const suppressed = await save(api, scope, "The kitchen faucet has a brass handle.");
      await retire(ctx, scope, b, forgotten);
      await retire(ctx, scope, b, suppressed);
      await ctx.harness.seedFact(scope.owner, {
        ...scope, kind: "identity", origin: "forget", actionId: "already-forgotten", memoryId: forgotten.id,
      });
      await ctx.harness.seedFact(scope.owner, {
        ...scope, kind: "text", origin: "forget", actionId: "already-suppressed", mode: "exact",
        text: { digests: [{
          alg: "sha256", value: suppressed.textHash.slice("sha256:".length),
          pipeline: "core", redactionVersion: PRIVACY_REDACTION_VERSIONS.core, keyId: null,
        }] },
      });
      await forgetAndRestore(ctx, fixture);
      for (const previous of [forgotten, suppressed]) {
        const { rows: [item] } = await state(ctx, scope, previous.id);
        equal([item.item?.historical, item.item?.revision], [true, previous.revision + 1], "Forget restored a withheld row");
        equal(await visible(ctx, scope, previous.id, "read"), [], "Forget exposed a withheld row");
      }
    },
  },
  {
    id: "K-RESTORE-16", title: "forgetting one replacement restores both predecessors", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { api, scope, b } = fixture;
      const second = await save(api, scope, "The greenhouse has a narrow aisle.");
      await retire(ctx, scope, b, second);
      await forgetAndRestore(ctx, fixture);
      const { rows: [previous] } = await state(ctx, scope, second.id);
      equal([previous.item?.historical, previous.item?.revision, previous.links.supersededBy],
        [false, second.revision + 2, null], "Forget did not restore the second predecessor");
    },
  },
  {
    id: "K-RESTORE-17", title: "forget restores one step and skips predecessors of a historical replacement", needs,
    async run(ctx) {
      const { api, scope, a, b } = await pair(ctx);
      const c = await save(api, scope, "The orchid shelf is now in the greenhouse.", { replaces: hint(b) });
      const older = await save(api, scope, "Mail goes in the tray by the window.");
      const middle = await save(api, scope, "Mail goes on the kitchen counter now.", { replaces: hint(older) });
      const latest = await save(api, scope, "Mail now goes in the desk drawer.", { replaces: hint(middle) });

      equal((await api.forget(scope, middle.id, source)).status, "forgotten", "Expected to forget the historical middle row");
      const { rows: [orphan, current] } = await state(ctx, scope, older.id, latest.id);
      equal([orphan.item?.historical, orphan.links.supersededBy, current.item?.historical], [true, null, false],
        "Forgetting a historical replacement restored its predecessor");
      await forgetAndRestore(ctx, { api, scope, a: b, b: c, retiredRevision: b.revision + 1 });
      const { rows: [first] } = await state(ctx, scope, a.id);
      equal([first.item?.historical, first.links.supersededBy], [true, b.id], "Forget restored more than one step");
    },
  },
  {
    id: "K-RESTORE-18", title: "conflict, not found and pause leave predecessors historical", needs,
    async run(ctx) {
      const { api, scope, a, b } = await pair(ctx);
      const before = await state(ctx, scope, a.id, b.id);
      equal((await api.forget(scope, b.id, source, { expectedRevision: b.revision + 1 })).status, "conflict",
        "Expected a forget revision conflict");
      equal((await api.forget(scope, "missing-memory", source)).status, "not_found", "Expected a missing forget target");
      equal(await state(ctx, scope, a.id, b.id), before, "A refused forget changed the stored state");
      await api.setPause(scope.owner, true);
      equal((await api.forget(scope, b.id, source)).status, "forgotten", "Forget must remain available while paused");
      const { rows: [previous] } = await state(ctx, scope, a.id);
      equal([previous.item?.historical, previous.item?.revision], [true, a.revision + 1], "Forget restored a row while paused");
      await api.setPause(scope.owner, false);
      const fresh = await save(api, scope, "The watering can sits by the entrance.");
      const replacement = await save(api, scope, "The watering can moved to the shed.", { replaces: hint(fresh) });
      await forgetAndRestore(ctx, { api, scope, a: fresh, b: replacement, retiredRevision: fresh.revision + 1 });
    },
  },
  {
    id: "K-RESTORE-19", title: "forget remains available without a supersession port or restore method", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { api, scope } = fixture;
      const supersession = ctx.adapter.supersession;
      check(supersession, "Expected the supersession port");
      const { restore: _restore, ...withoutRestore } = supersession;
      for (const [index, port] of [undefined, withoutRestore].entries()) {
        const a = await save(api, scope, `The door numbered ${index} is painted yellow.`);
        const b = await save(api, scope, `The door numbered ${index} is painted red now.`, { replaces: hint(a) });
        const limited = service(ctx, { supersession: port });
        equal((await limited.forget(scope, b.id, source)).status, "forgotten", "Forget required an optional restore method");
        const { rows: [previous] } = await state(ctx, scope, a.id);
        equal([previous.item?.historical, previous.item?.revision, previous.links.supersededBy],
          [true, a.revision + 1, null], "Forget changed currentness without restore support");
      }
      await forgetAndRestore(ctx, fixture);
    },
  },
  {
    id: "K-RESTORE-20", title: "a failed automatic restore rolls back the forget", needs,
    async run(ctx) {
      const fixture = await pair(ctx);
      const { scope, a, b } = fixture;
      const supersession = ctx.adapter.supersession;
      check(supersession?.restore, "Expected the restore method");
      const restore = supersession.restore.bind(supersession);
      const failing = service(ctx, { supersession: { ...supersession, async restore(...args) {
        await restore(...args);
        throw new CoreError("storage_error");
      } } });
      const before = await state(ctx, scope, a.id, b.id);
      await rejects(() => failing.forget(scope, b.id, source), "storage_error");
      equal(await state(ctx, scope, a.id, b.id), before, "Forget committed partial changes after restore failed");
      equal(await visible(ctx, scope, b.id), [ref(scope, b.id)], "The failed forget left a suppression behind");
      await forgetAndRestore(ctx, fixture);
    },
  },
  {
    id: "K-RESTORE-21", title: "forgetting a near-identical replacement keeps its predecessor historical", needs,
    async run(ctx) {
      await checkReplacementForget(ctx, "I live at 12 Oak Street.", true);
    },
  },
  {
    id: "K-RESTORE-22", title: "forgetting a different replacement restores its predecessor to default reads", needs,
    async run(ctx) {
      await checkReplacementForget(ctx, "My new address is 88 Pine Avenue.", false);
    },
  },
];
