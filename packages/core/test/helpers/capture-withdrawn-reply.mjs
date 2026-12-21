import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { CoreError, coreDigest } from "../../src/index.mjs";
import { factIncarnationBody } from "../../src/suppression-fact.mjs";
import { createMemoryService } from "../../src/service/index.mjs";

const actor = { kind: "mcp", client: null, sessionId: null };
const sha256Hex = text => createHash("sha256").update(text).digest("hex");
const clock = { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex,
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") };
const turn = (id, content, occurredAtMs) => ({ id, content, role: "user", occurredAtMs });
const report = turn("report", "The bicycle pump is behind the velvet curtain.", 1700000000000);
const adjacent = turn("other", "The footbridge crosses a tidal creek.", 1700000001000);
const priorText = "A bell rings once at noon.";
const fact = (content, index) => ({ kind: "fact", content, confidence: 0.9, sourceIndices: [index] });

export async function checkMissingEvidence(storage, owner) {
  const service = createMemoryService({ storage, clock, config: {}, tokens: { countTokens: () => 1 },
    gate: { async assertOpen() {} }, embedder: { model: "fixture", dimensions: 1536,
      async embed(texts) { return texts.map(() => Float32Array.of(1, ...new Array(1535).fill(0))); } } });
  const receipt = { client: "desktop", sessionId: "field", messageId: report.id,
    role: report.role, occurredAtMs: report.occurredAtMs };
  const result = await service.save({ owner, namespace: null }, priorText, actor, "fact", { receipt });
  assert.equal(result.status, "suppressed");
}

export async function checkWithdrawal({ storage, owner, reopen, stored, claim, spanCode, attach }, label, alias, timing = "reply") {
  const scope = { owner, namespace: null };
  const event = { client: "desktop", sessionId: alias ? "mcp-save:field" : "field", eventId: "pair" };
  const receipt = { client: alias && label === "no earlier Raw" ? "mcp" : event.client, sessionId: event.sessionId, messageId: report.id,
    role: report.role, occurredAtMs: report.occurredAtMs };
  const fallback = timing === "Raw fallback";
  const requests = [], late = [], finished = [], archived = [];
  let prior, service, forgotten = false;
  let beforeCommit = false;
  async function withdraw() {
    assert.equal((await service.forget(scope, prior.item.id, actor)).status, "forgotten");
    forgotten = true;
  }
  const open = db => createMemoryService({
    storage: { ...db, raw: { ...db.raw, archive(tx, key, messages, ...args) {
      archived.push(...messages);
      return db.raw.archive(tx, key, messages, ...args);
    } }, uow: { ...db.uow, async run(...args) {
      if (beforeCommit) {
        beforeCommit = false;
        await withdraw();
      }
      return db.uow.run(...args);
    } }, capture: { ...db.capture, async finish(tx, token, items, options) {
      finished.push(items);
      return db.capture.finish(tx, token, items, options);
    } } },
    clock, config: { rawCapture: { onModelFailure: fallback } }, tokens: { countTokens: () => 1 }, gate: { async assertOpen() {} },
    model: { model: "fixture", contextWindow: 16384, countTokens: () => 1,
      async call(stage, request) {
        assert.equal(stage, "extract");
        requests.push(structuredClone(request));
        if (!forgotten) {
          if (timing === "reply") await withdraw();
          return { items: [fact(report.content, label === "correct" ? 0 : 1), fact("Old neighbour summary.", 1)] };
        }
        if (fallback) throw new Error("extraction failed");
        return { items: [fact(adjacent.content, 0)] };
      } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      if (forgotten) late.push(...texts);
      else if (requests.length) {
        if (fallback || timing === "embedding") await withdraw();
        if (timing === "commit") beforeCommit = true;
      }
      return texts.map(text => {
        const vector = new Float32Array(1536);
        vector[text === adjacent.content.toLowerCase() ? 1 : 0] = 1;
        return vector;
      });
    } },
  });
  service = open(storage);
  if (label !== "no earlier Raw") {
    const key = { scope, ...event, eventId: "archive", payloadDigest: sha256Hex(report.content) };
    const archived = await storage.uow.run(owner, { pauseLock: true }, tx => storage.raw.archive(tx, key, [report]));
    assert.equal(archived.archived, 1);
  }
  prior = await service.save(scope, priorText, actor, "fact", { receipt });
  if (label === "no earlier Raw" && storage.name === "postgres") {
    // The public PostgreSQL path cannot create a receipt without source evidence.
    // Reproduce a hosted receipt at the storage boundary without creating Raw.
    assert.equal(prior.status, "suppressed");
    assert.deepEqual(await stored(), []);
    prior = await service.save(scope, priorText, actor, "fact");
    assert.equal(prior.status, "saved");
    await attach(prior.item.id, receipt);
  }
  assert.equal(prior.status, "saved");
  assert.equal((await service.enqueueCapture(scope, { ...event, messages: [report, adjacent] })).status, "accepted");
  const result = await service.runCapture(scope, event);
  const retryInput = [{ index: 0, role: "user", content: adjacent.content }];
  if (fallback) {
    assert.ok(forgotten);
    assert.deepEqual(requests.slice(1).map(r => r.input.messages), [retryInput]);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(result.code, "extraction_failed");
    assert.deepEqual(archived.map(m => [m.id, m.content]), [[adjacent.id, adjacent.content]]);
    assert.deepEqual(finished, [[]]);
    assert.deepEqual(late, []);
    assert.deepEqual(await stored(), []);
    await reopen();
    assert.deepEqual(await stored(), []);
    return;
  }
  if (storage.name === "postgres") {
    assert.deepEqual(requests.map(r => r.input.messages), [
      [report, adjacent].map(({ content, role }, index) => ({ index, role, content })), retryInput,
    ]);
    assert.deepEqual(late, [adjacent.content.toLowerCase()]);
    assert.deepEqual(finished.map(items => items.map(item =>
      [item.content, item.receipts.map(r => r.messageId)])), [[[adjacent.content, [adjacent.id]]]]);
  }
  if (label !== "no earlier Raw") {
    const code = storage.name === "postgres" ? "suppressed" : spanCode;
    assert.deepEqual(result, { status: "failed", code });
    assert.deepEqual(await claim(), { status: "failed", code });
    assert.ok(forgotten);
    assert.deepEqual(requests[0].input.messages.map(m => m.content), [report.content, adjacent.content]);
    if (storage.name !== "postgres") {
      assert.equal(requests.length, 1);
      assert.deepEqual(late, []);
      assert.deepEqual(finished, []);
    }
    assert.deepEqual(await stored(), []);
    service = open(await reopen());
    const read = await service.read(scope, { type: "memory", id: prior.item.id });
    assert.notEqual(read.status, "found");
    assert.ok(!JSON.stringify(read).includes(report.content));
    assert.deepEqual(await stored(), []);
    return;
  }
  assert.ok(forgotten);
  const clearedSlot = storage.name === "postgres" && !alias;
  if (!clearedSlot) {
    assert.equal(result.status, "done", result.code);
    assert.equal((await service.captureStatus(scope, event.eventId, { client: event.client })).status, "done");
  }
  if (clearedSlot || timing !== "reply") {
    const rows = await stored();
    service = open(await reopen());
    const reads = await Promise.all(rows.map(({ id }) => service.read(scope, { type: "memory", id })));
    reads.push(await service.read(scope, { type: "memory", id: prior.item.id }));
    const containsReport = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v).toLowerCase().includes(report.content.toLowerCase());
    assert.deepEqual([late, rows, reads].map(containsReport), [false, false, false]);
    // A same-client receipt purge clears the admitted slot without a Raw
    // denial. PostgreSQL refuses that changed slot on the original lease.
    if (clearedSlot) {
      assert.deepEqual(result, { status: "failed", code: "suppressed" });
      assert.deepEqual(await claim(), { status: "failed", code: "suppressed" });
      assert.ok(!containsReport(requests.slice(1)));
      return;
    }
  }
  assert.deepEqual(late, [adjacent.content.toLowerCase()]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].input.messages.map(m => m.content), [report.content, adjacent.content]);
  assert.ok(!JSON.stringify(requests[1]).includes(report.content));
  assert.deepEqual(requests[1].input.messages, [{ index: 0, role: "user", content: adjacent.content }]);
  assert.deepEqual(finished.map(items => items.map(item => item.content)), [[adjacent.content]]);
  assert.equal(result.result.memories.length, 1);
  const [{ id }] = result.result.memories;
  assert.deepEqual(await stored(), [{ id, text: adjacent.content }]);
  service = open(await reopen());
  const read = await service.read(scope, { type: "memory", id });
  assert.equal(read.status, "found");
  assert.equal(read.item.text, adjacent.content);
  assert.deepEqual(read.receipts.map(r => r.messageId), [adjacent.id]);
  assert.deepEqual(await stored(), [{ id, text: adjacent.content }]);
}

export const finishCases = ["quiet", "unrelated", "stops", "continuous", "signer unavailable"];

// Inject only between transactions. The next injection is armed by a signed
// screen and commits after its snapshot, before the next finish can start.
export function finishRace(storage, scope, scenario, contend) {
  let pending = false, active = false, signed = 0, finishSigners = 0, injected = 0;
  const limit = { quiet: 0, unrelated: 1, stops: 2, continuous: Infinity, "signer unavailable": 1 }[scenario];
  const dispatch = new WeakSet();
  const capture = { ...storage.capture,
    async eligible(tx, ...args) {
      dispatch.add(tx);
      return storage.capture.eligible(tx, ...args);
    },
    async deniedModelPositions(tx, ...args) {
      if (active) {
        if (!dispatch.has(tx)) finishSigners++;
        signed++;
        if (scenario === "signer unavailable") throw new CoreError("fingerprint_unavailable");
        pending = true;
      }
      return storage.capture.deniedModelPositions?.(tx, ...args) ?? [];
    },
  };
  const uow = { ...storage.uow, async run(...args) {
    if (pending && injected < limit) {
      pending = false;
      const id = "retired-" + ++injected;
      const fact = { ...scope, kind: "text", origin: "forget", actionId: id, mode: "exact",
        sourceMemory: { id, createdAtMs: 100 }, text: { digests: [await coreDigest("Old invoice " + id, null)] } };
      const write = tx => storage.suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact)));
      if (contend) return contend(write, () => storage.uow.run(...args));
      const result = await storage.uow.run(scope.owner, { pauseLock: true }, write);
      assert.ok(result.created);
    }
    return storage.uow.run(...args);
  } };
  return { storage: { ...storage, capture, uow }, arm() { active = pending = true; },
    stop() { active = pending = false; },
    verify() {
      assert.equal(finishSigners, 0);
      assert.equal(signed, Math.min(limit, 2));
      assert.equal(injected, Math.min(limit, 3));
    } };
}

export async function checkFinishRace({ storage, owner, stored, contend }, scenario) {
  const scope = { owner, namespace: null };
  const event = { client: "desktop", sessionId: "control", eventId: "pair" };
  const race = finishRace(storage, scope, scenario, contend);
  let calls = 0, embeddings = 0, retry = false;
  const service = createMemoryService({ storage: race.storage, clock, config: {}, tokens: { countTokens: () => 1 },
    gate: { async assertOpen() {} },
    model: { model: "fixture", contextWindow: 16384, countTokens: () => 1, async call() {
      calls++;
      return { items: [fact(report.content, 0), fact(adjacent.content, 1)] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      embeddings++;
      if (!retry) race.arm();
      return texts.map((_, i) => Float32Array.from({ length: 1536 }, (_, j) => Number(i === j)));
    } },
  });
  assert.equal((await service.enqueueCapture(scope, { ...event, messages: [report, adjacent] })).status, "accepted");
  const result = await service.runCapture(scope, event);
  race.verify();
  race.stop();
  assert.deepEqual([calls, embeddings], [1, 1]);
  if (scenario === "continuous" || scenario === "signer unavailable") {
    const code = scenario === "continuous" ? "ingest_inputs_changed" : "fingerprint_unavailable";
    assert.deepEqual(result, { status: "failed", code });
    assert.deepEqual(await stored(), []);
    assert.equal((await service.captureStatus(scope, event.eventId, { client: event.client })).status, "pending");
    retry = true;
    assert.equal((await service.runCapture(scope, event)).status, "done");
  } else {
    assert.equal(result.status, "done", result.code);
    assert.equal(result.result.memories.length, 2);
  }
  assert.deepEqual((await stored()).map(row => row.text).sort(), [report.content, adjacent.content].sort());
}

export const aliasTodo = "Known limitation, also present before this change: an alias saved after the final signed screen with already-forgotten text is not rechecked at finish; needs a signer-free delivery recheck in the adapters.";
export const identityTodo = "Known limitation, also present before this change: a forget that leaves only an identity fact (legacy keyless row) is not seen by the receipt fast path; needs identity forget ids in the adapter snapshot.";
export const legacyCuts = ["before enqueue", "before run", "during embedding"];

function probeService(storage, call, beforeEmbed) {
  return createMemoryService({ storage, clock, config: { explicitWindowFence: { enabled: false } },
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, call },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      await beforeEmbed?.(texts);
      return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
  });
}

async function readTexts(service, scope, rows) {
  const reads = await Promise.all(rows.map(({ id }) => service.read(scope, { type: "memory", id })));
  return reads.flatMap(read => read.status === "found" ? [read.item.text] : []);
}

export async function checkAlias({ storage, owner, stored, reopen }, scenario) {
  const scope = { owner, namespace: null };
  const event = { client: "desk", sessionId: "mcp-save:notice", eventId: "notice" };
  const contact = "Mail the compass to azurite@example.org.";
  const setup = probeService(storage, assert.fail);
  async function forget(text) {
    const saved = await setup.save(scope, text, actor, "fact");
    assert.equal(saved.status, "saved");
    assert.equal((await setup.forget(scope, saved.item.id, actor)).status, "forgotten");
  }
  await forget(contact);
  const inputs = [], finishes = [];
  let armed = false, pending = false, changed = false;
  const view = () => storage.uow.run(owner, { pauseLock: true }, async tx => {
    const { passages } = await storage.suppressions.snapshot(tx, scope, { client: event.client,
      sessionId: event.sessionId, occurredAtMs: [report.occurredAtMs, adjacent.occurredAtMs] });
    const addresses = [report, adjacent].map(({ id }) =>
      ({ client: event.client, sessionId: event.sessionId, messageId: id }));
    return { ids: passages.map(p => p.factId).sort(), visible: await storage.fence.visibleSources(tx, scope, addresses) };
  });
  let before, after;
  async function mask() {
    pending = false;
    before = await view();
    const alias = { ...event, client: "mcp", eventId: "late", messages: [{ ...report, content: contact }] };
    assert.equal((await setup.enqueueCapture(scope, alias)).status, "accepted");
    after = await view();
    changed = true;
  }
  const observed = { ...storage, uow: { ...storage.uow, async run(...args) {
    if (pending) await mask();
    return storage.uow.run(...args);
  } }, capture: { ...storage.capture, async deniedModelPositions(...args) {
    const denied = await storage.capture.deniedModelPositions(...args);
    if (armed) {
      armed = false;
      pending = true;
    }
    return denied;
  }, finish(tx, token, items, ...args) {
    finishes.push(items.map(item => item.content));
    return storage.capture.finish(tx, token, items, ...args);
  } } };
  const service = probeService(observed, (_, { input }) => {
    inputs.push(input.messages);
    return { items: [inputs.length === 1 ? fact(report.content, 1) : fact(adjacent.content, 0)] };
  }, async () => {
    if (changed) return;
    if (scenario === "oracle") return mask();
    await forget("An unrelated faucet was repaired.");
    armed = true;
  });
  assert.equal((await service.enqueueCapture(scope, { ...event, messages: [report, adjacent] })).status, "accepted");
  const result = await service.runCapture(scope, event);
  assert.ok(changed);
  assert.deepEqual(before.visible, [true, true]);
  assert.deepEqual(after, { ...before, visible: [false, true] });
  const rows = await stored();
  const reads = await readTexts(probeService(await reopen(), assert.fail), scope, rows);
  assert.deepEqual({ status: result.status, inputs, finishes, stored: rows.map(r => r.text), reads }, {
    status: "done", inputs: [modelInput([report, adjacent]), modelInput([adjacent])],
    finishes: [[adjacent.content]], stored: [adjacent.content], reads: [adjacent.content],
  });
}

const modelInput = messages => messages.map(({ role, content }, index) => ({ index, role, content }));

export async function checkLegacy({ storage, owner, stored, reopen, attach }, cut) {
  const scope = { owner, namespace: null };
  const event = { client: "desktop", sessionId: "field", eventId: "legacy" };
  const receipt = { client: event.client, sessionId: event.sessionId, messageId: report.id,
    role: report.role, occurredAtMs: report.occurredAtMs };
  const value = ["spring", "River", 2045].join("");
  const text = `The database password is ${value}. Config: password=${value}`;
  const digest = await coreDigest(text);
  const prior = await storage.uow.run(owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, {
    text, textHash: "sha256:" + digest.value, source: actor, kind: "fact", origin: "explicit", confidence: 0.9,
    embedding: { model: "fixture", vector: Float32Array.of(0, 1, ...Array(1534).fill(0)) },
  }, attach ? [] : [receipt], 1000));
  await attach?.(prior.id, receipt);
  let forgotten = false;
  const kinds = [], inputs = [], late = [], raw = [], finishes = [];
  const writer = probeService({ ...storage, suppressions: { ...storage.suppressions, writeFact(tx, fact, ...args) {
    kinds.push(fact.kind);
    return storage.suppressions.writeFact(tx, fact, ...args);
  } } }, assert.fail);
  async function forget() {
    assert.equal((await writer.forget(scope, prior.id, actor)).status, "forgotten");
    forgotten = true;
  }
  const pair = cut === "during embedding";
  const messages = pair ? [report, adjacent] : [report];
  const service = probeService({ ...storage, raw: { ...storage.raw, archive(tx, key, batch, ...args) {
    raw.push(...batch.map(m => m.id));
    return storage.raw.archive(tx, key, batch, ...args);
  } }, capture: { ...storage.capture, finish(tx, token, items, ...args) {
    finishes.push(items.map(item => item.content));
    return storage.capture.finish(tx, token, items, ...args);
  } } }, (_, { input }) => {
    inputs.push(input.messages);
    return { items: [fact(input.messages[0].content, input.messages.length - 1)] };
  }, async texts => {
    if (forgotten) late.push(...texts);
    else await forget();
  });
  if (cut === "before enqueue") await forget();
  assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  if (cut === "before run") await forget();
  const result = await service.runCapture(scope, event);
  assert.ok(forgotten);
  if (!attach) assert.deepEqual(kinds, ["identity"]);
  const rows = await stored();
  const reads = await readTexts(reopen ? probeService(await reopen(), assert.fail) : service, scope, [...rows, prior]);
  if (attach && pair) {
    assert.deepEqual(result, { status: "failed", code: "suppressed" });
    assert.deepEqual([rows, reads, raw], [[], [], []]);
    assert.ok(!JSON.stringify([inputs.slice(1), late, finishes]).toLowerCase().includes(report.content.toLowerCase()));
    return;
  }
  const expected = pair ? [adjacent.content] : [];
  assert.deepEqual({ status: result.status, inputs, late, raw, finishes, stored: rows.map(r => r.text), reads }, {
    status: "done", inputs: pair ? [modelInput(messages), modelInput([adjacent])] : [],
    late: expected.map(text => text.toLowerCase()), raw: pair ? [adjacent.id] : [],
    finishes: [expected], stored: expected, reads: expected,
  });
}
