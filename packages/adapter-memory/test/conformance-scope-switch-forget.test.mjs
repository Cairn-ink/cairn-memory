import assert from "node:assert/strict";
import { createMemoryAdapter } from "../src/index.mjs";
import { test } from "node:test";
import { flags, verifyScopes, runScopes } from "@cairn-ink/conformance/scope-switch-forget";
const env = { name: "memory", async open() {
  return { storage: createMemoryAdapter({ capabilities: flags }), async close() {} };
} };
test("memory scope switches", t => verifyScopes(t, env));

function mutant(fault) {
  return { name: "memory", async open({ A, B }) {
    const db = createMemoryAdapter({ capabilities: flags });
    const rows = [];
    let cached, forgotten, near, receiptId;
    const storage = { ...db, memories: { ...db.memories,
      async insert(tx, scope, input, ...args) {
        const row = await db.memories.insert(tx, scope, input, ...args);
        rows.push({ scope, id: row.id, hash: input.textHash });
        return row;
      },
      async erase(tx, scope, id) {
        const target = rows.find(row => row.id === id);
        for (const row of rows) {
          if (row.hash !== target.hash || row.id === id) continue;
          if (fault === "owner" && scope.namespace === row.scope.namespace) {
            await db.uow.run(row.scope.owner, { pauseLock: true }, other => db.memories.erase(other, row.scope, row.id));
          }
          if (fault === "namespace" && scope.owner === row.scope.owner) await db.memories.erase(tx, row.scope, row.id);
        }
        return db.memories.erase(tx, scope, id);
      },
      async get(tx, scope, id) {
        const row = await db.memories.get(tx, scope, id);
        if (fault === "cache" && tx.readOnly && scope.namespace === null) {
          if (scope.owner === A) cached = row;
          if (scope.owner === B && cached) return cached;
        }
        return row;
      },
    } };
    return { storage, async close() {}, wrap(api) {
      const issuers = new Map();
      const survivor = scope => forgotten && scope.owner === A && scope.namespace === null;
      return { ...api,
        async forget(...args) {
          const value = await api.forget(...args);
          forgotten = true;
          return value;
        },
        async read(scope, ref) {
          const value = await api.read(scope, ref);
          if (!forgotten && scope.owner === A && scope.namespace === null) receiptId = value.receipts[0].messageId;
          return value;
        },
        async listRawMessages(scope, page) {
          const value = structuredClone(await api.listRawMessages(scope, page));
          if (fault === "near leak" && scope.owner === B && scope.namespace === null) {
            if (!forgotten) near = value.items.find(r => r.content.includes("silver"));
            else value.items.push(near);
          }
          if (survivor(scope)) {
            if (fault === "Raw body") value.items.find(r => r.content.includes("register")).content = "";
            if (fault === "Raw receipt") value.items = value.items.filter(r => r.messageId !== receiptId);
            if (fault === "Raw variant") value.items = value.items.filter(r => !r.content.includes("silver"));
          }
          return value;
        },
        async exportMemories(scope, page) {
          const value = await api.exportMemories(scope, page);
          if (survivor(scope) && fault === "memory variant")
            return { ...value, items: value.items.filter(r => !r.text.includes("silver")) };
          return value;
        },
        async readContext(set, args) {
          const value = structuredClone(await api.readContext(set, args));
          if (forgotten && set.owner === A && set.namespaces[0] === null && !args.raw) {
            const { items } = value.assembly;
            if (fault === "excerpt") items.find(i => i.excerpt).body = "altered";
            if (fault === "compact") value.assembly.items = items.filter(i => !i.body.includes("ivory"));
          }
          return value;
        },
        async fetchEvidence(set, args) {
          if (fault === "cursor" && args.cursor && issuers.has(args.cursor)) set = issuers.get(args.cursor);
          const value = structuredClone(await api.fetchEvidence(set, args));
          if (fault === "snapshot" && forgotten && args.snapshot && set.owner === A && set.namespaces[0] === null)
            value.items.find(i => i.text?.includes("ivory")).text = "";
          if (value.page?.nextCursor) issuers.set(value.page.nextCursor, set);
          return value;
        } };
    } };
  } };
}

for (const [fault, seq, path, kind = "text"] of [["owner", "1AB", "identical"], ["namespace", "2XY", "identical"],
  ["cache", "1AB", "get"], ["cursor", "3AB", "router.continuation"],
  ["near leak", "1AB", "rawList", "session"], ["near leak", "1AB", "rawList", "window"],
  ["snapshot", "1AB", "snapshot"], ["Raw body", "1AB", "rawList"], ["Raw receipt", "1AB", "rawList"],
  ["Raw variant", "1AB", "rawList"], ["memory variant", "1AB", "list"],
  ["excerpt", "1AB", "context"], ["compact", "1AB", "context"]]) {
  test("detects " + fault + " fault " + kind, async t => {
    const rows = await runScopes(mutant(fault), [[seq, kind]]);
    const caught = rows.filter(row => row.status === "fails");
    t.diagnostic("fault " + fault + " " + seq + " " + kind + " " + caught.map(row => row.path));
    assert.ok(caught.some(row => row.path === path));
  });
}
