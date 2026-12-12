import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { JUDGE_MEMORY_RELATIONS_PROMPT } from "../src/relations/generated/prompt.mjs";
import { RELATION_JUDGE_MAX_DISTANCE } from "../src/service/relations-judge.mjs";
import { createMemoryService } from "@cairn-ink/core/service";

// Core's standalone test job installs Core alone.
const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

for (const [title, rule] of [
  ["an open task ends when the same task is done, cancelled, dropped or no longer needed",
    "An open task ends when the evidence says that the same task is done, cancelled, dropped or no longer needed; that states the change and supersedes the open task."],
  ["an explicit withdrawal supersedes the earlier liking of the same thing",
    'An explicit withdrawal of one particular liking or habit, such as "used to love X", "no longer into X" or "doesn\'t eat X anymore", states the change and supersedes the earlier liking of that same X; liking another thing stays compatible.'],
  ["a withdrawal is a change rather than historical context",
    '"Used to" or "no longer" about the candidate\'s own current value states a change, not history.'],
]) {
  test(`the relation prompt says ${title}`, () => {
    assert.ok(JUDGE_MEMORY_RELATIONS_PROMPT.replace(/\s+/gu, " ").includes(rule));
  });
}

test("the relation judge's maximum distance is 0.55", () => {
  assert.equal(RELATION_JUDGE_MAX_DISTANCE, 0.55);
});

for (const distance of [0.50, 0.55]) {
  test(`relation judge sends a candidate at ${distance.toFixed(2)} and excludes one at 0.56`, async () => {
    const scope = { owner: "owner", namespace: null };
    const source = { kind: "mcp", client: null, sessionId: null };
    const sha256Hex = text => createHash("sha256").update(text).digest("hex");
    const adapter = createMemoryAdapter({
      capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true },
    });
    const { memories, uow, vector } = adapter;
    const model = "test";
    const query = new Float32Array([1, 0]);
    const distances = new Map();
    const calls = [];
    const service = createMemoryService({
      storage: { ...adapter, vector: {
        async vector(tx, selection, query, model, depth) {
          const result = await vector.vector(tx, selection, query, model, depth);
          // Supply exact distances at the port boundary to avoid Float32 rounding.
          return { ...result, rows: result.rows.map(row => ({
            ...row, distance: distances.get(row.ref.id) ?? row.distance,
          })) };
        },
      } },
      clock: {
        nowMs: () => 1, monotonicMs: () => 0,
        async sha256Hex(text) { return sha256Hex(text); },
        async hmacHex() { assert.fail("unexpected HMAC in a keyless test"); },
      },
      gate: { async assertOpen() {} },
      model: {
        model, contextWindow: 8192, countTokens: () => 1,
        async call(_stage, { input }) {
          calls.push(input.candidates.map(({ content }) => content));
          return { transitions: [] };
        },
      },
      embedder: {
        model, dimensions: query.length,
        async embed() { assert.fail("expected the stored embedding to be reused"); },
      },
      tokens: { countTokens: () => 1 },
      config: {},
    });

    async function insert(text, distance) {
      const { id, revision } = await uow.run(scope.owner, {}, tx => memories.insert(tx, scope, {
        kind: "fact", origin: "explicit", text, textHash: `sha256:${sha256Hex(text)}`, confidence: 1, source,
        embedding: { model, vector: query },
      }, [], 1));
      distances.set(id, distance);
      return { id, revision };
    }

    const current = await insert("Current route", 0);
    await insert("Earlier route", distance);
    await insert("Distant route", 0.56);
    await service.judgeRelations(scope, current);
    assert.deepEqual(calls, [["Earlier route"]]);
  });
}
