import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { coreDigest, factIncarnationBody } from "../../src/index.mjs";
import { crossoverPaths, redactionService, scope } from "./memory-redaction-scenarios.mjs";

const text = "Send workshop notices to notices@example.net.";
const masked = "Send workshop notices to [REDACTED].";
const explicitSource = { kind: "mcp", client: null, sessionId: null };

async function seedLegacyMemory(storage, dimensions) {
  const session = { client: "fixture", sessionId: randomUUID() };
  const receipt = { ...session, messageId: randomUUID(), role: "user", occurredAtMs: 1_000 };
  const { value } = await coreDigest(text);
  const textHash = `sha256:${value}`;
  const vector = new Float32Array(dimensions);
  vector[0] = 1;
  const { id } = await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, {
    text, textHash, source: { kind: "capture", ...session }, kind: "fact", origin: "inferred", confidence: 0.9,
    embedding: { model: "test", vector },
  }, [receipt], 1_000));
  return { id, session, textHash };
}

export function hiddenRowTests(test, open) {
  for (const path of crossoverPaths) {
    test(`${path} suppresses an exact match on an unmasked row hidden by a session forget`, async t => {
      const { storage, sessionRef, dimensions = 1 } = await open(t);
      const f = redactionService(storage, {}, dimensions);
      const { id, session, textHash } = await seedLegacyMemory(storage, dimensions);
      assert.equal((await f.read(id)).text, text);
      assert.equal(await f.visible(id), true);

      const fact = { ...scope, kind: "session", origin: "forget", actionId: randomUUID(), session: sessionRef(session) };
      const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
      await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.suppressions.writeFact(tx, fact, incarnation));
      assert.equal(await f.visible(id), false);
      await storage.uow.run(scope.owner, { readOnly: true }, async tx => {
        const snapshot = await storage.suppressions.snapshot(tx, scope, {});
        assert.deepEqual(snapshot.passages, []);
        const policy = await storage.memories.readWritePolicy(tx, scope, [{ textHash }], explicitSource, "full");
        assert.equal(policy.blockedSession, false);
        assert.deepEqual(policy.blockedPositions, []);
        assert.deepEqual(policy.hiddenIds, [id]);
        assert.ok(policy.matches[0].some(match => match.kind === "stored" && match.id === id && match.match === "exact"));
      });

      if (path === "capture") {
        const memories = await f.capture(text, text);
        const raw = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.raw.listRaw(tx,
          { owner: scope.owner, namespaces: [scope.namespace] }, { cursor: null, limit: 10 }));
        assert.deepEqual({ memories, archivedMessageIds: raw.items.map(row => row.messageId) },
          { memories: [], archivedMessageIds: [] });
      } else if (path === "save") {
        assert.equal((await f.save(text)).status, "suppressed");
      } else {
        const target = await f.save("Leave spare workshop supplies on the shelf.");
        assert.equal(target.status, "saved");
        assert.equal((await f.correct(target.item, text)).status, "suppressed");
        assert.equal((await f.read(target.item.id)).text, target.item.text);
      }
    });
  }

  test("save masks the text when the unmasked row is visible", async t => {
    const { storage, dimensions = 1 } = await open(t);
    const f = redactionService(storage, {}, dimensions);
    const { id } = await seedLegacyMemory(storage, dimensions);
    assert.equal(await f.visible(id), true);

    const result = await f.save(text);
    assert.equal(result.status, "saved");
    assert.notEqual(result.item.id, id);
    assert.equal(result.item.text, masked);
    assert.equal((await f.read(result.item.id)).text, masked);
  });
}
