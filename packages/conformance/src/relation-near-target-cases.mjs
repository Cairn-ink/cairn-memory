import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { check, DEFAULT_EMBEDDING_DIMENSIONS, equal, readDump, rejects, source } from "./support.mjs";

/** @import { MemoryRow, SaveOptions, Scope, SourceRef } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

const targetText = "The spring shipment arrives on April 14.";
const newText = "The spring shipment arrives on April 15.";
const otherText = "The spring shipment arrives on April 16.";
const distantText = "The spare drill is in the workshop.";
const needs = /** @type {ConformanceCase["needs"]} */ (["supersession", "conflictEdges", "nearDuplicate"]);

/** @param {CaseContext} ctx */
function service(ctx) {
  const dimensions = ctx.embeddingDimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const otherVector = ctx.vec(0.06);
  // The two neighbors are on opposite sides of the new text's vector.
  otherVector[1] *= -1;
  const vectors = new Map([
    [targetText.toLowerCase(), ctx.vec(0.02)], [newText.toLowerCase(), ctx.vec(0)],
    [otherText.toLowerCase(), otherVector], [distantText.toLowerCase(), ctx.vec(1)],
  ]);
  let time = 1_700_000_000_000;
  return createMemoryService({
    storage: { name: "relation-near-target-conformance", ...ctx.adapter },
    clock: { ...assemblyClock(), nowMs: () => ++time },
    config: {},
    model: { model: "unused", contextWindow: 1, countTokens: () => 0,
      async call() { throw new Error("Unexpected model call"); } },
    embedder: {
      model: "fixture-only", dimensions,
      async embed(texts) {
        return texts.map(text => {
          const vector = vectors.get(text);
          check(vector, "Expected a fixture embedding");
          return Float32Array.from(vector);
        });
      },
    },
    gate: { async assertOpen() {} },
    tokens: { countTokens: () => 0 },
  });
}

/** @param {Pick<MemoryRow, "id" | "revision">} row */
const hint = ({ id, revision }) => ({ id, expectedRevision: revision });

/** @param {ReturnType<typeof service>} api @param {Scope} scope @param {string} text */
async function seed(api, scope, text) {
  const result = await api.save(scope, text, source);
  check(result.status === "saved", "Expected a new fixture memory");
  return result.item;
}

/** @param {CaseContext} ctx @param {Scope} scope @param {readonly MemoryRow[]} rows */
async function state(ctx, scope, rows) {
  const { uow, memories, supersession, conflicts } = ctx.adapter;
  const links = await uow.run(scope.owner, { readOnly: true }, async tx => {
    const result = [];
    for (const { id } of rows) {
      result.push({
        row: await memories.get(tx, scope, id),
        supersession: await supersession?.read(tx, scope, id),
        conflicts: await conflicts?.list(tx, scope, id),
        degree: await conflicts?.degree(tx, scope, id),
      });
    }
    return result;
  });
  return { links, dump: await readDump(ctx.harness) };
}

/** @param {CaseContext} ctx @param {boolean} distant */
async function replaceNear(ctx, distant) {
  const { uow, memories, supersession } = ctx.adapter;
  check(supersession, "Expected the supersession port");
  const scope = ctx.scope(null);
  const api = service(ctx);
  const target = await seed(api, scope, targetText);
  if (distant) await seed(api, scope, distantText);

  const saved = await api.save(scope, newText, source, "fact", { relations: { replaces: hint(target) } });
  check(saved.status === "saved", "Expected a new replacement memory");
  check(saved.item.id !== target.id && !saved.item.historical, "Replacement must be a distinct current row");
  equal(saved.relations, { replaced: target.id, contradicts: [] }, "Wrong replacement result");
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const previous = await memories.get(tx, scope, target.id);
    equal([previous?.historical, previous?.revision], [true, target.revision + 1], "Wrong predecessor currentness or revision");
    equal((await supersession.read(tx, scope, target.id)).supersededBy, saved.item.id, "Missing supersededBy link");
  });
}

/** @param {CaseContext} ctx @param {readonly string[]} targetTexts @param {boolean} distant */
async function contradictNear(ctx, targetTexts, distant) {
  const { uow, memories, conflicts } = ctx.adapter;
  check(conflicts, "Expected the conflicts port");
  const scope = ctx.scope(null);
  const api = service(ctx);
  /** @type {MemoryRow[]} */
  const targets = [];
  for (const text of targetTexts) targets.push(await seed(api, scope, text));
  if (distant) await seed(api, scope, distantText);

  const saved = await api.save(scope, newText, source, "fact", { relations: { contradicts: targets.map(hint) } });
  check(saved.status === "saved", "Expected a new contradicting memory");
  check(!saved.item.historical, "Contradicting memory must be current");
  const targetIds = targets.map(target => target.id);
  equal(saved.relations, { replaced: null, contradicts: targetIds }, "Wrong contradiction result");
  /** @param {Pick<MemoryRow, "id" | "revision">} row */
  const edge = ({ id, revision }) => ({ memoryId: id, revision, relation: "contradicts", source: "explicit-hint" });
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const outgoing = await conflicts.list(tx, scope, saved.item.id);
    equal(outgoing.length, targets.length, "Wrong number of conflict edges");
    for (const target of targets) {
      const row = await memories.get(tx, scope, target.id);
      equal([row?.historical, row?.revision], [false, target.revision], "Contradiction changed the target revision");
      equal(outgoing.find(link => link.memoryId === target.id), edge(target), "Missing edge at the target revision");
      equal(await conflicts.list(tx, scope, target.id), [edge(saved.item)], "Missing edge at the new revision");
    }
  });
}

/** @param {MemoryRow} target @returns {NonNullable<SaveOptions["relations"]>[]} */
function hints(target) {
  return [{ replaces: hint(target) }, { contradicts: [hint(target)] }];
}

/** @param {CaseContext} ctx @param {0 | 1} relation */
async function refuseExact(ctx, relation) {
  const scope = ctx.scope(null);
  const api = service(ctx);
  const target = await seed(api, scope, targetText);
  const before = await state(ctx, scope, [target]);
  await rejects(() => api.save(scope, targetText, source, "fact", { relations: hints(target)[relation] }), "invalid_input");
  equal(await state(ctx, scope, [target]), before, "Exact target refusal changed the rows or edges");
}

/** @param {CaseContext} ctx @param {ReturnType<typeof service>} api @param {MemoryRow} target @param {SourceRef} writeSource */
async function expectSuppressed(ctx, api, target, writeSource) {
  const scope = ctx.scope(null);
  const before = await state(ctx, scope, [target]);
  const plain = await api.save(scope, newText, writeSource);
  check(plain.status === "suppressed", "Expected the plain save to be suppressed");
  for (const relations of hints(target)) {
    equal(await api.save(scope, newText, writeSource, "fact", { relations }), plain, "Relation hints changed suppression");
  }
  equal(await state(ctx, scope, [target]), before, "Suppression changed the rows or edges");
}

/** @type {readonly ConformanceCase[]} */
export const RELATION_NEAR_TARGET_CASES = [
  {
    id: "K-RELNEAR-1", title: "replaces a near-identical target",
    needs, run: ctx => replaceNear(ctx, false),
  },
  {
    id: "K-RELNEAR-2", title: "contradicts a near-identical target",
    needs, run: ctx => contradictNear(ctx, [targetText], false),
  },
  {
    id: "K-RELNEAR-3", title: "replaces the closest target when every other row is out of range",
    needs, run: ctx => replaceNear(ctx, true),
  },
  {
    id: "K-RELNEAR-4", title: "contradicts the closest target when every other row is out of range",
    needs, run: ctx => contradictNear(ctx, [targetText], true),
  },
  {
    id: "K-RELNEAR-5", title: "contradicts two near targets in one save",
    needs, run: ctx => contradictNear(ctx, [targetText, otherText], false),
  },
  {
    id: "K-RELNEAR-6", title: "refuses the exact replacement target text",
    needs, run: ctx => refuseExact(ctx, 0),
  },
  {
    id: "K-RELNEAR-7", title: "refuses the exact contradiction target text",
    needs, run: ctx => refuseExact(ctx, 1),
  },
  {
    id: "K-RELNEAR-8", title: "refuses a second near match when the closest match is the relation target",
    needs,
    async run(ctx) {
      const api = service(ctx);
      const scope = ctx.scope(null);
      const target = await seed(api, scope, targetText);
      const other = await seed(api, scope, otherText);
      const before = await state(ctx, scope, [target, other]);
      for (const relations of hints(target)) {
        await rejects(() => api.save(scope, newText, source, "fact", { relations }), "invalid_input");
        equal(await state(ctx, scope, [target, other]), before, "Near duplicate refusal changed the rows or edges");
      }
    },
  },
  {
    id: "K-RELNEAR-9", title: "honors a forget fingerprint on the proposed text",
    needs,
    async run(ctx) {
      const api = service(ctx);
      const scope = ctx.scope(null);
      const erased = await seed(api, scope, newText);
      equal((await api.forget(scope, erased.id, source)).status, "forgotten", "Forget fixture failed");
      const target = await seed(api, scope, targetText);
      await expectSuppressed(ctx, api, target, source);
    },
  },
  {
    id: "K-RELNEAR-10", title: "honors a blocked source session",
    needs,
    async run(ctx) {
      const api = service(ctx);
      const scope = ctx.scope(null);
      const target = await seed(api, scope, targetText);
      const client = "fixture-client";
      const sessionId = "fixture-session";
      const sessionKeyHash = ctx.harness.hashSessionKey?.(client, sessionId);
      check(ctx.sessionRefs !== "hashed" || typeof sessionKeyHash === "string", "Expected a hashed session reference");
      const session = typeof sessionKeyHash === "string" ? { client, sessionKeyHash } : { client, sessionId };
      await ctx.harness.seedFact(ctx.owner, {
        kind: "session", owner: ctx.owner, actionId: "blocked-session", origin: "forget", session,
      });
      await expectSuppressed(ctx, api, target, { kind: "capture", client, sessionId });
    },
  },
  {
    id: "K-RELNEAR-11", title: "still merges a near duplicate on a plain save",
    needs,
    async run(ctx) {
      const api = service(ctx);
      const scope = ctx.scope(null);
      const target = await seed(api, scope, targetText);
      const result = await api.save(scope, newText, source);
      check(result.status === "duplicate" && result.item.id === target.id, "Expected the existing near duplicate");
    },
  },
];
