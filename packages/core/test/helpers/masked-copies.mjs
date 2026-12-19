import assert from "node:assert/strict";
import { placePending } from "../../src/index.mjs";
import { absent, clock, openService } from "./masked-dependents.mjs";

export async function checkCopies(t, { storage, scope, dump }) {
  const { uow, placement } = storage;
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const selection = { owner: scope.owner, namespaces: [null] };
  const service = openService(storage);
  const author = { kind: "mcp", client: null, sessionId: null };
  const target = "Mail the compass to azurite@example.org.";
  const clean = "The orchard keeps six copper trays.";
  const seed = await service.save(scope, target, author, "fact");
  assert.equal((await service.forget(scope, seed.item.id, author)).status, "forgotten");

  for (const [i, [admitted, client]] of [["mcp", "desk"], ["desk", "mcp"], ["desk", "desk"], ["mcp", "desk"]].entries()) {
    const visible = i === 3;
    await t.test(visible ? "clean copies" : admitted + " admission and " + client + " archive", async () => {
      const sessionId = "mcp-save:trial" + i;
      const message = { id: "source" + i, role: "user", occurredAtMs: clock.nowMs(), content: visible ? clean : target };
      const event = { client: admitted, sessionId, eventId: "event" + i };
      assert.equal((await service.enqueueCapture(scope, { ...event, messages: [message] })).status, "accepted");
      await service.importRawMessages(scope, [{ client, sessionId, messages: [{ ...message, content: clean }] }]);
      const text = "Transit masked parcels travel on route " + i + ".";
      const save = await service.save(scope, text, author, "fact", { receipt: {
        client, sessionId, role: message.role, occurredAtMs: message.occurredAtMs, messageId: message.id,
      } });
      const { id, revision } = (await dump()).find(row => row.text === text);
      const retained = await read(tx => storage.capture.load(tx, { scope, ...event }));
      assert.equal(retained.messages[0].content, message.content);
      const ref = { type: "memory", scope, id, revision };
      const requests = [];
      const results = {
        save, read: await service.read(scope, { type: "memory", id }),
        recent: await service.recent(scope, { limit: 10, cursor: null }),
        recall: await service.recall(scope, "Transit", { mode: "search" }),
        evidence: await read(tx => storage.contextRead.evidence(tx, { ...selection, accessGenerations: [1] }, [ref], "current")),
        pending: await read(tx => placement.pending(tx, scope, { limit: 5 })),
        vector: await read(tx => storage.vector.vector(tx, selection, Float32Array.of(1, ...Array(1535).fill(0)), "fixture", 10)),
        requests,
      };
      await placePending({ scope, uow, placement, memories: storage.memories, gate: { assertOpen() {} },
        model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call(method, request) {
          assert.equal(method, "classify");
          requests.push(request);
          return { items: request.input.memories.map(m => ({ memoryId: m.id, parentIds: [] })) };
        } } });
      for (const [name, result] of Object.entries(results)) {
        if (visible) assert.ok(JSON.stringify(result, (_, v) => typeof v === "bigint" ? String(v) : v).includes(name === "requests" ? text : id), name);
        else absent(result, [id, text, target, message.id], name);
      }
      assert.equal(save.status, visible ? "saved" : "suppressed");
    });
  }
}
