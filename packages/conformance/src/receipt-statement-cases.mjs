import { check, equal, row } from "./support.mjs";

/** @import { ItemRef, Receipt, Role } from "@cairn-ink/core/ports" */
/** @import { CaseContext, ConformanceCase } from "./index.d.mts" */

/** @param {Role} role @param {number | null} occurredAtMs @param {string} messageId */
function receipt(role, occurredAtMs, messageId) {
  return { client: "fixture-client", sessionId: "statement-source", messageId, role, occurredAtMs,
    excerpt: "The trail reaches the lookout." };
}

/** @param {CaseContext} ctx */
function fixture(ctx) {
  const { receiptRoles, uow, memories } = ctx.adapter;
  check(receiptRoles, "Missing receipt role port");
  check(typeof receiptRoles.statements === "function", "Missing receipt statement port");
  const scope = ctx.scope(null);
  const selection = { owner: ctx.owner, namespaces: [scope.namespace] };

  /** @param {string} text @param {readonly Receipt[]} receipts @param {typeof scope} [target] */
  async function insert(text, receipts, target = scope) {
    const data = await row(ctx, text);
    if (receipts.length) data.origin = "inferred";
    const { id } = await uow.run(target.owner, {}, tx => memories.insert(tx, target, data, receipts, 50));
    return { type: /** @type {const} */ ("memory"), id, namespace: target.namespace };
  }

  /** @param {readonly ItemRef[]} refs */
  const read = refs =>
    uow.run(scope.owner, { readOnly: true }, async tx => {
      const result = await receiptRoles.statements(tx, selection, refs);
      const roles = await receiptRoles.roles(tx, selection, refs);
      check(result instanceof Map, "Expected statements keyed by input position");
      check(result.size === roles.size, "Statement and role positions differ");
      for (const [position, statement] of result) {
        check(statement && Reflect.ownKeys(statement).length === 2 &&
          Object.hasOwn(statement, "roles") && Object.hasOwn(statement, "latestAtMs"),
        "Statement projection includes unexpected fields");
        check(Array.isArray(statement.roles) &&
          Reflect.ownKeys(statement.roles).length === statement.roles.length + 1 &&
          statement.roles.every((/** @type {unknown} */ role) => role === "user" || role === "assistant"),
          "Invalid statement roles");
        check(statement.latestAtMs === null || Number.isFinite(statement.latestAtMs), "Invalid statement time");
        equal(statement.roles, roles.get(position), "Statement roles differ");
      }
      return [...result].map(([position, { latestAtMs }]) => [position, latestAtMs]);
    });

  /** @param {ItemRef} ref */
  async function erase(ref) {
    equal(await uow.run(ctx.owner, { pauseLock: true }, tx => memories.erase(tx, scope, ref.id)),
      true, "Erase fixture memory");
  }

  return { scope, insert, read, erase };
}

/** @type {readonly ConformanceCase[]} */
export const RECEIPT_STATEMENT_CASES = [
  {
    id: "K-RSTMT-1", title: "projects roles and the latest visible receipt time",
    needs: [],
    async run(ctx) {
      const f = fixture(ctx);
      const mixed = await f.insert("The bridge crosses at the bend.", [
        receipt("assistant", 3, "a"), receipt("user", 5, "b"), receipt("assistant", 12, "c"), receipt("user", 7, "d"),
      ]);
      const untimed = await f.insert("The gate is painted blue.", [receipt("user", null, "e")]);
      const explicit = await f.insert("The route ends at the pond.", []);
      equal(await f.read([mixed, untimed, explicit, { ...mixed }]), [[0, 12], [1, null], [2, null]],
        "Latest receipt time and duplicate positions");
    },
  },
  {
    id: "K-RSTMT-2", title: "excludes later receipts after suppression and forgetting",
    needs: ["rawArchive"],
    requests: { inspect: true },
    async run(ctx) {
      const f = fixture(ctx);
      const shared = receipt("user", 12, "b");
      const suppressed = receipt("user", 22, "c");
      const target = await f.insert("The path crosses the meadow.", [receipt("assistant", 3, "a"), shared, suppressed]);
      const sharer = await f.insert("The meadow lies beyond the gate.", [shared]);
      equal(await f.read([target]), [[0, 22]], "Latest visible time before suppression");
      await ctx.harness.seedFact(ctx.owner, { ...f.scope, kind: "window", client: suppressed.client,
        window: { startMs: 20, endMs: 25 }, origin: "forget", actionId: "statement-window" });
      equal(await f.read([target]), [[0, 12]], "Suppressed receipt time must be ignored");
      await f.erase(sharer);
      equal(await f.read([target]), [[0, 3]], "Forgotten shared receipt time must be ignored");
    },
  },
  {
    id: "K-RSTMT-3", title: "omits noncurrent and out-of-scope refs like the role port",
    needs: ["supersession"],
    async run(ctx) {
      const f = fixture(ctx);
      const { uow, supersession } = ctx.adapter;
      check(supersession, "Missing supersession store");
      const foreign = await f.insert("The archive has a reading room.", [], { ...f.scope, owner: ctx.otherOwner });
      const other = await f.insert("The lift serves the upper floor.", [], ctx.scope("other"));
      const hidden = await f.insert("The gallery closes at dusk.", []);
      const forgotten = await f.insert("The shelves will be repainted.", []);
      const historical = await f.insert("The map uses blue lines.", []);
      const visible = await f.insert("The map uses green lines.", [receipt("assistant", 3, "a")]);
      await ctx.harness.seedFact(ctx.owner, { ...f.scope, kind: "identity", memoryId: hidden.id,
        origin: "forget", actionId: "statement-identity" });
      await f.erase(forgotten);
      await uow.run(ctx.owner, {}, tx => supersession.markHistorical(tx, f.scope, historical.id, 51));
      equal(await f.read([foreign, other, hidden, forgotten, historical, visible, { ...visible }]), [[5, 3]],
        "Only selected current memory positions contribute statements");
    },
  },
];
