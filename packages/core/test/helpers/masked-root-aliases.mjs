import assert from "node:assert/strict";
import { placePending } from "../../src/index.mjs";
import { clock, openService } from "./masked-dependents.mjs";

function serialized(output) {
  return JSON.stringify(output, (_, value) => {
    if (value instanceof Map || value instanceof Set) return [...value];
    return typeof value === "bigint" ? String(value) : value;
  });
}

export async function checkRootAliases(t, { storage, scope, dump }, alias) {
  const { uow, placement } = storage;
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const selection = { owner: scope.owner, namespaces: [null] };
  const service = openService(storage);
  const author = { kind: "mcp", client: null, sessionId: null };
  const target = "Mail the compass to azurite@example.org.";
  const clean = "The orchard keeps six copper trays.";
  const seed = await service.save(scope, target, author, "fact");
  assert.equal((await service.forget(scope, seed.item.id, author)).status, "forgotten");

  for (const [i, content] of [target, clean].entries()) {
    const visible = content === clean;
    await t.test(visible ? "both root copies are clear" : "the retained root copy is masked", async () => {
      const client = alias === "desk" ? "mcp" : "desk";
      const sessionId = "descendant" + i;
      const root = { client, sessionId: "mcp-save:root" + i };
      const event = { ...root, client: alias, eventId: "event" + i };
      const turn = { id: "source" + i, role: "user", occurredAtMs: clock.nowMs(), content };
      const archived = { ...turn, content: clean };
      assert.equal((await service.enqueueCapture(scope, { ...event, messages: [turn] })).status, "accepted");
      await service.importRawMessages(scope, [{ ...root, messages: [archived] }]);
      // Authenticate the clean copy without draining the conflicting admission.
      assert.equal((await service.enqueueCapture(scope, { ...root, eventId: "clean" + i, messages: [archived] })).status, "accepted");
      await service.importRawMessages(scope, [{ client, sessionId, messages: [archived] }]);
      const cite = (text, sessionId) => service.save(scope, text, author, "fact", { receipt: {
        client, sessionId, role: turn.role, occurredAtMs: turn.occurredAtMs, messageId: turn.id,
      } });
      const directText = "Direct lunar labels for specimen " + i;
      const direct = await cite(directText, root.sessionId);
      const text = "Transit masked parcels travel on route " + i + ".";
      const save = await cite(text, sessionId);
      const rows = await dump();
      const { id, revision } = rows.find(row => row.text === text);
      const directId = rows.find(row => row.text === directText).id;
      const retained = await read(tx => storage.capture.load(tx, { scope, ...event }));
      assert.equal(retained.messages[0].content, content);
      const ref = { type: "memory", scope, id, revision };
      const requests = [];
      const results = {
        direct, save, read: await service.read(scope, { type: "memory", id }),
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
      const leaks = [];
      for (const [name, result] of Object.entries(results)) {
        const output = serialized(result);
        if (visible) {
          const marker = name === "direct" ? directId : name === "requests" ? text : id;
          assert.ok(output.includes(marker), name);
        } else if ([directId, directText, id, text, target, "azurite@", clean, turn.id, root.sessionId, sessionId]
          .some(marker => output.includes(marker))) leaks.push(name);
      }
      assert.deepEqual(leaks, []);
      assert.equal(direct.status, visible ? "saved" : "suppressed");
      assert.equal(save.status, visible ? "saved" : "suppressed");
    });
  }
}
