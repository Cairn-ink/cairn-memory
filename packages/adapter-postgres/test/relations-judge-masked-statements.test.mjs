import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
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

test("Postgres dispatch drops the middle statement and uses the sent candidate indices", migrationDbTest, async t => {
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

  async function judge(owner, afterDiscovery) {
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
    const receipt = { client: "fixture", sessionId: "session", messageId: "turn", role: "assistant", occurredAtMs: 10 };
    const payloadDigest = await sha256Hex(first);
    await write(tx => raw.archive(tx, { ...receipt, scope, eventId: "capture", payloadDigest },
      [{ id: receipt.messageId, role: receipt.role, occurredAtMs: 10, content: first }]));
    if (afterDiscovery) await insert(contact, 0.88, 20);
    const other = await insert(first, 0.72, 1, [receipt]);
    const target = await insert(second, 0.55, 30);
    const subject = await insert(evidence, 1, 40);
    const fact = { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(prepareMemoryText(contact))], maskedSpans: 1 } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    const mask = () => write(tx => suppressions.writeFact(tx, fact, incarnation));
    if (!afterDiscovery) await mask();
    let dispatches = 0;
    const requests = [];
    const service = createMemoryService({
      storage, config: {}, clock: assemblyClock(), tokens: { countTokens: () => 1 },
      embedder: { model: "fixture", dimensions: 1536, embed: () => assert.fail("Expected stored vectors") },
      gate: { async assertOpen(_owner, stage) {
        if (stage === "dispatch" && ++dispatches === 1 && afterDiscovery) await mask();
      } },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, request) {
        requests.push(request);
        return { transitions: [{ replacementIndex: 0, predecessorIndex: 1, evidenceIndices: [0],
          statementKind: "lasting_single_value", changeStated: "stated", predecessorRemainder: "none",
          relation: "contradicts", valueChange: "changed", adoption: "explicit" }] };
      } },
    });
    const result = await service.judgeRelations(scope, subject);
    assert.equal(dispatches, afterDiscovery ? 2 : 1);
    assert.equal(requests.length, 1);
    assert.deepEqual(result.contradicts, [target.id]);
    const edges = id => uow.run(owner, { readOnly: true }, tx => conflicts.list(tx, scope, id));
    assert.deepEqual((await edges(subject.id)).map(edge => edge.memoryId), [target.id]);
    assert.deepEqual(await edges(other.id), []);
    return requests[0];
  }

  const direct = await judge("direct", false);
  const rebuilt = await judge("refreshed", true);
  assert.equal(direct.input.messages[0].statedOrder, 3);
  assert.deepEqual(direct.input.candidates.map(({ index, content, speakers, statedOrder }) =>
    [index, content, speakers, statedOrder]), [[0, first, ["assistant"], 1], [1, second, [], 2]]);
  assert.equal(JSON.stringify(rebuilt), JSON.stringify(direct));
});
