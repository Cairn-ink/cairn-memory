import { check, equal, row } from "./support.mjs";

/** @import { ItemRef, Receipt, Role, Scope } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

/** @param {Role} role @param {number} [occurredAtMs] @returns {Receipt} */
function receipt(role, occurredAtMs = 1) {
  return { client: "fixture-client", sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), role, occurredAtMs };
}

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const { receiptRoles, uow, memories } = ctx.adapter;
  check(receiptRoles, "Missing receipt role port");
  const scope = ctx.scope(null);
  const selection = { owner: ctx.owner, namespaces: [scope.namespace] };

  /** @param {string} text @param {readonly Receipt[]} receipts @param {Scope} [target] */
  async function insert(text, receipts, target = scope) {
    const data = await row(ctx, text);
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
];
