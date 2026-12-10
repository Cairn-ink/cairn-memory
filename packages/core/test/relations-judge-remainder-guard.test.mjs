import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { JUDGE_MEMORY_RELATIONS_PROMPT } from "../src/relations/generated/prompt.mjs";
import { judgeMemoryRelations, validateRelationVerdicts } from "../src/relations/judge.mjs";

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

const evidence = { candidateCount: 1, sourceIndices: [0], messages: [{ role: "user" }] };
const transition = (predecessorRemainder, relation = "supersedes") => ({
  replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0],
  statementKind: "lasting_single_value", changeStated: "stated",
  predecessorRemainder, relation, valueChange: "changed", adoption: "explicit",
});
const validate = entry => validateRelationVerdicts({ transitions: [entry] }, evidence);
const supersedes = [{ predecessorIndex: 0, relation: "supersedes" }];

test("supersedes retires only a candidate with no remaining content", () => {
  assert.deepEqual(validate(transition("other_content_holds")), []);
  assert.deepEqual(validate(transition("none")), supersedes);
});

test("contradicts is kept when other content holds", () => {
  assert.deepEqual(validate(transition("other_content_holds", "contradicts")),
    [{ predecessorIndex: 0, relation: "contradicts" }]);
});

test("validation rejects missing and unknown predecessorRemainder values", () => {
  const missing = transition("none");
  delete missing.predecessorRemainder;
  assert.throws(() => validate(transition("unknown")), { code: "invalid_model_output" });
  assert.throws(() => validate(missing), { code: "invalid_model_output" });
});

test("the strict schema requires the ordered predecessorRemainder enum", async () => {
  const requests = [];
  const model = {
    model: "test", contextWindow: 8192, countTokens: () => 1,
    async call(_stage, request) {
      requests.push(request);
      return { transitions: [] };
    },
  };
  await judgeMemoryRelations(model, { text: "Switched to oat milk", kind: "fact" },
    [{ text: "My usual milk is soy", kind: "fact" }], {});
  assert.equal(requests.length, 1);
  const { properties, required } = requests[0].schema.properties.transitions.items;
  const ordered = ["changeStated", "predecessorRemainder", "relation"];
  const at = Object.keys(properties).indexOf("changeStated");
  assert.deepEqual(Object.keys(properties).slice(at, at + ordered.length), ordered);
  assert.ok(required.includes("predecessorRemainder"));
  assert.deepEqual(properties.predecessorRemainder,
    { type: "string", enum: ["none", "other_content_holds"] });
});

test("the generated prompt protects remaining content and gives a valid nine-field example", () => {
  const prompt = JUDGE_MEMORY_RELATIONS_PROMPT.replace(/\s+/gu, " ");
  for (const rule of [
    "it is allowed only when nothing else in the candidate still holds",
    "other_content_holds when any other part of the candidate stays true, such as another member left on a list after one member is removed",
    "or the edits and contents of a document after a statement that the work on that document, or all updates, is done",
    "A supersedes verdict MUST have statementKind lasting_single_value, changeStated stated and predecessorRemainder none.",
    "Every entry requires all nine fields.",
  ]) {
    assert.ok(prompt.includes(rule), rule);
  }
  const [, example] = /Return only (\{.*?\})\. Every entry/u.exec(prompt);
  const output = JSON.parse(example);
  assert.equal(Object.keys(output.transitions[0]).length, 9);
  assert.deepEqual(validateRelationVerdicts(output, evidence), supersedes);
});

test("the service keeps the team memory current only when the model reports remaining content", async () => {
  const scope = { owner: "owner", namespace: null };
  const source = { kind: "mcp", client: null, sessionId: null };
  const previousText = "The team list includes Member A, the project lead, and Member B, the reviewer.";
  const currentText = "Remove Member B from the team list.";
  const model = "test";
  const query = new Float32Array([1, 0]);
  const sha256Hex = text => createHash("sha256").update(text).digest("hex");

  for (const predecessorRemainder of ["other_content_holds", "none"]) {
    const adapter = createMemoryAdapter({
      capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true },
    });
    const { uow, memories } = adapter;
    let calls = 0;
    const service = createMemoryService({
      storage: adapter,
      clock: {
        nowMs: () => 3, monotonicMs: () => 0,
        async sha256Hex(text) { return sha256Hex(text); },
        async hmacHex() { assert.fail("unexpected HMAC in a keyless test"); },
      },
      gate: { async assertOpen() {} },
      model: {
        model, contextWindow: 8192, countTokens: () => 1,
        async call(_stage, { input }) {
          calls++;
          assert.equal(input.messages[0].content, currentText);
          assert.deepEqual(input.candidates.map(({ content }) => content), [previousText]);
          return { transitions: [transition(predecessorRemainder)] };
        },
      },
      embedder: {
        model, dimensions: query.length,
        async embed() { assert.fail("expected the stored embedding to be reused"); },
      },
      tokens: { countTokens: () => 1 },
      config: {},
    });
    const insert = (text, vector, at) => uow.run(scope.owner, {}, tx => memories.insert(tx, scope, {
      kind: "fact", origin: "explicit", text, textHash: `sha256:${sha256Hex(text)}`, confidence: 1, source,
      embedding: { model, vector },
    }, [], at));
    const previous = await insert(previousText, new Float32Array([0.8, 0.6]), 1);
    const { id, revision } = await insert(currentText, query, 2);
    const result = await service.judgeRelations(scope, { id, revision });
    const retired = predecessorRemainder === "none";
    assert.equal(calls, 1);
    assert.equal(result.status, "judged");
    assert.deepEqual(result.superseded, retired ? [previous.id] : []);
    const read = await service.read(scope, { type: "memory", id: previous.id });
    assert.equal(read.status, "found");
    assert.equal(read.item.historical, retired);
  }
});
