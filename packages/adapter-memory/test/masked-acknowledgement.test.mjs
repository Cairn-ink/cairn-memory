import assert from "node:assert/strict";
import { test } from "node:test";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { clock, absent } from "../../core/test/helpers/masked-dependents.mjs";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "ack", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const session = { client: "fixture", sessionId: "messages" };
const contact = "The harbor contact is captain@example.net.";
const clean = "Gulls nest in the dunes.";
const note = "The harbor gates open at sunrise.";
const replacement = "Harbor gates close after sunset.";
const marked = "The harbor contact is [REDACTED].";
const hostRequest = { key: "acknowledgement", fingerprint: "same-request" };

async function fixture(afterSave, initiallyMarked = true) {
  const storage = createMemoryAdapter({ hostWriteHooks: true, capabilities: {
    supersession: true, conflictEdges: true, rawArchive: true, inspect: true, fingerprintKey: true,
  } });
  const corrections = [];
  let replay, replays = 0;
  const service = createMemoryService({
    storage, clock, gate: { assertOpen() {} }, config: { explicitWindowFence: { enabled: false } },
    tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, call: assert.fail },
    embedder: { model: "fixture", dimensions: 1, embed: async inputs => inputs.map(() => Float32Array.of(1)) },
    hostWriteHooks: syntheticHooks({
      async onCorrect(_tx, { affectedMessages }) { corrections.push(affectedMessages); },
      async beforeSave(tx, { request }) {
        if (!request || !replay) return { status: "proceed" };
        assert.deepEqual(request, hostRequest);
        replays++;
        return { status: "replay", result: replay };
      },
      async onSave(tx, { request, memory, status }) {
        afterSave?.();
        if (request) replay = { status, memory, indexRevision: 1 };
      },
    }),
  });
  const digest = await hostedV1Digest(marked);
  const mark = () => storage.harness.seedFact(scope.owner, { ...scope, actionId: "marked", origin: "forget", kind: "text",
    mode: "exact", text: { digests: [digest], maskedSpans: 1 } });
  if (initiallyMarked) await mark();
  await service.importRawMessages(scope, [{ ...session, messages: [contact, clean].map((content, i) =>
    ({ id: "turn" + i, role: "user", occurredAtMs: 1, content })) }]);
  const receipt = n => ({ ...session, messageId: "turn" + n, role: "user", occurredAtMs: 1 });
  const save = (text, n, request) => service.save(scope, text, source, "fact", { receipt: receipt(n), hostRequest: request });
  const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
  return { mark, storage, service, receipt, save, dump, corrections, replays: () => replays };
}

function suppressed(output, ids) {
  assert.equal(output.status, "suppressed");
  assert.ok(Object.keys(output).every(field => field === "status" || field === "indexRevision"));
  absent(output, [...ids, note, replacement, contact, "turn0", "relations"], "write acknowledgement");
}

test("masked save, same host request, duplicate and correction retain rows and release no identities", async () => {
  const f = await fixture();
  const twin = await f.save("The coastal trail has a new lookout.", 1);
  assert.equal(twin.status, "saved");
  assert.equal(twin.item.text, "The coastal trail has a new lookout.");
  const result = await f.save(note, 0, hostRequest);
  const row = (await f.dump()).find(row => row.text === note);
  assert.ok(row);
  const ids = [row.id, twin.item.id];
  suppressed(result, ids);
  suppressed(await f.save(note, 0, hostRequest), ids);
  assert.equal(f.replays(), 1);
  suppressed(await f.save(note, 0), ids);
  assert.equal((await f.dump()).length, 2);
  const corrected = await f.service.correct(scope, row.id, row.revision, replacement, source, { receipt: f.receipt(0) });
  assert.equal(corrected.status, "not_found");
  absent(corrected, [...ids, note, replacement, contact], "hidden correction target");
  const written = await f.service.correct(scope, twin.item.id, twin.item.revision, replacement, source, { receipt: f.receipt(0) });
  suppressed(written, ids);
  const stored = (await f.dump()).find(item => item.id === twin.item.id);
  assert.equal(stored.text, replacement);
  assert.ok(stored.revision > twin.item.revision);
});

test("correction admission still refuses an original-text hit", async () => {
  const f = await fixture();
  const { item } = await f.save(note, 1);
  assert.ok(item);
  await f.storage.harness.seedFact(scope.owner, { ...scope, actionId: "original", origin: "forget", kind: "text",
    mode: "exact", text: { digests: [await coreDigest(note)] } });
  const response = await f.service.correct(scope, item.id, item.revision, replacement, source);
  assert.equal(response.status, "not_found");
  absent(response, [item.id, note, replacement], "original admission");
  assert.equal((await f.dump()).find(row => row.id === item.id).text, note);
});

test("a transient mask key failure withholds a save and recovery restores the same row", async t => {
  let outage = false, attempts = 0;
  const f = await fixture(() => { outage = true; });
  const normal = f.storage.keys.retainedDigesters.bind(f.storage.keys);
  t.mock.method(f.storage.keys, "retainedDigesters", async owner => {
    if (outage) { attempts++; throw new Error("temporary provider failure"); }
    return normal(owner);
  });
  const result = await f.save(note, 1);
  const row = (await f.dump()).find(item => item.text === note);
  assert.ok(row);
  suppressed(result, [row.id]);
  assert.ok(attempts > 0);
  outage = false;
  const recovered = await f.service.read(scope, { type: "memory", id: row.id });
  assert.equal(recovered.status, "found");
  assert.equal(recovered.item.text, note);
  assert.equal(recovered.item.id, row.id);
});

// Object visibility and write admission are separate.
function markAfterCommit(f) {
  const run = f.storage.uow.run.bind(f.storage.uow);
  f.storage.uow.run = async (...args) => {
    const result = await run(...args);
    if (!args[1].readOnly && ["saved", "restored"].includes(result?.status)) {
      f.storage.uow.run = run;
      await f.mark();
    }
    return result;
  };
}

const target = item => ({ id: item.id, expectedRevision: item.revision });
for (const kind of ["replaces", "contradicts"]) {
  for (const when of ["before", "after", "clean"]) {
    test(kind + " target, mask " + when, async () => {
      const f = await fixture(undefined, false);
      const { item } = await f.save(note, 0);
      if (when === "before") await f.mark();
      if (when === "after") markAfterCommit(f);
      const relations = kind === "replaces" ? { replaces: target(item) } : { contradicts: [target(item)] };
      const result = await f.service.save(scope, replacement, source, "fact", { relations });
      if (when !== "clean") absent(result, [item.id, note, contact], "relation target");
      if (when === "before") {
        assert.equal(result.status, "not_found");
        assert.equal((await f.dump()).length, 1);
        return;
      }
      assert.equal(result.status, "saved");
      assert.equal(result.item.text, replacement);
      assert.deepEqual(result.relations, {
        replaced: kind === "replaces" && when === "clean" ? item.id : null,
        contradicts: kind === "contradicts" && when === "clean" ? [item.id] : [],
      });
    });
  }
}

for (const when of ["before", "after", "clean", "original", "automatic"]) {
  test("restore admission and acknowledgement, " + when, async () => {
    const f = await fixture(undefined, false);
    const { item } = await f.save(note, 0);
    const next = await f.service.save(scope, replacement, source, "fact", { relations: { replaces: target(item) } });
    assert.equal(next.relations.replaced, item.id);
    const previous = async () => (await f.dump()).find(row => row.id === item.id);
    const row = await previous();
    assert.equal(row.historical, true);
    if (when === "original") {
      await f.storage.harness.seedFact(scope.owner, { ...scope, actionId: "original", origin: "forget", kind: "text",
        mode: "exact", text: { digests: [await coreDigest(note)] } });
    }
    if (when === "after") markAfterCommit(f);
    if (when === "before" || when === "automatic") await f.mark();
    const response = when === "automatic" ? await f.service.forget(scope, next.item.id, source)
      : await f.service.restore(scope, item.id, row.revision, source);
    assert.equal((await previous()).historical, when === "original" || when === "before");
    if (when === "clean") {
      assert.equal(response.status, "restored");
      assert.equal(response.item.id, item.id);
      assert.equal(response.item.text, note);
    } else {
      absent(response, [item.id, next.item.id, note, contact, replacement], "restore");
      if (when === "original" || when === "before") assert.equal(response.status, "not_found");
      else if (when === "automatic") assert.equal(response.status, "forgotten");
      else suppressed(response, [item.id, next.item.id]);
    }
  });
}

test("an unavailable target key prevents a relation until recovery", async t => {
  const f = await fixture();
  const { item } = await f.save(note, 1);
  const normal = f.storage.keys.retainedDigesters.bind(f.storage.keys);
  let offline = true, attempts = 0;
  const original = f.storage.fence.assertVisible.bind(f.storage.fence);
  let checking = false;
  t.mock.method(f.storage.fence, "assertVisible", async (...args) => {
    checking = true;
    try { return await original(...args); } finally { checking = false; }
  });
  t.mock.method(f.storage.keys, "retainedDigesters", async owner => {
    if (checking && offline) { attempts++; throw new Error("temporary key failure"); }
    return normal(owner);
  });
  const save = () => f.service.save(scope, replacement, source, "fact", { relations: { replaces: target(item) } });
  const denied = await save();
  assert.ok(attempts > 0);
  assert.equal(denied.status, "not_found");
  absent(denied, [item.id, note, replacement], "unavailable relation");
  assert.equal((await f.dump()).length, 1);
  offline = false;
  const saved = await save();
  assert.equal(saved.status, "saved");
  assert.equal(saved.relations.replaced, item.id);
});

for (const original of [true, false]) {
  test("correction admission after preflight, original hit " + original, async () => {
    const f = await fixture(undefined, false);
    const { item } = await f.save(note, 0);
    const run = f.storage.uow.run.bind(f.storage.uow);
    f.storage.uow.run = async (...args) => {
      const result = await run(...args);
      if (result?.previous) {
        f.storage.uow.run = run;
        if (original) await f.storage.harness.seedFact(scope.owner, { ...scope, actionId: "text",
          origin: "forget", kind: "text", mode: "exact", text: { digests: [await coreDigest(note)] } });
        else await f.mark();
      }
      return result;
    };
    const result = await f.service.correct(scope, item.id, item.revision, replacement, source);
    assert.equal(result.status, original ? "not_found" : "suppressed");
    assert.deepEqual(f.corrections.map(messages => messages.map(({ client, sessionId, messageId }) =>
      ({ client, sessionId, messageId }))), original ? [] : [[{ ...session, messageId: "turn0" }]]);
    absent(result, [item.id, note, replacement, contact], "correction admission");
    assert.equal((await f.dump()).find(row => row.id === item.id).text, original ? note : replacement);
  });
}

// Install the fact in the writer after the target has already passed its
// object check. Only original evidence can veto the tentative restoration.
for (const automatic of [true, false]) for (const original of [true, false]) {
  test("restore commit, automatic " + automatic + ", original hit " + original, async t => {
    const f = await fixture(undefined, false);
    const { item } = await f.save(note, 0);
    const next = await f.service.save(scope, replacement, source, "fact", { relations: { replaces: target(item) } });
    const previous = async () => (await f.dump()).find(row => row.id === item.id);
    const before = await previous();
    const restore = f.storage.supersession.restore.bind(f.storage.supersession);
    const text = original ? { digests: [await coreDigest(note)] }
      : { digests: [await hostedV1Digest(marked)], maskedSpans: 1 };
    const spy = t.mock.method(f.storage.supersession, "restore", async (tx, ...args) => {
      const result = await restore(tx, ...args);
      assert.equal(result.outcome, "restored");
      await f.storage.suppressions.writeFact(tx, { ...scope, actionId: "restore", origin: "forget",
        kind: "text", mode: "exact", text }, "f".repeat(64));
      return result;
    });
    const response = automatic ? await f.service.forget(scope, next.item.id, source)
      : await f.service.restore(scope, item.id, before.revision, source);
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(response.status, automatic ? "forgotten" : original ? "not_found" : "suppressed");
    absent(response, [item.id, next.item.id, note, replacement, contact], "restore commit");
    const row = await previous();
    assert.equal(row.historical, original);
    if (!original) assert.ok(row.revision > before.revision);
  });
}

test("automatic restore declines a newly denied predecessor before mutating it", async t => {
  const f = await fixture(undefined, false);
  const { item } = await f.save(note, 0);
  const next = await f.service.save(scope, replacement, source, "fact", { relations: { replaces: target(item) } });
  const before = (await f.dump()).find(row => row.id === item.id);
  const erase = f.storage.memories.erase.bind(f.storage.memories);
  const digest = await coreDigest(note);
  t.mock.method(f.storage.memories, "erase", async (tx, ...args) => {
    const result = await erase(tx, ...args);
    await f.storage.suppressions.writeFact(tx, { ...scope, actionId: "blocked", origin: "forget",
      kind: "text", mode: "exact", text: { digests: [digest] } }, "a".repeat(64));
    return result;
  });
  const restore = t.mock.method(f.storage.supersession, "restore");
  const response = await f.service.forget(scope, next.item.id, source);
  assert.equal(response.status, "forgotten");
  absent(response, [item.id, next.item.id, note, replacement], "denied predecessor");
  assert.equal(restore.mock.callCount(), 0);
  assert.deepEqual((await f.dump()).find(row => row.id === item.id), before);
});
