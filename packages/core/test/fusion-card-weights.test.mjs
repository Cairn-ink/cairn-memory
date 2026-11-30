import assert from "node:assert/strict";
import { test } from "node:test";
import { fuseCandidates } from "../src/retrieval/fusion.mjs";

const hybrid = { semanticState: "ready", coverageComplete: true };
const cardWeights = [0.3, 0.6];
const card = (id, score) => ({ type: "card", namespace: null, id, score });

test("a lexical-only card keeps its preset score when card weights are present", () => {
  const lexical = [card("lexical-only", 1)];
  const semantic = [card("semantic-only", 1)];
  const baseline = fuseCandidates(lexical, semantic, hybrid).rows.find(({ id }) => id === "lexical-only");
  const { rows } = fuseCandidates(lexical, semantic, { ...hybrid, cardWeights });
  assert.deepEqual(rows.find(({ id }) => id === "lexical-only"), baseline);
  assert.equal(rows.find(({ id }) => id === "semantic-only").fusionScore, 0.6 * (1 / 61));
});

test("a card in both channels gets the larger of its two weighted sums", () => {
  const lexical = [card("lexical-first", 2), card("semantic-first", 1)];
  const semantic = [card("semantic-first", 2), card("lexical-first", 1)];
  const { rows } = fuseCandidates(lexical, semantic, { ...hybrid, cardWeights });
  const first = 1 / 61, second = 1 / 62;
  assert.deepEqual(rows.map(({ id, fusionScore, channels }) => [id, fusionScore, channels]), [
    ["semantic-first", 0.3 * second + 0.6 * first, {
      lexical: { rank: 2, rawScore: 1 }, semantic: { rank: 1, rawScore: 2 },
    }],
    ["lexical-first", 0.45 * first + 0.45 * second, {
      lexical: { rank: 1, rawScore: 2 }, semantic: { rank: 2, rawScore: 1 },
    }],
  ]);
});

test("omitting card weights preserves the serialized ranking", () => {
  const memory = { ref: { type: "memory", namespace: "shared", id: "memory" } };
  const result = fuseCandidates([card("card", 3), { ...memory, score: 2 }], [{ ...memory, score: 1 }], hybrid);
  assert.equal(JSON.stringify(result), '{"mode":"hybrid","preset":"rrf-k60-d12","unionSize":2,"rows":[' +
    '{"ref":{"type":"memory","namespace":"shared","id":"memory"},"score":0.0146351136964569,' +
    '"channels":{"lexical":{"rank":2,"rawScore":2},"semantic":{"rank":1,"rawScore":1}},"fusionScore":0.0146351136964569},' +
    '{"type":"card","namespace":null,"id":"card","score":0.007377049180327869,' +
    '"channels":{"lexical":{"rank":1,"rawScore":3},"semantic":null},"fusionScore":0.007377049180327869}]}');
});

const vectorRows = [
  card("vector-match", 5), card("vector-2", 4), card("vector-3", 3), card("vector-4", 2), card("lexical-match", 1),
];
const compareCards = ({ rows }) => rows.filter(({ id }) => id === "vector-match" || id === "lexical-match")
  .map(({ id }) => id);

test("a card at lexical rank 2 and vector rank 1 beats one at lexical rank 1 and vector rank 5", () => {
  const lexical = [card("lexical-match", 2), card("vector-match", 1)];
  for (const options of [hybrid, { ...hybrid, cardWeights }]) {
    assert.deepEqual(compareCards(fuseCandidates(lexical, vectorRows, options)), ["vector-match", "lexical-match"]);
  }
});

test("heavier vector weights reverse the ordering when the vector match is sixth lexically", () => {
  const lexical = [
    card("lexical-match", 6), card("lexical-2", 5), card("lexical-3", 4), card("lexical-4", 3),
    card("lexical-5", 2), card("vector-match", 1),
  ];
  assert.deepEqual(compareCards(fuseCandidates(lexical, vectorRows, hybrid)), ["lexical-match", "vector-match"]);
  assert.deepEqual(compareCards(fuseCandidates(lexical, vectorRows, { ...hybrid, cardWeights })),
    ["vector-match", "lexical-match"]);
});

test("card weights preserve memory scores and both channel ranks", () => {
  const memory = { ref: { type: "memory", namespace: null, id: "memory" } };
  const lexical = [card("card", 2), { ...memory, score: 1 }];
  const semantic = [{ ...memory, score: 2 }, card("card", 1)];
  const memoryRow = options => fuseCandidates(lexical, semantic, options).rows.find(row => row.ref === memory.ref);
  assert.deepEqual(memoryRow({ ...hybrid, cardWeights }), memoryRow(hybrid));
});

test("zero card weights preserve the preset ranking", () => {
  const lexical = [card("lexical-first", 2), card("semantic-first", 1)];
  const semantic = [card("semantic-first", 2), card("lexical-first", 1)];
  const zero = fuseCandidates(lexical, semantic, { ...hybrid, cardWeights: [0, 0] });
  assert.deepEqual(zero, fuseCandidates(lexical, semantic, hybrid));
});

test("invalid card weights are rejected even for a lexical read", () => {
  for (const cardWeights of [null, "0.3,0.6", { 0: 0.3, 1: 0.6, length: 2 }, [], [0.3], [0.3, 0.6, 0],
    new Array(2), [NaN, 0.6], [0.3, Infinity], [-0.3, 0.6], [0.3, -0.6], [0.3, "0.6"]]) {
    assert.throws(() => fuseCandidates([], [], { cardWeights }), { name: "TypeError", message: "invalid_fusion" });
  }
});

test("MOC presets reject card weights", () => {
  for (const preset of ["rrf-k60-d12-moc-v1", "rrf-k60-d64-moc-compact"]) {
    assert.throws(() => fuseCandidates([], [], { preset, cardWeights }), { name: "TypeError", message: "invalid_fusion" });
  }
});
