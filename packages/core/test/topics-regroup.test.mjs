import assert from "node:assert/strict";
import test from "node:test";
import { bindTopicRegroupProposal, planTopicRegroup, regroupMode, validateRegroupProposal } from "../src/topics/regroup-plan.mjs";
import { regroupNameLanguage } from "../src/topics/regroup.mjs";

const topic = (id, parentIds = [], title = id, members = 1) => ({ id, title, parentIds, members, titleSources: [] });
const island = (id, topicIds = [], title = id) => ({ id, title, topicIds });
const snapshot = (topics, islands = []) => ({ topics, islands, indexRevision: 7 });
const group = (topicIds, overrides) => ({
  keepId: null, title: "Region", topicIds, nameFrom: topicIds.slice(0, 1), ...overrides,
});

test("regroup mode uses eligible topic counts and reparable island titles", () => {
  assert.equal(regroupMode(snapshot([topic("a"), topic("b", [], null), topic("c", [], "Empty", 0)])), "idle");
  assert.equal(regroupMode(snapshot([topic("a"), topic("b")])), "full");
  const islands = [island("i", ["a"])];
  assert.equal(regroupMode(snapshot([topic("a", ["i"])], islands)), "idle");
  const unparented = Array.from({ length: 9 }, (_, index) => topic("unparented-" + index));
  const waiting = snapshot([topic("a", ["i"]), ...unparented, topic("hidden", [], null)], islands);
  assert.equal(regroupMode(waiting), "idle");
  assert.equal(regroupMode(waiting, new Set(["a", "hidden", "i", "absent"])), "idle");
  assert.equal(regroupMode(waiting, new Set(unparented.map(({ id }) => id))), "join");
  assert.equal(regroupMode(snapshot([topic("a", ["i"])], [island("i", ["a"], null)])), "full");
  assert.equal(regroupMode(snapshot([topic("a", ["i"], null)], [island("i", ["a"], null)])), "idle");
  assert.equal(regroupMode(snapshot([], Array.from({ length: 9 }, (_, index) => island("i" + index)))), "full");
});

test("full regroup validation allows omissions and rejects invalid groups", () => {
  const view = snapshot([topic("a"), topic("b"), topic("hidden", [], null)], [island("i")]);
  for (const islands of [
    [group([])], [group(["a", "b", "unknown"])], [group(["a", "b", "hidden"])],
    [group(["a", "a", "b"])], [group(["a", "b"], { keepId: "missing" })],
    [group(["a", "b"], { keepId: "i" }), group(["a"], { keepId: "i" })],
    [group(["a", "b"], { title: "a".repeat(121) })],
    [group(["a", "b"], { nameFrom: ["hidden"] })], [group(["a", "b"], { nameFrom: ["a", "a"] })],
    [group(["a", "b"], { nameFrom: [] })], [group(["a", "b"], { extra: true })],
    [group(["a"]), group(["b"], { nameFrom: ["a"] })],
  ]) assert.throws(() => validateRegroupProposal(view, "full", { islands }), { code: "invalid_input" });
  assert.throws(() => validateRegroupProposal(view, "full", { islands: [group(["a", "b"], { title: " " })] }),
    { code: "invalid_text" });
  const islands = [group(["a", "b"]), group(["a"], { title: "One" }), group(["a"], { title: "Two" })];
  for (const accepted of [islands, [group(["a"])], []]) {
    assert.deepEqual(validateRegroupProposal(view, "full", { islands: accepted }), { mode: "full", islands: accepted });
  }
});

test("join validation allows declines and requires up to three distinct parents on offered topics", () => {
  const view = snapshot([topic("a"), topic("b", ["i"])], [island("i", ["b"]), island("j"), island("k"), island("l")]);
  for (const assignments of [
    [{ topicId: "b", islandIds: ["i"] }], [{ topicId: "a", islandIds: ["i", "i"] }],
    [{ topicId: "a", islandIds: ["i", "j", "k", "l"] }],
    [{ topicId: "a", islandIds: ["missing"] }],
    [{ topicId: "a", islandIds: ["i"] }, { topicId: "a", islandIds: ["j"] }],
  ]) assert.throws(() => validateRegroupProposal(view, "join", { assignments }), { code: "invalid_input" });
  for (const assignments of [[], [{ topicId: "a", islandIds: [] }]]) {
    assert.deepEqual(validateRegroupProposal(view, "join", { assignments }), { mode: "join", assignments });
  }
  const assignments = [{ topicId: "a", islandIds: ["i", "j", "k"] }];
  assert.deepEqual(validateRegroupProposal(view, "join", { assignments }), { mode: "join", assignments });
});

test("exact memberships keep their IDs even when the model swaps overlapping islands", () => {
  const view = snapshot([topic("a", ["i", "j"]), topic("b", ["i", "j"]), topic("c", ["i"])],
    [island("i", ["a", "b", "c"], "Large"), island("j", ["a", "b"], "Small")]);
  const proposal = { mode: "full", islands: [
    group(["a", "b", "c"], { keepId: "j", title: "New title" }),
    group(["a", "b"], { keepId: "i", title: "Other title" }),
  ] };
  assert.deepEqual(planTopicRegroup(view, bindTopicRegroupProposal(view, proposal), () => assert.fail("unexpected new island")), {
    titles: [], assignments: [], deleted: [],
    counts: { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 },
  });
});

test("a full pass can repair masked names across multiple ticks when parents are limited", () => {
  const hidden = Array.from({ length: 4 }, (_, index) => topic("hidden-" + index, ["i" + index], null));
  const islands = hidden.map(({ id, parentIds }) => island(parentIds[0], [id], null));
  const view = snapshot([topic("a"), ...hidden], islands);
  assert.equal(regroupMode(view), "full");
  const plan = planTopicRegroup(view, bindTopicRegroupProposal(view, {
    mode: "full", islands: islands.slice(0, 3).map(({ id }) => group(["a"], { keepId: id, title: "Region " + id })),
  }), () => assert.fail("unexpected new island"));
  assert.deepEqual(plan.counts, { topicsChanged: 1, islandsCreated: 0, islandsRenamed: 3, islandsDeleted: 0 });
  assert.deepEqual(plan.assignments, [{ id: "a", parentIds: ["i0", "i1", "i2"] }]);
});

test("the language label comes from scripts in local source texts", () => {
  assert.equal(regroupNameLanguage([]), "English");
  assert.equal(regroupNameLanguage(["Navigation", "123"]), "English");
  assert.equal(regroupNameLanguage(["Text", "工具", "備忘"]), "Traditional Chinese (zh-TW, 繁體中文)");
  assert.equal(regroupNameLanguage(["漢字", "メモ"]), "Japanese");
  assert.equal(regroupNameLanguage(["ひらがな"]), "Japanese");
});

test("a visibility change at the same index revision cancels dispatch", async () => {
  const { regroupTopics } = await import("../src/topics/index.mjs");
  const first = snapshot([topic("a"), topic("b")]);
  let current = first;
  let calls = 0;
  const gate = { async assertOpen(_owner, phase) {
    if (phase === "dispatch") current = snapshot([topic("a", [], null), topic("b")]);
  } };
  const result = await regroupTopics({
    scope: { owner: "owner", namespace: null },
    uow: { async run(_owner, options, fn) {
      assert.equal(options.readOnly, true);
      return fn({});
    } },
    placement: { async regroupSnapshot() { return current; }, async applyRegroup() { assert.fail("unexpected write"); } },
    memories: {},
    model: { contextWindow: 8192, countTokens: () => 1, async call() { calls++; } },
    gate,
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { status: "failed", mode: "full", error: { code: "topic_index_moved", retryable: true } });
});

test("a stalled full stays idle until the map changes", async () => {
  const { regroupTopics } = await import("../src/topics/index.mjs");
  let view = snapshot([topic("one"), topic("two")]);
  let calls = 0;
  const options = {
    scope: { owner: "owner", namespace: null },
    uow: { async run(_owner, _options, fn) { return fn({}); } },
    placement: {
      async regroupSnapshot() { return view; },
      async applyRegroup() { return { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 }; },
    },
    memories: {},
    model: { contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
      calls++;
      const t = input.topics.map(({ id }) => id);
      return { islands: [{ i: null, n: "Subjects", t, h: t.slice(0, 1) }] };
    } },
    gate: { async assertOpen() {} },
  };
  assert.equal((await regroupTopics(options)).status, "applied");
  assert.equal(calls, 1);
  view = { ...view, indexRevision: view.indexRevision + 1 };
  for (let tick = 0; tick < 3; tick++) {
    assert.deepEqual(await regroupTopics(options), { status: "idle", mode: "idle" });
  }
  assert.equal(calls, 1);
  view = { ...view, topics: [topic("one"), topic("two"), topic("three")] };
  assert.equal((await regroupTopics(options)).status, "applied");
  assert.equal(calls, 2);
});
