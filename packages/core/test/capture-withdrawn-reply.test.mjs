import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { aliasTodo, checkAlias, checkLegacy, legacyCuts, identityTodo } from "./helpers/capture-withdrawn-reply.mjs";
import { checkFinishRace, finishCases, finishRace } from "./helpers/capture-withdrawn-reply.mjs";
import { mergeExtraction } from "../src/service/capture.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const actor = { kind: "mcp", client: null, sessionId: null };
const event = { client: "desktop", sessionId: "journal", eventId: "entry" };
const message = (id, content, occurredAtMs = 10) => ({ id, content, role: "user", occurredAtMs });
const report = message("report", "The diving gear is in the sandstone shed.");
const neighbour = message("map", "The ferry leaves from the north pier.", 11);
const stale = "This answer came from the original request.";
const fact = (content, index) => ({ content, sourceIndices: [index], kind: "fact", confidence: 0.9 });

for (const timing of ["reply", "batch", "embedding", "commit", "keep"]) {
  for (const label of ["correct", "wrong", "receipt only", "alias"]) {
    const name = `${timing} / ${label} discards all outputs of a withdrawn request`;
    test(name, async () => {
      const selection = label === "alias" ? { ...event, sessionId: "mcp-save:journal" } : event;
      const receipt = { client: selection.client, sessionId: selection.sessionId, messageId: report.id,
        role: report.role, occurredAtMs: report.occurredAtMs };
      const f = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: { receipts: [receipt] } });
      f.storage.capabilities.fingerprintKey = true;
      const service = createMemoryService(f.deps);
      const prior = await service.save(scope, label === "receipt only" || label === "alias"
        ? "A second boat has arrived." : report.content, actor, "fact", { receipt });
      assert.equal(prior.status, "saved");
      let forgotten = false;
      // Model the storage port independently of passage matching and Raw.
      f.storage.suppressions.receiptWithheld = async (tx, _, source) =>
        forgotten && source.messageId === receipt.messageId && source.sessionId === receipt.sessionId;
      async function withdraw() {
        if (forgotten) return;
        assert.equal((await service.forget(scope, prior.item.id, actor)).status, "forgotten");
        forgotten = true;
      }
      const requests = [], late = [], batches = [];
      f.hooks.model = async (_, request) => {
        requests.push(structuredClone(request));
        if (timing === "reply") await withdraw();
        return { items: requests.length === 1
          ? [fact(report.content, label === "correct" ? 0 : 1), fact(stale, 1)]
          : [fact(neighbour.content, 0)] };
      };
      const gate = f.deps.gate.assertOpen;
      let dispatches = 0;
      f.deps.gate.assertOpen = async (owner, phase) => {
        if (timing === "batch" && phase === "dispatch" && ++dispatches === 2) await withdraw();
        return gate(owner, phase);
      };
      f.hooks.embed = async texts => {
        batches.push(texts);
        if (forgotten) late.push(...texts);
        if (timing === "embedding") await withdraw();
        if (timing === "commit") f.hooks.beforeRun = async () => {
          f.hooks.beforeRun = undefined;
          await withdraw();
        };
      };
      assert.equal((await service.enqueueCapture(scope, { ...selection, messages: [report, neighbour] })).status, "accepted");
      const result = await service.runCapture(scope, selection);
      assert.equal(result.status, "done", JSON.stringify(result));
      const finish = f.mutations.find(m => m.method === "capture.finish").args[1];
      assert.deepEqual(requests[0].input.messages.map(m => m.content), [report.content, neighbour.content]);
      if (timing === "keep") {
        assert.equal(requests.length, 1);
        assert.deepEqual(batches, [[report.content.toLowerCase(), stale.toLowerCase()]]);
        assert.deepEqual(finish.map(item => item.content), [report.content, stale]);
        return;
      }
      assert.ok(forgotten);
      assert.equal(requests.length, 2);
      assert.ok(!JSON.stringify(requests[1]).includes(report.content));
      assert.deepEqual(requests[1].input.messages, [{ index: 0, role: "user", content: neighbour.content }]);
      assert.deepEqual(late, [neighbour.content.toLowerCase()]);
      assert.deepEqual(finish.map(item => [item.content, item.receipts.map(r => r.messageId)]), [[neighbour.content, [neighbour.id]]]);
      assert.deepEqual(f.committed(scope.owner).rows.map(row => row.text), [neighbour.content]);
      const reopened = createMemoryService(f.deps);
      assert.equal(result.result.memories.length, 1);
      const read = await reopened.read(scope, { type: "memory", id: result.result.memories[0].id });
      assert.equal(read.item.text, neighbour.content);
    });
  }
}

test("duplicate candidates retain all producing segment indices", () => {
  const request = { sourceIndices: [0], policy: { sourceCount: 1, itemLimit: 5 } };
  const output = { items: [fact(neighbour.content, 0)] };
  const merged = mergeExtraction([output, output], [request, request]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].producers, new Set([0, 1]));
});

test("a shrinking request exhausts the send budget without a partial finish", async () => {
  const f = serviceFake({ writes: true, capture: true, rawArchive: true });
  const service = createMemoryService(f.deps);
  const messages = Array.from({ length: 13 }, (_, i) => message(String(i), `Parcel number ${i}.`, i));
  let sent = 0;
  f.storage.capture.deniedModelPositions = async (_, key, batch) =>
    batch.flatMap(({ id }, index) => Number(id) < sent ? [index] : []);
  f.hooks.model = (_, { input }) => {
    assert.deepEqual(input.messages.map(m => m.content), messages.slice(sent).map(m => m.content));
    sent++;
    return { items: [fact(stale, 1)] };
  };
  await service.enqueueCapture(scope, { ...event, messages });
  assert.deepEqual(await service.runCapture(scope, event), { status: "failed", code: "ingest_inputs_changed" });
  assert.equal(sent, 12);
  assert.equal(f.mutations.find(m => m.method === "capture.abandon").args[1].retryable, true);
  assert.ok(!f.mutations.some(m => m.method === "capture.finish"));
  assert.deepEqual(f.committed(scope.owner).rows, []);
  assert.deepEqual(f.archived(scope.owner), []);
});

for (const churn of [false, true]) test(churn ? "background capture blocks at the finish bound" :
  "background capture advances past a reply withdrawn in flight", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async t => {
  const { advanceCapture } = await import("../../../packaging/core-local/capture-progress.mjs");
  const { dispatchCapture } = await import("../../../packaging/core-local/capture-dispatch.mjs");
  const { cursorSource, openWorkerSource, sourceBudget } = await import("../../../packaging/core-local/capture-source.mjs");
  const { bindRoot, initializeSession, loadIdentity, readSession } = await import("../../../packaging/core-local/capture-state.mjs");
  const { privateDirectory } = await import("../../../integrations/client/private-state.mjs");
  const root = await mkdtemp(join(tmpdir(), "capture-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = "claude-code";
  const options = { stateRoot: join(root, "state"), identityKeyPath: join(root, "identity.key"),
    authority: { client, namespace: { projectId: "synthetic-project" }, storeId: "store", targetId: "target",
      expectedNamespaceGeneration: "initial" } };
  const context = { formatAuthority: null, sessionId: "journal", pluginRoot: root, sourcePath: join(root, "transcript.jsonl") };
  const operation = { signal: AbortSignal.timeout(30_000), check() { this.signal.throwIfAborted(); }, remaining: () => 30_000 };
  const transcript = [report, neighbour].map(({ id, content }) =>
    JSON.stringify({ type: "user", uuid: id, message: { content } }) + "\n").join("");
  await privateDirectory(options.stateRoot);
  await writeFile(options.identityKeyPath, "b".repeat(64), { mode: 0o600 });
  await writeFile(context.sourcePath, transcript, { mode: 0o600 });
  const identity = await loadIdentity(options, context, operation);
  await bindRoot(options, identity, true, operation);
  const bytes = sourceBudget(operation);
  const opened = await openWorkerSource(context, operation, bytes);
  t.after(() => opened.close());
  await initializeSession(identity, { version: "local-raw-cursor-v1", sessionKey: identity.sessionKey,
    wireSessionId: identity.wireSessionId, authorityCommitment: identity.authorityCommitment,
    epoch: 0, offset: 0, issuedOrdinal: 0, source: await cursorSource(identity, opened, 0),
    selection: { ownSkillTurn: false, awaitingUserBoundary: false }, pending: null, blockedReason: null });
  const cursor = await readSession(identity, client);
  const f = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: {} });
  f.storage.capabilities.fingerprintKey = true;
  const race = finishRace(f.storage, scope, "continuous");
  const service = createMemoryService(churn ? { ...f.deps, storage: race.storage } : f.deps);
  if (churn) f.hooks.embed = () => race.arm();
  const prior = churn ? null : await service.save(scope, report.content, actor);
  const seen = [];
  f.hooks.model = async (_, { input }) => {
    const [{ content }] = input.messages;
    seen.push(content);
    if (prior && content === report.content) assert.equal((await service.forget(scope, prior.item.id, actor)).status, "forgotten");
    return { items: [fact(content, 0)] };
  };
  const result = await advanceCapture({ options, identity, context, operation, opened, bytes, cursor,
    dispatch: (selection, input, recovering) => dispatchCapture(service, scope, selection, input, operation.signal, recovering) });
  if (churn) {
    race.verify();
    assert.deepEqual(result, { status: "blocked", reason: "capture_refused" });
    assert.equal(cursor.pending.state, "blocked");
    assert.deepEqual(f.mutations.find(m => m.method === "capture.abandon").args[1],
      { code: "ingest_inputs_changed", retryable: true });
    assert.deepEqual(f.committed(scope.owner).rows, []);
    assert.deepEqual(f.archived(scope.owner), []);
    return;
  }
  assert.equal(result.status, "progress", JSON.stringify(result));
  assert.equal(cursor.pending, null);
  assert.equal(cursor.offset, Buffer.byteLength(transcript));
  assert.deepEqual(seen, [report.content, neighbour.content]);
  assert.deepEqual(f.committed(scope.owner).rows.map(row => row.text), [neighbour.content]);
});

test("only the affected request is rebuilt and sized again", async () => {
  const f = serviceFake({ writes: true, capture: true });
  const third = message("third", "The freight yard is paved with cobblestones.", 12);
  const calls = [], sizes = [];
  let withdrawn = false;
  f.deps.model.countTokens = text => {
    if (withdrawn) sizes.push(text);
    return JSON.parse(text).input.messages.length * 2400;
  };
  f.storage.capture.deniedModelPositions = async (_, key, batch) =>
    batch.flatMap(({ id }, i) => withdrawn && id === report.id ? [i] : []);
  f.hooks.model = (_, { input }) => {
    calls.push(input.messages.map(m => m.content));
    if (calls.length === 2) withdrawn = true;
    return { items: [fact(input.messages[0].content, input.messages.length - 1)] };
  };
  const service = createMemoryService(f.deps);
  await service.enqueueCapture(scope, { ...event, messages: [report, neighbour, third] });
  const done = await service.runCapture(scope, event);
  assert.equal(done.status, "done");
  assert.deepEqual(calls, [[report.content, neighbour.content], [third.content], [neighbour.content]]);
  assert.ok(sizes.length && sizes.every(text => !text.includes(report.content)));
  assert.deepEqual(f.committed(scope.owner).rows.map(row => row.text).sort(), [third.content, neighbour.content].sort());
});

test("expiry while replacing a withdrawn reply leaves the claim retryable", async () => {
  const f = serviceFake({ writes: true, capture: true });
  let expired = false, withdrawn = false;
  f.hooks.monotonicMs = () => expired ? 40_000 : 0;
  f.hooks.gate = phase => { if (withdrawn && phase === "pre-send") expired = true; };
  f.storage.capture.deniedModelPositions = async () => withdrawn ? [0] : [];
  f.hooks.model = () => {
    withdrawn = true;
    return { items: [fact(stale, 1)] };
  };
  const service = createMemoryService(f.deps);
  await service.enqueueCapture(scope, { ...event, messages: [report, neighbour] });
  assert.deepEqual(await service.runCapture(scope, event), { status: "failed", code: "ingest_inputs_changed" });
  assert.equal(f.mutations.find(m => m.method === "capture.abandon").args[1].retryable, true);
  assert.deepEqual(f.committed(scope.owner).rows, []);
});

for (const timing of ["embedding", "commit", "Raw fallback"]) for (const alias of [false, true]) {
  test(`Memory withdrawal / ${timing} / ${alias ? "alias" : "receipt only"}`, async () => {
    const { createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs");
    const { checkWithdrawal } = await import("./helpers/capture-withdrawn-reply.mjs");
    const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
    const stored = async () => (await storage.harness.dump())[0].rows
      .flatMap(({ row: { id, text } }) => text === null ? [] : [{ id, text }]);
    await checkWithdrawal({ storage, owner: "fixture", reopen: async () => storage, stored },
      "no earlier Raw", alias, timing);
  });
}

for (const scenario of finishCases) {
  test("Fake finish / " + scenario, async () => {
    const f = serviceFake({ writes: true, capture: true, rawArchive: true, hasKey: false });
    await checkFinishRace({ storage: f.storage, owner: scope.owner, stored: () => f.committed(scope.owner).rows }, scenario);
  });
  test("Memory finish / " + scenario, async () => {
    const { createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs");
    const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
    await checkFinishRace({ storage, owner: "fixture",
      stored: async () => (await storage.harness.dump())[0].rows.map(({ row }) => row) }, scenario);
  });
}

test("a time window first reported by the finish source snapshot withdraws the whole reply", async () => {
  const f = serviceFake({ writes: true, capture: true, rawArchive: true });
  const service = createMemoryService(f.deps);
  const requests = [];
  // Isolate the snapshot from the independent eligibility assertion.
  f.hooks.eligible = batch => batch.map((_, i) => i);
  f.hooks.model = (_, request) => {
    requests.push(request);
    return { items: requests.length === 1 ? [fact(report.content, 1)] : [fact(neighbour.content, 0)] };
  };
  f.hooks.embed = () => {
    f.hooks.embed = undefined;
    f.seedFact({ ...scope, kind: "window", origin: "forget", actionId: "window",
      client: event.client, window: { startMs: 10, endMs: 11 } });
  };
  await service.enqueueCapture(scope, { ...event, messages: [report, neighbour] });
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.equal(requests.length, 2);
  assert.ok(!JSON.stringify(requests[1]).includes(report.content));
  assert.deepEqual(f.archived(scope.owner), [neighbour]);
  assert.deepEqual(f.committed(scope.owner).rows.map(row => row.text), [neighbour.content]);
});

test("Fake Raw fallback after a receipt forget during embedding and a failed retry", async () => {
  const receipt = { client: event.client, sessionId: event.sessionId, messageId: report.id,
    role: report.role, occurredAtMs: report.occurredAtMs };
  const f = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: { receipts: [receipt] } });
  f.storage.capabilities.fingerprintKey = true;
  const service = createMemoryService({ ...f.deps, config: { rawCapture: { onModelFailure: true } } });
  const prior = await service.save(scope, "The marina opens early.", actor, "fact", { receipt });
  const calls = [];
  let forgotten = false;
  f.storage.suppressions.receiptWithheld = async (_, target, source) => forgotten && source.messageId === report.id;
  f.hooks.model = (_, { input }) => {
    calls.push(input.messages.map(m => m.content));
    if (forgotten) throw new Error("extraction failed");
    return { items: [fact(report.content, 1)] };
  };
  f.hooks.embed = async () => {
    assert.equal((await service.forget(scope, prior.item.id, actor)).status, "forgotten");
    forgotten = true;
  };
  await service.enqueueCapture(scope, { ...event, messages: [report, neighbour] });
  const result = await service.runCapture(scope, event);
  assert.deepEqual(calls, [[report.content, neighbour.content], [neighbour.content]]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(result.result.memories, []);
  assert.deepEqual(f.archived(scope.owner), [neighbour]);
});

for (const stage of ["resend", "re-embedding"]) {
  test("new denial at the dispatch gate before " + stage, async () => {
    const f = serviceFake({ writes: true, capture: true });
    const third = message("third", "The station has a brass clock.", 12);
    const calls = [], batches = [];
    let denied = false;
    f.hooks.gate = phase => {
      if (phase === "dispatch" && calls.length === (stage === "resend" ? 1 : 2)) denied = true;
    };
    f.storage.capture.deniedModelPositions = async (_, key, batch) => batch.flatMap(({ id }, i) =>
      (calls.length && id === report.id) || (denied && id === neighbour.id) ? [i] : []);
    f.hooks.model = (_, { input }) => {
      calls.push(input.messages.map(m => m.content));
      return { items: input.messages.map(({ content }, index) => fact(content, index)) };
    };
    f.hooks.embed = texts => { batches.push([...texts]); };
    const service = createMemoryService(f.deps);
    await service.enqueueCapture(scope, { ...event, messages: [report, neighbour, third] });
    const result = await service.runCapture(scope, event);
    assert.ok(denied);
    assert.deepEqual(calls, [[report.content, neighbour.content, third.content],
      ...(stage === "re-embedding" ? [[neighbour.content, third.content]] : []), [third.content]]);
    assert.deepEqual(batches, [[third.content.toLowerCase()]]);
    assert.equal(result.status, "done");
    assert.deepEqual(f.committed(scope.owner).rows.map(row => row.text), [third.content]);
  });
}

test("new denial at the dispatch gate before a failed resend narrows the Raw fallback", async () => {
  const receipt = { client: event.client, sessionId: event.sessionId, messageId: report.id,
    role: report.role, occurredAtMs: report.occurredAtMs };
  const f = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: { receipts: [receipt] } });
  f.storage.capabilities.fingerprintKey = true;
  const service = createMemoryService({ ...f.deps, config: { rawCapture: { onModelFailure: true } } });
  const prior = await service.save(scope, "The marina opens early.", actor, "fact", { receipt });
  assert.equal(prior.status, "saved");
  const third = message("third", "The station has a brass clock.", 12);
  const calls = [];
  let forgotten = false, denied = false;
  f.storage.suppressions.receiptWithheld = async (_, target, source) =>
    (forgotten && source.messageId === report.id) || (denied && source.messageId === neighbour.id);
  f.hooks.gate = phase => {
    if (phase === "dispatch" && forgotten) denied = true;
  };
  f.hooks.model = async (_, { input }) => {
    calls.push(input.messages.map(m => m.content));
    if (calls.length > 1) throw new Error("extraction failed");
    assert.equal((await service.forget(scope, prior.item.id, actor)).status, "forgotten");
    forgotten = true;
    return { items: [fact(stale, 2)] };
  };
  await service.enqueueCapture(scope, { ...event, messages: [report, neighbour, third] });
  const result = await service.runCapture(scope, event);
  assert.deepEqual(calls, [[report.content, neighbour.content, third.content], [third.content]]);
  assert.equal(result.status, "done");
  assert.deepEqual(f.archived(scope.owner), [third]);
  assert.deepEqual(result.result.memories, []);
  assert.deepEqual(f.committed(scope.owner).rows, []);
});

async function memoryFixture() {
  const { createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs");
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
  const stored = async () => (await storage.harness.dump())[0].rows
    .flatMap(({ row: { id, text } }) => text === null ? [] : [{ id, text }]);
  return { reopen: async () => storage, stored };
}

for (const scenario of ["oracle", "reuse"]) {
  test("Memory / " + scenario, { todo: aliasTodo }, async t => {
    const { reopen, stored } = await memoryFixture();
    await checkAlias({ storage: await reopen(), owner: "fixture", stored, reopen }, scenario);
  });
}

for (const scenario of ["legacy", "reopen"]) for (const cut of legacyCuts) {
  test(`Memory / ${scenario} / ${cut}`, { todo: identityTodo }, async t => {
    const { reopen, stored } = await memoryFixture();
    await checkLegacy({ storage: await reopen(), owner: "fixture", stored,
      reopen: scenario === "reopen" ? reopen : undefined }, cut);
  });
}
