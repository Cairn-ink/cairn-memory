import assert from "node:assert/strict";
import { test } from "node:test";
import { JUDGE_MEMORY_RELATIONS_PROMPT } from "../src/relations/generated/prompt.mjs";
import { judgeMemoryRelations, validateRelationVerdicts } from "../src/relations/judge.mjs";

const nonlastingKinds = ["dated_record", "collection_member", "added_detail", "other"];
const statementKinds = ["lasting_single_value", ...nonlastingKinds];
const changeStates = ["stated", "not_stated"];
const evidence = {
  candidateCount: 2,
  sourceIndices: [0, 1],
  messages: [{ role: "user" }, { role: "assistant" }],
};
const transition = (overrides = {}) => ({
  replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0],
  statementKind: "lasting_single_value", changeStated: "stated", predecessorRemainder: "none",
  relation: "supersedes", valueChange: "changed", adoption: "explicit", ...overrides,
});
const validate = (...transitions) => validateRelationVerdicts({ transitions }, evidence);

test("supersedes keeps a lasting single-valued claim with a stated change", () => {
  assert.deepEqual(validate(transition()), [{ predecessorIndex: 0, relation: "supersedes" }]);
});

test("supersedes abstains when the change is not stated", () => {
  assert.deepEqual(validate(transition({ changeStated: "not_stated" })), []);
});

for (const statementKind of nonlastingKinds) {
  test(`supersedes abstains for ${statementKind}`, () => {
    assert.deepEqual(validate(transition({ statementKind })), []);
  });
  test(`contradicts abstains for ${statementKind}`, () => {
    assert.deepEqual(validate(transition({ statementKind, relation: "contradicts" })), []);
  });
}

for (const changeStated of changeStates) {
  test(`contradicts keeps a lasting single-valued claim with change ${changeStated}`, () => {
    assert.deepEqual(validate(transition({ relation: "contradicts", changeStated })),
      [{ predecessorIndex: 0, relation: "contradicts" }]);
  });
}

for (const relation of ["reaffirms", "historical_context", "compatible", "unresolved"]) {
  for (const statementKind of statementKinds) {
    test(`${relation} yields no verdict for ${statementKind}`, () => {
      assert.deepEqual(validate(transition({ relation, statementKind })), []);
    });
  }
}

test("an abstention leaves other predecessors' verdicts intact", () => {
  assert.deepEqual(validate(
    transition({ statementKind: "dated_record" }),
    transition({ predecessorIndex: 1 }),
  ), [{ predecessorIndex: 1, relation: "supersedes" }]);
});

for (const field of ["statementKind", "changeStated"]) {
  test(`validation rejects a missing ${field}`, () => {
    const incomplete = transition();
    delete incomplete[field];
    assert.throws(() => validate(incomplete), { code: "invalid_model_output" });
  });
  test(`validation rejects an unknown ${field}`, () => {
    assert.throws(() => validate(transition({ [field]: "unknown" })), { code: "invalid_model_output" });
  });
  test(`validation rejects a non-string ${field}`, () => {
    assert.throws(() => validate(transition({ [field]: 0 })), { code: "invalid_model_output" });
  });
}

test("an abstention still occupies its predecessor", () => {
  assert.throws(() => validate(transition({ statementKind: "dated_record" }), transition()),
    { code: "invalid_model_output" });
});

for (const [title, overrides] of [
  ["supersedes without changed value", { valueChange: "unknown" }],
  ["supersedes without explicit adoption", { adoption: "not_adopted" }],
  ["supersedes without user evidence", { evidenceIndices: [1] }],
  ["contradicts with unchanged value", { relation: "contradicts", valueChange: "unchanged" }],
]) {
  test(`validation rejects ${title} even for a dated record`, () => {
    assert.throws(() => validate(transition({ statementKind: "dated_record", ...overrides })),
      { code: "invalid_model_output" });
  });
}

test("the model request requires eight ordered transition fields", async () => {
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
  const [request] = requests;
  const { properties, required, additionalProperties } = request.schema.properties.transitions.items;
  const orderedFields = [
    "replacementIndex", "predecessorIndex", "evidenceIndices", "statementKind", "changeStated", "predecessorRemainder",
    "relation", "valueChange", "adoption",
  ];
  assert.deepEqual(Object.keys(properties), orderedFields);
  assert.deepEqual(required, orderedFields);
  assert.deepEqual(properties.statementKind, { type: "string", enum: statementKinds });
  assert.deepEqual(properties.changeStated, { type: "string", enum: changeStates });
  assert.equal(additionalProperties, false);
  assert.equal(request.system, JUDGE_MEMORY_RELATIONS_PROMPT);
});
