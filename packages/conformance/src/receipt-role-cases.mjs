import { coreDigest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { check, equal, row, source } from "./support.mjs";

/** @import { ContextReadStore, ItemRef, RawCorrectionStore, Receipt, Role, Scope } from "@cairn-ink/core/ports" */
/** @import { MemoryServiceDeps } from "@cairn-ink/core/service" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

/** @param {Role} role @param {number} [occurredAtMs] @returns {Receipt} */
function receipt(role, occurredAtMs = 1) {
  return { client: "fixture-client", sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), role, occurredAtMs,
    excerpt: "The trail curves toward the lookout." };
}

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const { receiptRoles, uow, memories } = ctx.adapter;
  check(receiptRoles, "Missing receipt role port");
  const scope = ctx.scope(null);
  const selection = { owner: ctx.owner, namespaces: [scope.namespace] };

  /** @param {string} text @param {readonly Receipt[]} receipts @param {Scope} [target] @param {number} [distance] */
  async function insert(text, receipts, target = scope, distance) {
    const data = await row(ctx, text, distance);
    if (distance !== undefined && data.embedding) data.embedding.model = "fixture";
    if (receipts.length) data.origin = "inferred";
    const { id } = await uow.run(target.owner, {}, tx => memories.insert(tx, target, data, receipts, 2));
    return { type: /** @type {const} */ ("memory"), id, namespace: target.namespace };
  }

  /** @param {ItemRef[]} refs */
  const read = async refs => {
    const result = await uow.run(scope.owner, { readOnly: true }, tx => receiptRoles.roles(tx, selection, refs));
    check(result instanceof Map, "Expected roles keyed by input position");
    // Keep failure output independent of any unexpected adapter payload.
    const entries = [...result];
    for (const [position, roles] of entries) {
      check(Number.isInteger(position) && position >= 0 && position < refs.length, "Unexpected role result key");
      check(Array.isArray(roles) && roles.every(role => role === "user" || role === "assistant") &&
        Reflect.ownKeys(roles).length === roles.length + 1, "Role result contains fields other than roles");
      check(new Set(roles).size === roles.length, "Role result contains duplicate roles");
    }
    return entries.map(([position, roles]) => [position, [...roles].sort()]).sort(([a], [b]) => Number(a) - Number(b));
  };

  /** @param {string} id */
  async function erase(id) {
    const erased = await uow.run(scope.owner, { pauseLock: true }, tx => memories.erase(tx, scope, id));
    equal(erased, true, "Erase fixture memory");
  }

  return { scope, insert, read, erase };
}

const replacement = "The valve is closed";
const predecessor = "The valve is open";
/** @type {Receipt} */
const addressOnly = { client: "fixture", sessionId: "one", messageId: "turn", role: "user", occurredAtMs: 1 };

/** @param {CaseContext} ctx @param {Scope} scope */
async function correctedReceipt(ctx, scope) {
  const { raw, rawCorrections, fence, uow } =
    /** @type {CaseContext["adapter"] & { rawCorrections?: RawCorrectionStore }} */ (ctx.adapter);
  const readApplied = fence.readVisibleRawApplied?.bind(fence);
  check(raw && rawCorrections && readApplied, "Expected Raw correction storage and delivery");
  const address = { client: "mcp", sessionId: `mcp-save:${crypto.randomUUID()}`, messageId: crypto.randomUUID() };
  const original = "The alder valve is now closed.";
  const corrected = "The cobalt valve is now closed.";
  await uow.run(scope.owner, { pauseLock: true }, async tx => {
    const archived = await raw.archive(tx, { scope, client: address.client, sessionId: address.sessionId,
      eventId: crypto.randomUUID(), payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, role: "user", content: original, occurredAtMs: 1 }]);
    check(archived.archived === 1, "Expected the original Raw turn to be archived");
  });
  const component = await uow.run(scope.owner, { readOnly: true }, tx => rawCorrections.component(tx, scope, address));
  check(component, "Expected a correction component");
  const start = original.indexOf("alder");
  const written = await uow.run(scope.owner, { pauseLock: true }, tx => rawCorrections.write(tx, scope, {
    groupId: crypto.randomUUID(), members: [{ ...component.root, expectedVersion: 0,
      step: { correctionId: crypto.randomUUID(), start, end: start + "alder".length, after: "cobalt",
        createdAtMs: 2, amends: null, state: "active" } }],
  }));
  check(written.status === "written", "Expected the Raw correction to be written");
  /** @type {Receipt} */
  const sourceReceipt = { ...address, role: "user", occurredAtMs: 1, excerpt: corrected };
  return {
    receipt: sourceReceipt,
    async appliedVisible() {
      const [applied] = await uow.run(scope.owner, { readOnly: true }, tx =>
        readApplied(tx, { owner: scope.owner, namespaces: [scope.namespace] }, [address], true));
      check(!applied || applied.text === corrected, "Expected the applied version when Raw is visible");
      return !!applied;
    },
    /** @param {"original" | "corrected"} version */
    async forget(version) {
      const digest = await coreDigest(version === "original" ? original : corrected);
      await ctx.harness.seedFact(scope.owner, { ...scope, actionId: crypto.randomUUID(), origin: "forget",
        kind: "text", mode: "full", text: { digests: [digest] } });
    },
  };
}

/** @param {CaseContext} ctx @param {"address-only" | "corrected Raw"} kind */
export async function judgeWithheldReceipt(ctx, kind) {
  const { scope, insert } = fixture(ctx);
  const adapter = ctx.adapter;
  const { uow, memories, supersession } = adapter;
  check(supersession, "Missing supersession store");
  const previous = await insert(predecessor, [], scope, 0.2);
  const corrected = kind === "corrected Raw" ? await correctedReceipt(ctx, scope) : null;
  const ref = await insert(replacement, [corrected?.receipt ?? addressOnly], scope, 0);
  if (corrected) await corrected.forget("corrected");
  const evidence = await uow.run(scope.owner, { readOnly: true }, tx => memories.get(tx, scope, ref.id));
  check(evidence, "Expected the replacement to be current");
  let called = false;
  const service = createMemoryService({
    storage: { name: "receipt-role-fixture", ...adapter }, clock: assemblyClock(), config: {},
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", contextWindow: 16_384, countTokens: fixtureCount,
      async call(stage) {
        check(stage === "reconcile", "Unexpected model stage");
        called = true;
        return { transitions: [{ replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0],
          statementKind: "lasting_single_value", changeStated: "stated", predecessorRemainder: "none",
          relation: "supersedes", valueChange: "changed", adoption: "explicit" }] };
      },
    },
    embedder: { model: "fixture", dimensions: ctx.embeddingDimensions ?? 2,
      async embed() { throw new Error("Unexpected embedding call"); } },
  });
  check(service.judgeRelations, "Expected the relation judge");
  const verdict = await service.judgeRelations(scope, { id: ref.id, revision: evidence.revision }).then(
    result => result.status, error => {
      if (error?.code !== "invalid_model_output") throw error;
      return error.code;
    });
  check(called === !corrected, "Only address-only evidence reaches the stub judge");
  await uow.run(scope.owner, { readOnly: true }, async tx => {
    const current = await memories.get(tx, scope, previous.id);
    const edge = await supersession.incomingCount(tx, scope, ref.id);
    check(current?.historical === false && edge === 0, "A withheld source cannot retire the predecessor or add an edge");
  });
  check(verdict === (corrected ? "skipped" : "invalid_model_output"), "Withheld evidence cannot authorize supersession");
}

/** @param {CaseContext["adapter"]} adapter @param {Scope} scope @param {number} dimensions
 * @param {NonNullable<MemoryServiceDeps["model"]>["call"]} [judge]
 */
export async function captureReceiptRoleFixture(adapter, scope, dimensions, judge) {
  const inferred = "The east compass now points to the ridge.";
  const older = "The east compass points to the valley.";
  const content = "An amber flag marks the ridge. ".repeat(30).trimEnd();
  const clock = assemblyClock();
  /** @param {number} first @param {number} second */
  function vector(first, second) {
    const values = new Float32Array(dimensions);
    values.set([first, second]);
    return values;
  }
  const service = createMemoryService({
    storage: { name: "receipt-role-fixture", ...adapter }, clock, config: {},
    gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    model: { model: "fixture", contextWindow: 16_384, countTokens: fixtureCount,
      async call(stage, request, options) {
        if (stage === "extract") {
          return { items: [{ content: inferred, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
        }
        check(stage === "reconcile" && judge, "Unexpected model stage");
        return judge(stage, request, options);
      },
    },
    embedder: { model: "fixture", dimensions,
      async embed(texts) { return texts.map(text => text === inferred.toLowerCase() ? vector(1, 0) : vector(0, 1)); } },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
  });
  const { uow, memories } = adapter;
  const textHash = `sha256:${await clock.sha256Hex(older)}`;
  const previous = await uow.run(scope.owner, {}, tx => memories.insert(tx, scope, {
    text: older, textHash, kind: "fact", confidence: 1, source, origin: "explicit",
    embedding: { model: "fixture", vector: vector(0.8, 0.6) },
  }, [], 1));
  const event = { client: "fixture-client", sessionId: crypto.randomUUID(), eventId: crypto.randomUUID() };
  const queued = await service.enqueueCapture(scope, { ...event, messages: [
    { id: crypto.randomUUID(), role: "user", content, occurredAtMs: 2 },
  ] });
  check(queued.status === "accepted", "Expected capture admission");
  const finished = await service.runCapture(scope, event);
  check(finished.status === "done" && finished.result?.memories.length === 1, "Expected one captured memory");
  const [{ id }] = finished.result.memories;
  const captured = await uow.run(scope.owner, { readOnly: true }, tx => memories.get(tx, scope, id));
  check(captured, "Expected the captured memory to be current");
  const evidence = { id, revision: captured.revision };
  const saved = await service.save(scope, content.slice(0, 800), source);
  check(saved.status === "saved", "Expected the explicit prefix save");
  return { service, previous, evidence, inferred,
    async forgetPrefix() {
      const forgotten = await service.forget(scope, saved.item.id, source);
      check(forgotten.status === "forgotten", "Expected the explicit prefix save to be forgotten");
    },
  };
}

/** @type {readonly ConformanceCase[]} */
export const RECEIPT_ROLE_CASES = [
  {
    id: "K-RROLE-1", title: "projects distinct roles and empty roles for explicit saves",
    needs: [],
    async run(ctx) {
      const f = fixture(ctx);
      const user = await f.insert("The bridge opens in the morning", [receipt("user"), receipt("user")]);
      const assistant = await f.insert("The kettle is on the shelf", [receipt("assistant")]);
      const mixed = await f.insert("The route crosses the ridge", [receipt("user"), receipt("assistant")]);
      const explicit = await f.insert("The exhibit is on the third floor", []);
      equal(await f.read([user, assistant, mixed, explicit, { ...mixed }]),
        [[0, ["user"]], [1, ["assistant"]], [2, ["assistant", "user"]], [3, []]], "Role-only batch projection");
    },
  },
  {
    id: "K-RROLE-2", title: "withholds receipt roles after forgetting a shared source or deleting a session",
    needs: ["rawArchive"],
    async run(ctx) {
      const f = fixture(ctx);
      const { raw, uow } = ctx.adapter;
      check(raw, "Missing raw store");
      const user = receipt("user");
      const sharing = await f.insert("The footpath passes a stone arch", [user, receipt("assistant")]);
      const sharer = await f.insert("The arch stands by the road", [user]);
      const deleted = receipt("user");
      const session = await f.insert("The gate is beside the grove", [deleted, receipt("assistant")]);
      equal(await f.read([sharing, session]), [[0, ["assistant", "user"]], [1, ["assistant", "user"]]], "Visible sources before deletion");

      await f.erase(sharer.id);
      await uow.run(ctx.owner, { pauseLock: true }, tx => raw.deleteConversation(tx, f.scope, deleted));
      equal(await f.read([sharing, session]), [[0, ["assistant"]], [1, ["assistant"]]], "Only the unrelated receipt roles remain");
    },
  },
  {
    id: "K-RROLE-3", title: "excludes suppressed and unsafe receipt roles",
    needs: ["rawArchive"],
    requests: { inspect: true },
    async run(ctx) {
      const f = fixture(ctx);
      const { raw, uow } = ctx.adapter;
      check(raw, "Missing raw store");
      const blocked = receipt("user", 12);
      const suppressed = await f.insert("The path ends at the pond", [blocked, receipt("assistant")]);
      await ctx.harness.seedFact(ctx.owner, { ...f.scope, kind: "window", client: blocked.client,
        window: { startMs: 10, endMs: 20 }, origin: "forget", actionId: "role-window" });
      const mismatch = receipt("user");
      const content = "The grove contains three paths";
      await uow.run(ctx.owner, { pauseLock: true }, tx => raw.archive(tx, {
        scope: f.scope, client: mismatch.client, sessionId: mismatch.sessionId,
        eventId: crypto.randomUUID(), payloadDigest: "a".repeat(64),
      }, [{ id: mismatch.messageId, role: "assistant", content, occurredAtMs: mismatch.occurredAtMs }]));
      const unsafe = await f.insert("The longest path enters the grove", [
        { ...mismatch, excerpt: content }, receipt("assistant"),
      ]);
      equal(await f.read([suppressed, unsafe]), [[0, ["assistant"]], [1, ["assistant"]]], "Withheld sources do not contribute roles");
    },
  },
  {
    id: "K-RROLE-4", title: "omits foreign, hidden, forgotten and historical memory refs",
    needs: ["supersession"],
    async run(ctx) {
      const f = fixture(ctx);
      const { uow, supersession } = ctx.adapter;
      check(supersession, "Missing supersession store");
      const foreign = await f.insert("The archive has a reading room", [receipt("user")], { ...f.scope, owner: ctx.otherOwner });
      const other = await f.insert("The lift serves the upper floor", [receipt("user")], ctx.scope("other"));
      const hidden = await f.insert("The gallery closes at dusk", [receipt("user")]);
      const forgotten = await f.insert("The shelves will be repainted", [receipt("user")]);
      const historical = await f.insert("The map uses blue lines", [receipt("user")]);
      const visible = await f.insert("The map uses green lines", [receipt("assistant")]);
      await ctx.harness.seedFact(ctx.owner, { ...f.scope, kind: "identity", memoryId: hidden.id,
        origin: "forget", actionId: "role-identity" });
      await f.erase(forgotten.id);
      await uow.run(ctx.owner, {}, tx => supersession.markHistorical(tx, f.scope, historical.id, 3));
      equal(await f.read([foreign, other, hidden, forgotten, historical, visible, { ...visible }]),
        [[5, ["assistant"]]], "Only the selected current memory contributes a role result");
    },
  },
  {
    id: "K-RROLE-5", title: "withholds a captured role after forgetting the derived excerpt",
    needs: ["rawArchive"],
    requests: { contextRead: true, semanticRetrieval: true },
    async run(ctx) {
      const { scope, read } = fixture(ctx);
      const f = await captureReceiptRoleFixture(ctx.adapter, scope, ctx.embeddingDimensions ?? 2);
      const ref = { type: /** @type {const} */ ("memory"), id: f.evidence.id, namespace: scope.namespace };
      equal(await read([ref]), [[0, ["user"]]], "Control: captured user role is visible before forget");
      await f.forgetPrefix();
      const [[position, roles] = []] = await read([ref]);
      check(position === 0 && Array.isArray(roles) && !roles.includes("user"),
        "Forgetting the derived excerpt must withhold its role");
    },
  },
];

/** @type {readonly ConformanceCase[]} */
export const RECEIPT_ROLE_READ_PATH_CASES = [
  {
    id: "K-RROLE-6", title: "withholds an address-only role with no archived turn",
    needs: ["rawArchive", "contextRead", "contextRawRead"],
    async run(ctx) {
      const { scope, insert, read } = fixture(ctx);
      const { contextRead, memories, uow } =
        /** @type {CaseContext["adapter"] & { contextRead?: ContextReadStore }} */ (ctx.adapter);
      const raw = contextRead?.raw;
      check(contextRead && raw, "Expected memory and Raw Context Read");
      await insert(predecessor, []);
      const ref = await insert(replacement, [addressOnly]);
      const selection = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
      const evidence = () => uow.run(scope.owner, { readOnly: true }, async tx => {
        const memory = await memories.get(tx, scope, ref.id);
        check(memory, "Expected the fixture memory to be current");
        const [item] = await contextRead.evidence(tx, selection, [{ ...ref, scope, revision: memory.revision }], "current");
        return item;
      });
      const hidden = await evidence();
      check(hidden?.type === "memory" && !hidden.receipts.length, "Context Read withholds the address-only source");
      await uow.run(scope.owner, { readOnly: true }, async tx => {
        const { turns } = await raw.search(tx, selection, "valve", { limit: 10, lexicalOnly: true });
        check(!turns.length, "Context Read has no archived turn for the address-only source");
      });
      const [[, withheldRoles]] = await read([ref]);
      await uow.run(scope.owner, {}, tx => memories.touchDuplicate(tx, scope, ref.id, [receipt("user")],
        { confidence: 0.4 }, 3));
      const shown = await evidence();
      check(shown?.type === "memory" && shown.receipts.some(source => source.role === "user"),
        "Control: Context Read shows the excerpted source");
      const [[, controlRoles]] = await read([ref]);
      check(Array.isArray(controlRoles) && controlRoles.length === 1 && controlRoles[0] === "user",
        "Control: the excerpted source contributes a user role");
      check(Array.isArray(withheldRoles) && !withheldRoles.includes("user"),
        "The address-only source must not contribute a user role");
    },
  },
  {
    id: "K-RROLE-7", title: "withholds a role when the applied Raw text is forgotten",
    needs: ["rawArchive", "rawCorrections"],
    async run(ctx) {
      const { scope, insert, read } = fixture(ctx);
      const f = await correctedReceipt(ctx, scope);
      await insert(predecessor, []);
      const ref = await insert(replacement, [f.receipt]);
      const roles = async () => (await read([ref]))[0]?.[1];
      const visible = await roles();
      check(await f.appliedVisible() && Array.isArray(visible) && visible.length === 1 && visible[0] === "user",
        "Control: the applied Raw source contributes a user role before forget");
      await f.forget("corrected");
      check(!await f.appliedVisible(), "The Raw reader withholds the forgotten applied version");
      const hidden = await roles();
      check(hidden === undefined, "The forgotten applied Raw source must not contribute a user role");

      const other = { ...scope, owner: ctx.otherOwner };
      const original = await correctedReceipt(ctx, other);
      check(await original.appliedVisible(), "Control: the second applied Raw source is visible before forget");
      await original.forget("original");
      check(!await original.appliedVisible(), "Control: forgetting only the original also withholds its applied version");
    },
  },
];
