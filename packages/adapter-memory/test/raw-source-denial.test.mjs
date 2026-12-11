import assert from "node:assert/strict";
import test from "node:test";
import { coreFingerprintLabels } from "@cairn-ink/core";
import { createRawPorts } from "../src/raw.mjs";
import { denyForgottenSource } from "../src/receipt-read-safety.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

test("Memory Raw reads and source lookup honor a retained address denial", async t => {
  const work = createUnitOfWork({});
  const { raw, findVisibleSource, visibleRawRows } =
    createRawPorts(work, { userKey: async () => null }, async () => [], coreFingerprintLabels);
  const scope = { owner: "owner", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const source = { client: "client", sessionId: "session", messageId: "message" };
  const message = { id: source.messageId, role: "user", content: "Petrel nesting notes", occurredAtMs: 1000 };
  const page = { cursor: null, limit: 10 };
  const read = body => work.uow.run(scope.owner, { readOnly: true }, body);
  const write = body => work.uow.run(scope.owner, { pauseLock: true }, body);
  assert.equal((await write(tx => raw.archive(tx, { scope, client: source.client, sessionId: source.sessionId,
    eventId: message.id, payloadDigest: "a".repeat(64) }, [message]))).archived, 1);

  const list = () => read(tx => raw.listRaw(tx, selection, page));
  const { items: [{ ref }] } = await list();
  const checks = {
    "Raw list": async () => (await list()).items.map(({ ref }) => ref.id),
    "Raw search": async () =>
      (await read(tx => raw.raw(tx, selection, "petrel", "search", page))).segments.map(({ ref }) => ref.id),
    "Raw fetch by ref": () => read(tx => work.port.read(tx, scope, async getState =>
      (await visibleRawRows(getState(), selection, [ref])).map(({ ref }) => ref.id))),
    "Raw source lookup": () => read(tx => work.port.read(tx, scope, async getState => {
      const row = await findVisibleSource(getState(), scope, source);
      return row ? [row.ref.id] : [];
    })),
  };

  for (const check of Object.values(checks)) assert.deepEqual(await check(), [ref.id]);
  await write(tx => work.port(tx, scope, true, state => {
    assert.equal(state.facts.size, 0);
    assert.equal(state.rawRows.get(ref.id).content, message.content);
    assert.equal(denyForgottenSource(state, scope.namespace, source), true);
  }));
  assert.equal(await read(tx => work.port(tx, scope, false, state => state.forgottenSources.size)), 1);
  for (const [name, check] of Object.entries(checks)) {
    await t.test(name, async () => assert.deepEqual(await check(), []));
  }
});
