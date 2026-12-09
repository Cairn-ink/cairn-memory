import assert from "node:assert/strict";
import test from "node:test";
import { createLocalProvider } from "../../../packaging/core-local/local-provider.mjs";
import { recallModel } from "../../../packaging/core-local/provider-config.mjs";
import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { regroupTopics } from "../src/topics/index.mjs";
import { bindTopicRegroupProposal, planTopicRegroup } from "../src/topics/regroup-plan.mjs";

const topic = (id, title, parentIds = [], members = 1) => ({ id, title, parentIds, members, titleSources: [] });
const scope = { owner: "owner", namespace: null };

function fixture(topics, islands = []) {
  let view = { indexRevision: 1, topics, islands };
  let nextId = 0;
  const snapshot = () => view;
  const replace = patch => { view = { ...view, ...patch }; };
  const options = {
    scope, memories: {},
    uow: { async run(_owner, _options, action) { return action({}); } },
    placement: { async regroupSnapshot() { return view; }, async applyRegroup(_tx, _scope, revision, proposal) {
      assert.equal(revision, view.indexRevision);
      const plan = planTopicRegroup(view, proposal, () => "new-island-" + nextId++);
      const parents = new Map(plan.assignments.map(({ id, parentIds }) => [id, parentIds]));
      const names = new Map(view.islands.map(({ id, title }) => [id, title]));
      for (const { id, title } of plan.titles) names.set(id, title);
      for (const id of plan.deleted) names.delete(id);
      const topics = view.topics.map(row => ({ ...row, parentIds: parents.get(row.id) ?? row.parentIds }));
      const islands = Array.from(names, ([id, title]) => ({
        id, title, topicIds: topics.filter(({ parentIds }) => parentIds.includes(id)).map(row => row.id),
      }));
      replace({ topics, islands, indexRevision: revision + Number(Object.values(plan.counts).some(Boolean)) });
      return plan.counts;
    } },
    gate: { async assertOpen() {} },
  };
  return { snapshot, replace, run: (model, newTopicIds) => regroupTopics({ ...options, model, newTopicIds }) };
}

function protectedMap(size, newTopics) {
  const islands = Array.from({ length: size }, (_, i) => ({ id: "island-" + i, title: "Region " + i,
    topicIds: ["visible-" + i, "hidden-" + i] }));
  const topics = islands.flatMap(({ id, topicIds: [visible, hidden] }) => [
    topic(visible, visible, [id]), topic(hidden, null, [id]),
  ]);
  for (let i = 0; i < newTopics; i++) topics.push(topic("fresh-" + i, "New topic " + i));
  const legacyParents = islands.slice(0, 4).map(row => row.id);
  topics.push(topic("legacy", null, legacyParents));
  for (const island of islands.slice(0, 4)) island.topicIds.push("legacy");
  return { islands, topics, legacyParents };
}

const logicalModel = respond => ({ contextWindow: 8192, countTokens: text => Math.ceil(text.length / 4), call: respond });
function reply(input, schema) {
  const { topics, islands } = input;
  if (schema.properties.assignments) {
    const compact = Object.hasOwn(schema.properties.assignments.items.properties, "t");
    return { assignments: topics.map(({ id }) => compact ? { t: id, p: [islands[0].id] } : { topicId: id, islandIds: [islands[0].id] }) };
  }
  const row = { keepId: null, title: "Common subjects", topicIds: topics.map(row => row.id), nameFrom: [topics[0].id] };
  return { islands: [Object.hasOwn(schema.properties.islands.items.properties, "i") ?
    { i: row.keepId, n: row.title, t: row.topicIds, h: row.nameFrom } : row] };
}

test("nine legacy islands restrict regrouping of visible anchors and settle", async () => {
  const { islands, topics, legacyParents } = protectedMap(9, 0);
  const store = fixture(topics, islands);
  let calls = 0;
  const model = logicalModel(async (_stage, { input, schema }) => {
    calls++;
    assert.ok(schema.properties.islands, "Overflow triggers full, which may move legacy visible edges");
    const row = input.islands.slice(0, 8).map(({ id, title, topicIds }, index) => ({
      i: id, n: title, t: index === 0 ? [...topicIds, ...input.islands[8].topicIds] : topicIds, h: topicIds.slice(0, 1),
    }));
    return { islands: row };
  });
  const first = await store.run(model);
  const firstCalls = calls;
  const second = await store.run(model);
  const after = store.snapshot();
  assert.equal(first.status, "applied");
  assert.equal(second.status, "idle");
  assert.ok(firstCalls <= 1 && calls - firstCalls <= 1);
  assert.equal(new Set(after.topics.filter(row => row.title !== null).flatMap(row => row.parentIds)).size, 8);
  assert.deepEqual(after.topics.find(row => row.id === "legacy").parentIds, legacyParents);
  assert.equal(after.islands.length, 9);
});

test("eight protected islands accept nine new topics in one join and settle", async () => {
  const { islands, topics } = protectedMap(8, 9);
  const store = fixture(topics, islands);
  const schemas = [];
  const model = logicalModel(async (_stage, { input, schema }) => {
    schemas.push(Object.keys(schema.properties));
    return reply(input, schema);
  });
  const first = await store.run(model, topics.filter(({ parentIds }) => !parentIds.length).map(({ id }) => id));
  const firstCalls = schemas.length;
  const second = await store.run(model);
  assert.equal(first.status, "applied");
  assert.equal(second.status, "idle");
  assert.ok(firstCalls <= 1 && schemas.length - firstCalls <= 1);
  assert.deepEqual(schemas, [["assignments", "newIsland"]]);
  assert.ok(store.snapshot().topics.every(row => row.parentIds.length));
});

test("apply repairs island and parent overflow with exact coverage", () => {
  const topics = Array.from({ length: 9 }, (_, index) => topic("t" + index, "Topic " + index));
  const view = { indexRevision: 1, topics, islands: [] };
  const islands = topics.map(({ id, title }, index) => ({
    keepId: null, title, topicIds: index > 0 && index < 4 ? ["t0", id] : [id], nameFrom: [id],
  }));
  let id = 0;
  const plan = planTopicRegroup(view, bindTopicRegroupProposal(view, { mode: "full", islands }), () => "new-island-" + id++);
  assert.equal(plan.titles.length, 8);
  assert.equal(plan.assignments.length, topics.length);
  assert.equal(plan.assignments.find(row => row.id === "t0").parentIds.length, 3);
  assert.ok(plan.assignments.every(row => row.parentIds.length && row.parentIds.length <= 3));
});

function localTokens(t) {
  const encoding = tokenizer.get_encoding("o200k_base");
  t.after(() => encoding.free());
  return text => encoding.encode(text, [], []).length;
}

test("a large map bootstraps and joins within both provider envelopes", async t => {
  const countTokens = localTokens(t);
  const subject = "Field notes for gardens libraries workshops coastlines and mountain paths".split(" ");
  const topics = Array.from({ length: 300 }, (_, i) => topic("topic-" + i,
    subject.slice(0, 3 + i % 7).join(" ") + " " + i, [], i + 1));
  const store = fixture(topics);
  const ticks = [];
  let call;
  const { model } = createLocalProvider({ owner: scope.owner, key: "stub", countTokens, async authorize() {},
    async request(url, { body }) {
      const wire = JSON.parse(body);
      const inputTokens = countTokens(body);
      if (url.endsWith("/input_tokens")) {
        call = { inputTokens, requestBytes: Buffer.byteLength(body) };
        ticks.push(call);
        return Response.json({ object: "response.input_tokens", input_tokens: inputTokens });
      }
      const input = JSON.parse(wire.input[0].content[0].text);
      const schema = wire.text.format.schema;
      const output = JSON.stringify(reply(input, schema));
      Object.assign(call, { topics: input.topics.length, reserve: wire.max_output_tokens,
        outputTokens: countTokens(output), outputBytes: Buffer.byteLength(output), largest: input.topics[0].members });
      assert.ok(call.inputTokens <= 6000 && call.inputTokens + call.reserve <= 8192);
      return Response.json({ object: "response", model: recallModel, status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: output }] }] });
    },
  });
  const hostedWindow = { ...model, contextWindow: 8192 };
  const result = await store.run(hostedWindow);
  assert.equal(result.status, "applied", result.error?.code);
  assert.ok(ticks.length > 1 && ticks.length <= topics.length);
  assert.equal(ticks.reduce((sum, { topics }) => sum + topics, 0), topics.length);
  assert.equal(store.snapshot().topics.filter(row => !row.parentIds.length).length, 0);
  assert.equal(ticks[0].largest, topics.length);
  const calls = ticks.length;
  for (let tick = 0; tick < 3; tick++) assert.equal((await store.run(hostedWindow)).status, "idle");
  assert.equal(ticks.length, calls);
  t.diagnostic(JSON.stringify(ticks));
});
