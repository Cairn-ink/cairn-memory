import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
import { modelRequestText } from "../../core/src/capture/request-size.mjs";
import { coreDigest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresConflictEdgeStore, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawPorts, createPostgresSupersessionStore, createPostgresSuppressionStore,
  createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const contact = "The kiln phone is 202-555-0144.";
const first = "The studio is on the first floor.";
const second = "The studio is on the second floor.";
const evidence = "The studio is on the third floor.";

async function checkRanks(t, phase) {
  const { pool, source } = await migrationDatabase(t);
  const options = { lineageSecret: "fixture", nearDuplicate: false };
  const uow = createPostgresUnitOfWork(source);
  const memories = createPostgresMemoryStore(options);
  const suppressions = createPostgresSuppressionStore();
  const conflicts = createPostgresConflictEdgeStore(options);
  const { raw } = createPostgresRawPorts(options);
  const storage = {
    name: "postgres", uow, memories, suppressions, conflicts,
    ...createPostgresMemoryReads({ ...options, fingerprintKeys: () => [] }),
    ...createPostgresMemoryCandidates({ ...options, fingerprintKeys: () => [] }),
    pause: createPostgresPauseStore(), supersession: createPostgresSupersessionStore(options),
    capabilities: capabilities({ embeddingRequiredOnInsert: true, semanticRetrieval: true,
      supersession: true, conflictEdges: true }),
  };

  const owner = "fixture";
  const scope = { owner, namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const write = work => uow.run(owner, { pauseLock: true }, work);
  async function insert(text, cosine, at, receipts = []) {
    const vector = new Float32Array(1536);
    vector[0] = cosine;
    vector[1] = Math.sqrt(1 - cosine ** 2);
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await write(tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: receipts.length ? "inferred" : "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
    }, receipts, at));
    return { id, revision };
  }
  async function archive(messageId, occurredAtMs, content) {
    const receipt = { client: "fixture", sessionId: "fixture", messageId, role: "assistant", occurredAtMs };
    const payloadDigest = await sha256Hex(content);
    await write(tx => raw.archive(tx, { ...receipt, scope, eventId: messageId, payloadDigest },
      [{ id: messageId, role: receipt.role, occurredAtMs, content }]));
    return receipt;
  }

  // Both candidates survive. The first moves from after the second to before it (40 > 30 > 10).
  const original = await archive("original", 10, first);
  const later = await archive("later", 40, contact);
  await insert(first, 0.72, 1, [original, later]);
  await insert(second, 0.55, 30);
  const subject = await insert(evidence, 1, 60);
  const fact = { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest(prepareMemoryText(contact))], maskedSpans: 1 } };
  const incarnation = await sha256Hex(factIncarnationBody(fact));
  const mask = () => write(tx => suppressions.writeFact(tx, fact, incarnation));

  async function judge(maskAt, expected = 1) {
    const requests = [];
    let firstSizing;
    const service = createMemoryService({
      storage, config: {}, clock: assemblyClock(), tokens: { countTokens: () => 1 },
      embedder: { model: "fixture", dimensions: 1536, embed: () => assert.fail("Expected stored vectors") },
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
    assert.equal(requests.length, expected);
    return { request: requests[0], firstSizing };
  }

  // Empty verdicts leave the same rows available for both controls.
  const { request: discovery } = await judge();
  // The first candidate cites the masked turn, so its whole dependent is withheld.
  // A mask that lands before the model call leaves no dispatch (model requalification).
  const { request: sent, firstSizing } = await judge(phase, 0);
  const { request: masked } = await judge();
  assert.equal(firstSizing, modelRequestText(discovery.system, discovery.input, discovery.maxOutputTokens));
  assert.equal(sent, undefined);
  assert.deepEqual(discovery.input.candidates.map(row => [row.content, row.speakers, row.statedOrder]),
    [[first, ["assistant"], 2], [second, [], 1]]);
  assert.deepEqual(masked.input.candidates.map(row => [row.content, row.speakers, row.statedOrder]),
    [[second, [], 1]]);
  assert.ok(!JSON.stringify(masked).includes(first));
}

test("Postgres sends no request when a candidate's Raw receipt is masked at dispatch, and the next run judges the survivor alone", migrationDbTest, async t => {
  await checkRanks(t, "dispatch");
});

test("Postgres sends no request when a candidate's Raw receipt is masked at pre-send, and the next run judges the survivor alone", migrationDbTest, async t => {
  await checkRanks(t, "pre-send");
});
