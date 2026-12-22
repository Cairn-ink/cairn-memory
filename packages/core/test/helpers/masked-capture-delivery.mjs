import assert from "node:assert/strict";
import { capabilities } from "../../src/index.mjs";
import { createMemoryService } from "../../src/service/index.mjs";
import { clock, openService } from "./masked-dependents.mjs";

const author = { kind: "mcp", client: null, sessionId: null };
const contact = "Mail the compass to azurite@example.org.";
const orchard = "The orchard keeps six copper trays.";
const note = "Celestial charts depict the solstice.";
const other = "Indigo archives open on Friday.";
const message = (id, content) => ({ id, content, role: "user", occurredAtMs: clock.nowMs() });
const serialize = value => JSON.stringify(value, (_, field) =>
  field instanceof Set || field instanceof Map ? [...field] : typeof field === "bigint" ? String(field) : field);
const item = (content, ...sourceIndices) => ({ content, kind: "fact", confidence: 0.9, sourceIndices });

function exclude(output, ...markers) {
  const data = serialize(output).toLowerCase();
  for (const marker of markers) assert.ok(!data.includes(marker.toLowerCase()), "exposed " + marker);
}

function spy(storage, scope, { items = [item(note, 0)], before, onEmbed, cards = false, noModel = false } = {}) {
  const calls = [], batches = [];
  const service = createMemoryService({
    storage, clock, config: { explicitWindowFence: { enabled: false }, documentCards: { enabled: cards } },
    documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId,
    gate: { async assertOpen(owner, phase) { await before?.(phase, calls.length, batches.length); } },
    tokens: { countTokens: () => 1 },
    model: noModel ? null : { model: "fixture", contextWindow: 32768, countTokens: () => 1,
      async call(...args) {
        calls.push(serialize(args));
        return { items: typeof items === "function" ? items(args[1]) : items };
      } },
    embedder: { model: "fixture", dimensions: 1536, async embed(...args) {
      batches.push(serialize(args));
      await onEmbed?.(batches.length);
      return args[0].map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
  });
  return { service, calls, batches };
}

async function forget(service, scope) {
  const seed = await service.save(scope, contact, author, "fact");
  assert.equal(seed.status, "saved");
  assert.equal((await service.forget(scope, seed.item.id, author)).status, "forgotten");
}

async function enqueue(service, scope, key, messages) {
  assert.equal((await service.enqueueCapture(scope, { ...key, messages })).status, "accepted");
}

function suppressed(output, ...markers) {
  assert.equal(output.status, "done");
  assert.deepEqual(output.result.memories, []);
  assert.equal(output.result.duplicateCount, 0);
  assert.ok(output.result.suppressedCount >= 1);
  exclude(output, ...markers, "outcome", "azurite@");
}

export async function checkCaptureDelivery(t, make) {
  await t.test("replay rechecks a retained completed key after forget", async t => {
    const { storage, scope } = await make(t);
    const { service, batches, calls } = spy(storage, scope);
    const key = { client: "desk", sessionId: "orchard", eventId: "event" };
    await enqueue(service, scope, key, [message("contact", contact)]);
    const done = await service.runCapture(scope, key);
    const [{ id }] = done.result.memories;
    assert.equal((await service.read(scope, { type: "memory", id })).status, "found");
    assert.deepEqual(await service.runCapture(scope, key), done);
    await forget(openService(storage), scope);
    assert.equal((await service.read(scope, { type: "memory", id })).status, "not_found");
    suppressed(await service.runCapture(scope, key), id, note);
    const claim = await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
      const admission = await storage.capture.load(tx, { scope, ...key });
      return storage.capture.claim(tx, admission.key, admission.messages, { leaseMs: 60000 });
    });
    assert.deepEqual(claim, { status: "rawReplay", result: done.result });
    assert.equal(calls.length, 1);
    assert.equal(batches.length, 1);
  });

  for (const client of ["desk", "mcp"]) {
    const alias = client === "desk" ? "mcp" : "desk";
    for (const masked of [true, false]) await t.test(client + " root, masked copy " + masked, async t => {
      const { storage, scope } = await make(t);
      const setup = openService(storage);
      await forget(setup, scope);
      const root = { client, sessionId: "mcp-save:root" };
      const clean = message("source", orchard);
      await enqueue(setup, scope, { ...root, client: alias, eventId: "alias" },
        [message(clean.id, masked ? contact : orchard)]);
      await setup.importRawMessages(scope, [{ ...root, messages: [clean] }]);
      await enqueue(setup, scope, { ...root, eventId: "root" }, [clean]);
      for (const mode of ["capture", "document", "direct"]) {
        const document = mode !== "capture";
        const { service, calls, batches } = spy(storage, scope, { cards: document, noModel: mode === "direct" });
        const key = { client, sessionId: mode, eventId: mode };
        await enqueue(service, scope, key, [clean]);
        const done = await service.runCapture(scope, key, { document });
        assert.equal(done.status, "done");
        if (masked) {
          exclude([calls, batches, done], orchard, contact, note, "azurite@", "outcome", "inserted");
          assert.deepEqual(done.result.memories, []);
          if (document) assert.deepEqual(done.result.cards, []);
        } else {
          if (mode !== "direct") {
            assert.ok(serialize(calls).includes(orchard));
            assert.ok(serialize(batches).includes(note.toLowerCase()));
            assert.equal(done.result.memories.length, 1);
          }
          if (document) {
            assert.ok(serialize(batches).includes(orchard));
            assert.equal(done.result.cards.length, 1);
          }
        }
      }
    });
  }

  for (const lateFact of [false, true]) for (const document of [false, true]) {
    await t.test(`a new mask after embedding, document ${document}, late fact ${lateFact}`, async t => {
      const { storage, scope, dump } = await make(t);
      const setup = openService(storage);
      const key = { client: "desk", sessionId: "garden", eventId: "report" };
      const turn = message("source", orchard);
      if (!lateFact) await forget(setup, scope);
      const mask = async () => {
        if (lateFact) await forget(setup, scope);
        await enqueue(setup, scope, { client: "mcp", sessionId: "mcp-save:parent", eventId: "alias" },
          [message(turn.id, contact)]);
      };
      const parent = { client: key.client, sessionId: "mcp-save:parent" };
      await setup.importRawMessages(scope, [{ ...parent, messages: [turn] }]);
      await enqueue(setup, scope, { ...parent, eventId: "original" }, [turn]);
      const { service, batches } = spy(storage, scope, { cards: document,
        onEmbed: n => n === (document ? 2 : 1) ? mask() : undefined });
      await enqueue(service, scope, key, [turn]);
      const done = await service.runCapture(scope, key, { document });
      assert.equal(batches.length, document ? 2 : 1);
      const row = (await dump()).find(row => row.text === note);
      const raw = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.capture.load(tx, { scope, ...key }));
      assert.equal(raw.messages[0].content, orchard);
      if (!lateFact) {
        assert.ok(row);
        suppressed(done, row.id, note);
        if (document) assert.deepEqual(done.result.cards, []);
        suppressed(await service.runCapture(scope, key), row.id, note);
        return;
      }
      assert.equal(row, undefined);
      function discarded(output) {
        assert.equal(output.status, "done");
        assert.deepEqual(output.result.memories, []);
        assert.equal(output.result.duplicateCount, 0);
        exclude(output, note, contact, "outcome", "azurite@");
      }
      discarded(done);
      if (document) assert.deepEqual(done.result.cards, []);
      discarded(await service.runCapture(scope, key));
    });
  }

  for (const same of [false, true]) await t.test("project fork, same session " + same, async t => {
    const { storage, scope } = await make(t);
    const setup = openService(storage);
    const parent = { client: "desk", sessionId: "garden", eventId: "parent" };
    const linked = message("address", contact);
    await enqueue(setup, scope, parent, [linked]);
    assert.equal((await setup.runCapture(scope, parent)).status, "done");
    await forget(setup, scope);
    const pg = storage.name === "postgres";
    const project = { owner: scope.owner, namespace: pg ? "garden" : "project\0garden" };
    const child = pg ? { ...storage, raw: undefined, sessionLineage: undefined,
      capabilities: capabilities({ ...storage.capabilities, rawArchive: false, sessionLineage: false }) } : storage;
    const { service, calls, batches } = spy(child, project, { items: [item(other, 0)] });
    const key = { ...parent, eventId: "fork", sessionId: same ? parent.sessionId : "fork" };
    await enqueue(service, project, key, [linked, message("independent", orchard)]);
    const result = await service.runCapture(project, key);
    exclude([calls, batches, result], contact, "azurite@");
    assert.ok(serialize(calls).includes(orchard));
    assert.ok(serialize(batches).includes(other.toLowerCase()));
    assert.equal(result.result.memories.length, 1);
    const [{ id }] = result.result.memories;
    assert.equal((await service.read(project, { type: "memory", id })).status, "found");
  });

  await t.test("duplicate result loses only its masked binding", async t => {
    const { storage, scope } = await make(t);
    const setup = openService(storage);
    const { service, calls, batches } = spy(storage, scope, { items: [item(note, 0), item(other, 1)] });
    const first = await setup.save(scope, note, author, "fact");
    const key = { client: "desk", sessionId: "duplicate", eventId: "duplicate" };
    await enqueue(service, scope, key, [message("source", contact), message("clear", orchard)]);
    const done = await service.runCapture(scope, key);
    assert.equal(done.result.duplicateCount, 1);
    assert.equal(done.result.memories[0].id, first.item.id);
    await forget(setup, scope);
    calls.length = batches.length = 0;
    const replay = await service.runCapture(scope, key);
    exclude([replay, calls, batches], first.item.id, note, "touched", "changed");
    assert.deepEqual(replay.result.memories, done.result.memories.slice(1));
    assert.equal(replay.result.suppressedCount, 1);
    assert.equal(replay.result.duplicateCount, 0);
  });

  for (const phase of ["post-send", "dispatch"]) await t.test("candidate source changes at " + phase, async t => {
    const { storage, scope } = await make(t);
    const setup = openService(storage);
    await forget(setup, scope);
    const key = { client: "desk", sessionId: "mcp-save:notice", eventId: "notice" };
    let changed = false;
    const { service, batches, calls } = spy(storage, scope, {
      items: ({ input }) => input.messages.length === 1 ? [item(other, 0)] : [item(note, 0, 1), item(other, 1)],
      async before(stage, requests) {
        if (!changed && requests && stage === phase) {
          changed = true;
          await enqueue(setup, scope, { ...key, client: "mcp", eventId: "late" }, [message("source", contact)]);
        }
      },
    });
    await enqueue(service, scope, key, [message("source", orchard), message("second", "The library opens at dusk.")]);
    const done = await service.runCapture(scope, key);
    assert.ok(changed);
    assert.equal(calls.length, 2);
    exclude(calls[1], orchard, contact);
    exclude([batches, done], note, contact);
    assert.ok(serialize(batches).includes(other.toLowerCase()));
    assert.equal(done.result.memories.length, 1);
  });
}
