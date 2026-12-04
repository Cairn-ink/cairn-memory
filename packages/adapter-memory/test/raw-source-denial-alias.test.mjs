import assert from "node:assert/strict";
import test from "node:test";
import { coreFingerprintLabels } from "@cairn-ink/core";
import { createRawPorts } from "../src/raw.mjs";
import { denyForgottenSource } from "../src/receipt-read-safety.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

test("Memory Raw delivery matches explicit-save client aliases", async t => {
  const work = createUnitOfWork({});
  const { raw, findVisibleSource } = createRawPorts(work, { userKey: async () => null },
    async () => [], coreFingerprintLabels);
  const scope = { owner: "owner", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const cases = [
    ["logical denial", "mcp", "desktop", "mcp-save:forward", scope, false],
    ["physical denial", "desktop", "mcp", "mcp-save:reverse", scope, false],
    ["ordinary session", "mcp", "desktop", "ordinary", scope, true],
    ["ordinary session reverse", "desktop", "mcp", "ordinary-reverse", scope, true],
    ["different logical client", "desktop", "mobile", "mcp-save:logical", scope, true],
    ["another owner", "mcp", "desktop", "mcp-save:owner", { ...scope, owner: "other" }, true],
    ["another namespace", "mcp", "desktop", "mcp-save:namespace", { ...scope, namespace: "project" }, true],
  ];
  for (const [name, client, deniedClient, sessionId, target, visible] of cases) {
    await t.test(name, async () => {
      const message = { id: name, role: "user", content: "Petrel nesting notes", occurredAtMs: 1000 };
      const key = { scope, client, sessionId, eventId: name, payloadDigest: "a".repeat(64) };
      assert.equal((await work.uow.run(scope.owner, { pauseLock: true },
        tx => raw.archive(tx, key, [message]))).archived, 1);
      const read = () => work.uow.run(scope.owner, { readOnly: true }, async tx => {
        const { items } = await raw.listRaw(tx, selection, { cursor: null, limit: 20 });
        const row = await work.port.read(tx, scope, getState =>
          findVisibleSource(getState(), scope, { client, sessionId, messageId: name }));
        return [items.some(({ messageId }) => messageId === name), !!row];
      });
      assert.deepEqual(await read(), [true, true], "before denial");
      await work.uow.run(target.owner, { pauseLock: true }, tx => work.port(tx, target, true, state => {
        assert.equal(denyForgottenSource(state, target.namespace, { client: deniedClient, sessionId, messageId: name }), true);
      }));
      assert.deepEqual(await read(), [visible, visible], "after denial");
    });
  }
});
