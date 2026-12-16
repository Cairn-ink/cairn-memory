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
    let cached;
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
      return { ...api, async fetchEvidence(set, args) {
        if (fault === "cursor" && args.cursor && issuers.has(args.cursor)) set = issuers.get(args.cursor);
        const value = await api.fetchEvidence(set, args);
        if (value.page?.nextCursor) issuers.set(value.page.nextCursor, set);
        return value;
      } };
    } };
  } };
}

for (const [fault, seq, path] of [["owner", "1AB", "identical"], ["namespace", "2XY", "identical"],
  ["cache", "1AB", "get"], ["cursor", "3AB", "router.continuation"]]) {
  test("detects " + fault + " fault", async t => {
    const rows = await runScopes(mutant(fault), [[seq, "text"]]);
    const caught = rows.filter(row => row.status === "fails");
    t.diagnostic("fault " + fault + " " + seq + " text " + caught.map(row => row.path));
    assert.ok(caught.some(row => row.path === path));
  });
}
