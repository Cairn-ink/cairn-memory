import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { engineLegacyDigest, hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";

const scope = { owner: "fixture", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const clear = "Contact the warehouse team for transport.";
const content = "The warehouse contact is dispatch@example.org.";
const masked = "The warehouse contact is [REDACTED].";
const receipt = { client: "fixture", sessionId: "shipment", messageId: "note", role: "user", occurredAtMs: 1, excerpt: content };
const replacement = {
  replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0], statementKind: "lasting_single_value",
  changeStated: "stated", predecessorRemainder: "none", relation: "supersedes", valueChange: "changed", adoption: "explicit",
};

async function fixture({ archive, corrected = false, archivedContent = clear, inspect = true, authorize, reply }) {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: archive, rawCorrections: corrected, inspect, contextRead: false, fingerprintKey: false,
    semanticRetrieval: true, supersession: true, conflictEdges: true,
  } });
  const write = run => storage.uow.run(scope.owner, { pauseLock: true }, run);
  const read = run => storage.uow.run(scope.owner, { readOnly: true }, run);
  const address = { ...receipt, scope, eventId: "capture", payloadDigest: "a".repeat(64) };
  if (corrected || (authorize && archive)) {
    const archived = corrected ? archivedContent : content;
    assert.deepEqual(await write(tx => storage.raw.archive(tx, address,
      [{ id: receipt.messageId, role: receipt.role, content: archived, occurredAtMs: receipt.occurredAtMs }])), { archived: 1 });
    if (corrected) {
      const component = await read(tx => storage.rawCorrections.component(tx, scope, receipt));
      assert.ok(component);
      assert.equal((await write(tx => storage.rawCorrections.write(tx, scope, {
        groupId: crypto.randomUUID(), members: [{ ...component.root, expectedVersion: 0,
          step: { correctionId: crypto.randomUUID(), start: 0, end: archived.length, after: content,
            createdAtMs: 2, amends: null, state: "active" } }],
      }))).status, "written");
    }
  }
  async function insert(text, vector, at, origin, receipts) {
    const textHash = "sha256:" + await sha256Hex(text.toLowerCase());
    const { id, revision } = await write(tx => storage.memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin, confidence: 1, source: { kind: "mcp", client: null, sessionId: null },
      embedding: { model: "fixture", vector: Float32Array.from(vector) },
    }, receipts, at));
    return { id, revision };
  }
  const previous = await insert("Shipments depart from the western depot.", [0.8, 0.6], 1, "explicit", []);
  const evidence = await insert("Shipments depart from the eastern depot.", [1, 0], 2, "inferred", [receipt]);
  const requests = [];
  const service = createMemoryService({
    storage, clock: assemblyClock(), config: {},
    gate: { async assertOpen(_owner, stage) { if (stage === "dispatch") await authorize?.(); } },
    model: {
      model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call(_stage, request) {
        requests.push(request.input.messages[0].role);
        return { transitions: reply };
      },
    },
    embedder: { model: "fixture", dimensions: 2, embed: () => assert.fail("Unexpected embedding call") },
    tokens: { countTokens: () => 1 },
  });
  return {
    requests,
    roles: async () => (await read(tx => storage.receiptRoles.roles(tx, selection,
      [{ type: "memory", id: evidence.id, namespace: null }]))).get(0),
    judge: () => service.judgeRelations(scope, evidence),
    historical: async () => (await read(tx => storage.memories.get(tx, scope, previous.id))).historical,
    applied: corrected ? async () => (await service.readRawApplied(scope, {
      refs: [{ client: receipt.client, sessionId: receipt.sessionId, messageId: receipt.messageId }],
    }))[0] : undefined,
    async forget(lane) {
      const text = lane === "original" ? { digests: [await engineLegacyDigest(content)] }
        : { digests: [await hostedV1Digest(masked)], maskedSpans: 1 };
      await storage.harness.seedFact(scope.owner, {
        ...scope, actionId: "forget", origin: "forget", kind: "text", mode: "exact", text,
      });
    },
  };
}

for (const lane of ["original", "masked"]) {
  for (const [shape, options] of [
    ["unarchived", { archive: true }],
    ["archive and Inspect disabled", { archive: false, inspect: false }],
    ["corrected", { archive: true, corrected: true }],
  ]) {
    test(`${lane} ${shape}: a forgotten excerpt cannot authorize supersession`, async () => {
      const f = await fixture({ ...options, reply: [replacement] });
      assert.deepEqual(await f.roles(), ["user"]);
      if (f.applied) assert.equal((await f.applied()).text, content);
      await f.forget(lane);
      if (f.applied) assert.deepEqual(await f.applied(), { status: "not_found" }, "applied text was withheld");
      const roles = await f.roles();
      let status;
      try {
        ({ status } = await f.judge());
      } catch (error) {
        status = error.code;
      }
      assert.deepEqual({ roles, status, historical: await f.historical(), dispatched: f.requests },
        f.applied ? { roles: lane === "original" ? undefined : [], status: "skipped", historical: false, dispatched: [] } :
          { roles: [], status: "invalid_model_output", historical: false, dispatched: ["assistant"] });
    });
  }

}
