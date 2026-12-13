import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { modelRequestText } from "../../core/src/capture/request-size.mjs";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const scope = { owner: "fixture", namespace: null };
const contact = "The kiln contact is office@example.org.";
const first = "The workshop opens Monday.";
const second = "The workshop opens Tuesday.";
const evidence = "The workshop opens Thursday.";

function receipt(messageId, occurredAtMs, excerpt, role = "assistant") {
  return { client: "fixture", sessionId: "fixture", messageId, role, occurredAtMs, excerpt };
}

const original = receipt("original", 10, first);
const current = receipt("current", 60, evidence);
const later = receipt("later", 40, contact);
const user = receipt("user", 20, contact, "user");

async function rebuild(t, monday, subjectReceipts) {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); } finally { file.remove(); }
  });
  storage = await openSqliteAdapter(file.path, {
    capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true },
  });
  const { uow, memories } = storage;
  async function insert(text, cosine, at, receipts = []) {
    const vector = Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2));
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await uow.run(scope.owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: receipts.length ? "inferred" : "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
    }, receipts, at));
    return { id, revision };
  }

  await insert(first, 0.76, 1, monday);
  await insert(second, 0.63, 30);
  const subject = await insert(evidence, 1, 1, subjectReceipts);
  const fact = { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest(prepareMemoryText(contact))], maskedSpans: 1 } };
  const mask = () => seedFact(storage, fact);

  async function judge(maskAt) {
    const requests = [];
    let firstSizing;
    const service = createMemoryService({
      storage, config: {}, clock: assemblyClock(), tokens: { countTokens: () => 1 },
      embedder: { model: "fixture", dimensions: 2, embed: () => assert.fail("Expected stored vectors") },
      gate: { async assertOpen(_owner, stage) {
        if (stage === maskAt) {
          maskAt = undefined;
          await mask();
        }
      } },
      model: { model: "fixture", contextWindow: 8192,
        countTokens(text) {
          firstSizing ??= text;
          return 1;
        },
        async call(_stage, request) {
          requests.push(request);
          return { transitions: [] };
        },
      },
    });
    await service.judgeRelations(scope, subject);
    assert.equal(maskAt, undefined);
    assert.equal(requests.length, 1);
    return { request: requests[0], firstSizing };
  }

  // Empty verdicts leave the same rows available for both controls.
  const { request: discovery } = await judge();
  const { request: sent, firstSizing } = await judge("dispatch");
  const { request: masked } = await judge();
  assert.equal(firstSizing, modelRequestText(discovery.system, discovery.input, discovery.maxOutputTokens));
  assert.equal(JSON.stringify(sent), JSON.stringify(masked));
  assert.deepEqual(discovery.input.candidates.map(row => row.content), [first, second]);
  return { discovery, sent };
}

test("SQLite dispatch rebuilds when only candidate ranks change", async t => {
  const { discovery, sent } = await rebuild(t, [original, later], [current]);
  const [monday, tuesday] = discovery.input.candidates;
  assert.deepEqual([monday.statedOrder, tuesday.statedOrder], [2, 1]);
  monday.statedOrder = 1;
  tuesday.statedOrder = 2;
  assert.deepEqual(sent, discovery);
});

test("SQLite dispatch rebuilds when only the evidence rank changes", async t => {
  // Losing 40 leaves the subject tied with Tuesday at 30. The candidates keep ranks 1 and 2.
  const { discovery, sent } = await rebuild(t, [original], [receipt("current", 30, evidence), later]);
  assert.equal(discovery.input.messages[0].statedOrder, 3);
  discovery.input.messages[0].statedOrder = 2;
  assert.deepEqual(sent, discovery);
});

test("SQLite dispatch rebuilds when only candidate speakers change", async t => {
  const { discovery, sent } = await rebuild(t, [original, user], [current]);
  assert.deepEqual(discovery.input.candidates[0].speakers, ["user", "assistant"]);
  discovery.input.candidates[0].speakers = ["assistant"];
  assert.deepEqual(sent, discovery);
});

test("SQLite dispatch rebuilds when only the inferred evidence role changes", async t => {
  const { discovery, sent } = await rebuild(t, [original], [current, user]);
  assert.equal(discovery.input.messages[0].role, "user");
  discovery.input.messages[0].role = "assistant";
  assert.deepEqual(sent, discovery);
});
