import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { CoreError } from "../../src/errors.mjs";
import { coreDigest, hostedV1Digest, sha256Hex } from "../../src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../src/suppression-fact.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts, maskMemoryText, normalizeForHash } from "../../src/privacy/text.mjs";

const observeReader = Symbol.for("test.capture.maskedReader");
const readers = new Map([
  [new URL("../../src/privacy/withholds.mjs", import.meta.url).href,
    "export async function prepareMaskedTextRead(scope, textFacts, loadKeys, options) {"],
  [new URL("../../src/privacy/legacy-passages.mjs", import.meta.url).href,
    "export function prepareMaskedShaRead(scope, facts, { fingerprintKey, plan, allOrigins = false } = {}) {"],
]);
const serviceUrl = new URL("../../src/service/index.mjs", import.meta.url);
const observedModules = new Set([...readers.keys(),
  new URL("./capture.mjs", serviceUrl).href,
  new URL("./capture-documents.mjs", serviceUrl).href,
]);
const { createMemoryService } = await import(serviceUrl.href);

async function instrumentedService() {
  const suffix = "?observe-masked-reader";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      return context.parentURL?.endsWith(suffix) && observedModules.has(resolved.url)
        ? { ...resolved, url: resolved.url + suffix } : resolved;
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const anchor = url.endsWith(suffix) && readers.get(url.slice(0, -suffix.length));
      if (!anchor) return loaded;
      const source = Buffer.from(loaded.source).toString("utf8");
      assert.ok(source.includes(anchor), url);
      const probe = `\n  globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(observeReader))})]?.();`;
      return { ...loaded, source: source.replace(anchor, anchor + probe) };
    },
  });
  try {
    return (await import(serviceUrl.href + suffix)).createMemoryService;
  } finally {
    hooks.deregister();
  }
}

const scope = { owner: "owner", namespace: null };
const event = { client: "client", sessionId: "incoming", eventId: "event" };
const origin = { kind: "mcp", client: null, sessionId: null };
const hidden = { id: "contact", role: "user", content: "The kiln contact is fixture@example.net.", occurredAtMs: 1 };
const clear = { id: "schedule", role: "user", content: "The front desk opens each morning.", occurredAtMs: 2 };
const document = { ...hidden, content: `Remember this maintenance plan. ${"The hatch opens at 8 each morning. ".repeat(7)}${hidden.content}` };
const candidate = (content, index) => ({ content, kind: "fact", confidence: 1, sourceIndices: [index] });

async function fixture(t, open, { rawOnly = false, supplemental = false, documents = false, fallback = false,
  hooks, extract, embed, gate, keyed = false, createService = createMemoryService } = {}) {
  const capabilities = { rawArchive: true, documentCards: documents || supplemental, fingerprintKey: keyed,
    embeddingRequiredOnInsert: false, inspect: true };
  const { storage, clock, stored, documentCardSessionKey } = await open(t, { capabilities, hooks });
  const requests = [], embeddings = [], diagnostics = [];
  const abandon = t.mock.method(storage.capture, "abandon");
  const putCard = storage.documentCards && t.mock.method(storage.documentCards, "put");
  const service = createService({ storage, clock, gate: { assertOpen: gate ?? (() => {}) }, hostWriteHooks: hooks,
    tokens: { countTokens: () => 1 }, diagnostics: event => diagnostics.push(event),
    ...(documentCardSessionKey && { documentCardSessionKey }),
    config: { rawCapture: { enabled: rawOnly, onModelFailure: fallback },
      documentCards: { enabled: documents || supplemental }, explicitWindowFence: { enabled: false } },
    model: rawOnly || supplemental ? null : {
      model: "fixture", contextWindow: 32_768, countTokens: () => 1,
      async call(stage, { input }) {
        requests.push({ stage, input });
        return extract?.(stage, input) ?? { items: [] };
      },
    },
    embedder: rawOnly || supplemental ? null : { model: "fixture", dimensions: 1, async embed(texts) {
      embeddings.push(texts);
      return embed?.(texts) ?? texts.map(() => Float32Array.of(1));
    } },
  });
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const seed = fact => write(async tx => storage.suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
  return { service, storage, requests, embeddings, diagnostics, abandon, putCard, write, read, seed,
    async mark(text = hidden.content, masked = true) {
      const spelling = masked ? maskMemoryText(text) : text;
      await seed({ ...scope, origin: "forget", kind: "text", mode: "exact", actionId: "text",
        text: { digests: [await hostedV1Digest(spelling)], ...(masked && { maskedSpans: 1 }) } });
    },
    async admit(messages) {
      assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
    },
    run: options => service.runCapture(scope, event, options),
    load: () => read(tx => storage.capture.load(tx, { scope, ...event })),
    stored,
    async visible() {
      return (await service.listRawMessages(scope, { limit: 10 })).items.map(({ messageId }) => messageId);
    },
  };
}

const input = f => f.requests.filter(({ stage }) => stage === "extract")
  .map(({ input }) => input.messages.map(({ content }) => content));
const stored = (...messages) => Object.fromEntries(messages.map(({ id, content }) => [id, content]));

export function captureMaskingTests(test, kind, open) {
  test(`${kind}: a masked-only turn stays intact at admission and in Raw`, async t => {
    const f = await fixture(t, open, { keyed: kind === "Memory" });
    await f.mark();
    await f.admit([hidden, clear]);
    assert.deepEqual((await f.load()).messages, [hidden, clear]);
    assert.equal((await f.run()).status, "done");
    assert.deepEqual(input(f), [[clear.content]]);
    assert.deepEqual(await f.stored(), stored(hidden, clear));
    assert.deepEqual(await f.visible(), [clear.id]);
  });

  test(`${kind}: a retry screens the admitted copy before any Raw exists`, async t => {
    let attempt = 0;
    const f = await fixture(t, open, { extract() {
      if (++attempt === 1) throw new CoreError("provider_error");
    } });
    await f.admit([hidden, clear]);
    assert.equal((await f.run()).status, "failed");
    assert.equal(f.abandon.mock.calls[0].arguments[2].retryable, true);
    assert.deepEqual(await f.stored(), {});
    await f.mark();
    assert.deepEqual((await f.load()).messages, [hidden, clear]);
    assert.equal((await f.run()).status, "done");
    assert.deepEqual(input(f), [[hidden.content, clear.content], [clear.content]]);
    assert.deepEqual(await f.stored(), stored(hidden, clear));
    assert.deepEqual(await f.visible(), [clear.id]);
    assert.equal(f.abandon.mock.callCount(), 1);
  });

  for (const [label, options, messages] of [
    ["all-hidden batch", {}, [hidden]],
    ["model fallback", { fallback: true, extract() { throw new CoreError("model_timeout"); } }, [hidden, clear]],
    ["Raw-only capture", { rawOnly: true }, [hidden, clear]],
    ["supplemental capture", { supplemental: true }, [document]],
  ]) {
    test(`${kind}: ${label} archives masked sources`, async t => {
      const f = await fixture(t, open, options);
      await f.mark(messages[0].content);
      await f.admit(messages);
      const result = await f.run(options.supplemental ? { document: true } : undefined);
      assert.equal(result.status, "done");
      assert.equal(result.code, options.fallback ? "model_timeout" : undefined);
      assert.deepEqual(input(f), options.fallback ? [[clear.content]] : []);
      assert.deepEqual(await f.stored(), stored(...messages));
      assert.deepEqual(await f.visible(), messages.includes(clear) ? [clear.id] : []);
      assert.equal(f.abandon.mock.callCount(), 0);
      if (options.supplemental) {
        assert.deepEqual(result.result.cards, []);
        assert.equal(f.putCard.mock.callCount(), 0);
      }
    });
  }

  test(`${kind}: an original match still blanks the claim and excludes the Raw source`, async t => {
    const f = await fixture(t, open);
    await f.mark(hidden.content, false);
    await f.admit([hidden, clear]);
    assert.deepEqual((await f.load()).messages, [{ ...hidden, content: "" }, clear]);
    assert.equal((await f.run()).status, "done");
    assert.deepEqual(input(f), [[clear.content]]);
    assert.deepEqual(await f.stored(), stored(clear));
  });

  test(`${kind}: a masked match in the dispatch gate refreshes input without abandoning the claim`, async t => {
    let marked = false;
    const f = await fixture(t, open, { async gate(_owner, phase) {
      if (phase === "dispatch" && !marked) {
        marked = true;
        await f.mark();
      }
    } });
    await f.admit([hidden, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.equal(result.result.suppressedCount, 0);
    assert.equal(f.abandon.mock.callCount(), 0);
    assert.deepEqual(input(f), [[clear.content]]);
    assert.deepEqual(await f.stored(), stored(hidden, clear));
  });

  test(`${kind}: an unavailable masking comparison keeps the claim and its Raw intact`, async t => {
    const overflow = { ...hidden, content: "The kiln order update. " +
      Array.from({ length: 95 }, (_, index) => `Order ${4100 + index} is $24.50.`).join(" ") };
    assert.equal(maskedComparisonTexts(overflow.content, undefined, KEYLESS_MASK_WORK_UNITS), null);
    const f = await fixture(t, open);
    await f.mark();
    await f.admit([overflow, clear]);
    assert.deepEqual((await f.load()).messages, [overflow, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.equal(result.result.suppressedCount, 0);
    assert.equal(result.result.duplicateCount, 0);
    assert.ok(Object.values(result.result.counters).every(count => count === 0));
    assert.deepEqual(await f.run(), result);
    assert.deepEqual(input(f), [[clear.content]]);
    assert.deepEqual(await f.stored(), stored(overflow, clear));
    assert.equal(f.abandon.mock.callCount(), 0);
  });

  test(`${kind}: a source masked during extraction is archived and its candidate never reaches embedding`, async t => {
    const fromHidden = "The kiln has a contact for maintenance.";
    const fromClear = "Breakfast is after the front desk opens.";
    const f = await fixture(t, open, { async extract(_, input) {
      if (input.messages.length === 1) return { items: [candidate(fromClear, 0)] };
      await f.mark();
      return { items: [candidate(fromHidden, 0), candidate(fromClear, 1)] };
    } });
    await f.admit([hidden, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.equal(result.result.suppressedCount, 0);
    assert.equal(result.result.memories.length, 1);
    assert.deepEqual(input(f), [[hidden.content, clear.content], [clear.content]]);
    assert.deepEqual(f.embeddings, [[normalizeForHash(fromClear)]]);
    assert.deepEqual(await f.stored(), stored(hidden, clear));
    assert.equal(f.abandon.mock.callCount(), 0);
  });

  test(`${kind}: Raw import retains a masked-only turn without a suppression count`, async t => {
    const f = await fixture(t, open);
    await f.mark();
    assert.deepEqual(await f.service.importRawMessages(scope, [{ client: event.client, sessionId: event.sessionId,
      messages: [hidden, clear] }]), { imported: 2, duplicate: 0, suppressed: 0, invalid: 0 });
    assert.deepEqual(await f.stored(), stored(hidden, clear));
    assert.deepEqual(await f.visible(), [clear.id]);
  });

  test(`${kind}: document capture archives hidden text without sending it or writing a card`, async t => {
    const f = await fixture(t, open, { documents: true });
    await f.mark(document.content);
    await f.admit([document, clear]);
    const result = await f.run({ document: true });
    assert.equal(result.status, "done");
    assert.deepEqual(input(f), [[clear.content]]);
    assert.ok(f.embeddings.flat().every(text => !text.includes("maintenance plan")));
    assert.ok(f.putCard.mock.calls.every(({ arguments: [, , card] }) => card.sourceMessage.messageId !== document.id));
    assert.deepEqual(await f.stored(), stored(document, clear));
    assert.deepEqual(await f.visible(), [clear.id]);
  });

  test(`${kind}: explicit save gives original and masked text the same refusal`, async t => {
    const f = await fixture(t, open);
    await f.mark();
    const original = await f.service.save(scope, maskMemoryText(hidden.content), origin, "fact");
    assert.equal(original.status, "suppressed");
    assert.deepEqual(await f.service.save(scope, hidden.content, origin, "fact"), original);
  });

  test(`${kind}: embedding failure fallback excludes an old spelling hidden by a session forget`, async t => {
    const survivor = "Breakfast is after the front desk opens.";
    const f = await fixture(t, open, { fallback: true,
      extract: () => ({ items: [candidate(hidden.content, 0), candidate(survivor, 1)] }),
      embed() { throw new CoreError("embedding_failed"); },
    });
    const oldSession = { client: event.client, sessionId: "previous" };
    const textHash = `sha256:${(await coreDigest(hidden.content)).value}`;
    const { id } = await f.write(tx => f.storage.memories.insert(tx, scope, {
      text: hidden.content, textHash,
      source: { kind: "capture", ...oldSession }, origin: "inferred", kind: "fact", confidence: 1, embedding: null,
    }, [{ ...oldSession, messageId: "previous-turn", role: "user", occurredAtMs: 1 }], 1));
    await f.seed({ ...scope, actionId: "session", kind: "session", origin: "forget", session: kind === "Memory" ? oldSession : {
      client: oldSession.client, sessionKeyHash: f.storage.hashSessionKey(scope, oldSession.client, oldSession.sessionId),
    } });
    await f.read(async tx => {
      assert.deepEqual((await f.storage.suppressions.snapshot(tx, scope, {})).passages, []);
      const policy = await f.storage.memories.readWritePolicy(tx, scope, [{ textHash }], origin, "full");
      assert.deepEqual(policy.hiddenIds, [id]);
    });
    const restated = { ...hidden, content: "The contact information has been confirmed." };
    await f.admit([restated, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.equal(result.code, "embedding_failed");
    assert.deepEqual(f.embeddings, [[normalizeForHash(survivor)]]);
    assert.deepEqual(await f.stored(), stored(clear));
  });

  test(`${kind}: a masked-only candidate leaves its Raw source and counters intact on embedding fallback`, async t => {
    const survivor = "Breakfast is after the front desk opens.";
    const restated = { ...hidden, content: "The contact information has been confirmed." };
    const f = await fixture(t, open, { fallback: true,
      extract: () => ({ items: [candidate(hidden.content, 0), candidate(survivor, 1)] }),
      embed() { throw new CoreError("embedding_failed"); },
    });
    await f.mark();
    await f.admit([restated, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.equal(result.code, "embedding_failed");
    assert.equal(result.result.suppressedCount, 0);
    assert.equal(f.abandon.mock.callCount(), 0);
    assert.deepEqual(f.embeddings, [[normalizeForHash(survivor)]]);
    assert.deepEqual(await f.stored(), stored(restated, clear));
  });

  test(`${kind}: dropping a masked-only candidate keeps its visible source in Raw`, async t => {
    const f = await fixture(t, open, { extract: () => ({ items: [candidate(hidden.content, 0)] }) });
    await f.mark();
    await f.admit([clear]);

    const result = await f.run();
    assert.equal(result.status, "done");
    assert.deepEqual(await f.stored(), stored(clear));
    assert.deepEqual(await f.visible(), [clear.id]);
    assert.equal(result.result.suppressedCount, 0);
    assert.deepEqual(result.result.memories, []);
    // Storage without an inspect port relies on the result, counter and embedder checks here.
    if (f.storage.capabilities.inspect === true && f.storage.inspect) {
      assert.deepEqual((await f.service.inspect(scope, { states: ["active", "historical"] })).memories, []);
    }
    assert.ok(Object.values(result.result.counters).every(count => count === 0));
    assert.deepEqual(await f.service.captureStatus(scope, event.eventId, { client: event.client }), { status: "done" });
    assert.deepEqual(await f.run(), result);
    assert.deepEqual(input(f), [[clear.content]]);
    assert.deepEqual(f.embeddings, []);
    assert.equal(f.abandon.mock.callCount(), 0);
  });

  test(`${kind}: a session-forgotten stored spelling suppresses the candidate and excludes its source`, async t => {
    const f = await fixture(t, open, { extract: () => ({ items: [candidate(hidden.content, 0)] }) });
    const prior = { ...event, sessionId: "earlier", eventId: "earlier-event" };
    const priorMessage = { ...hidden, id: "earlier-turn" };
    assert.equal((await f.service.enqueueCapture(scope, { ...prior, messages: [priorMessage] })).status, "accepted");
    const original = await f.service.runCapture(scope, prior);
    assert.equal(original.status, "done");
    const [{ id }] = original.result.memories;
    const session = { client: prior.client, sessionId: prior.sessionId };
    await f.seed({ ...scope, actionId: "session", kind: "session", origin: "forget", session: kind === "Memory" ? session : {
      client: session.client, sessionKeyHash: f.storage.hashSessionKey(scope, session.client, session.sessionId),
    } });
    await f.read(async tx => {
      assert.deepEqual((await f.storage.suppressions.snapshot(tx, scope, {})).passages, []);
      const textHash = `sha256:${(await coreDigest(maskMemoryText(hidden.content))).value}`;
      const policy = await f.storage.memories.readWritePolicy(tx, scope, [{ textHash }], origin, "full");
      assert.deepEqual(policy.hiddenIds, [id]);
    });
    const restated = { ...hidden, content: "The contact information has been confirmed." };
    await f.admit([restated, clear]);
    const result = await f.run();
    assert.equal(result.status, "done");
    assert.deepEqual({ suppressed: result.result.suppressedCount, raw: await f.stored() },
      { suppressed: 1, raw: stored(priorMessage, clear) });
  });

  test(`${kind}: unmarked capture does no extra snapshots, masked reads, or key loads`, async t => {
    const createService = await instrumentedService();
    const calls = [];
    const signatures = [], controlSignatures = [];
    for (const supplemental of [false, true]) {
      const options = { createService, supplemental, extract: () => ({ items: [candidate(hidden.content, 0)] }) };
      async function captureSignatures(f) {
        const sign = t.mock.method(globalThis.crypto.subtle, "sign");
        try {
          await f.admit([supplemental ? document : clear]);
          const result = await f.run(supplemental ? { document: true } : undefined);
          assert.equal(result.status, "done");
          assert.equal((supplemental ? result.result.cards : result.result.memories).length, 1);
          return sign.mock.callCount();
        } finally {
          sign.mock.restore();
        }
      }

      const control = await fixture(t, open, options);
      controlSignatures.push(await captureSignatures(control));

      const f = await fixture(t, open, options);
      await f.mark("The workshop closes for inventory.", false);
      const snapshot = t.mock.method(f.storage.suppressions, "snapshot");
      const keyNames = ["userKey", "userKeyForWrite", "retainedDigesters"].filter(name => f.storage.keys[name]);
      const keys = keyNames.map(name => t.mock.method(f.storage.keys, name));
      let maskedReaders = 0;
      globalThis[observeReader] = () => { maskedReaders++; };
      try {
        signatures.push(await captureSignatures(f));
      } finally {
        delete globalThis[observeReader];
      }
      const fullSnapshots = snapshot.mock.calls.filter(({ arguments: [, , query] }) => !Object.keys(query).length);
      calls.push({
        fullSnapshots: fullSnapshots.length, maskedReaders,
        keyLoads: Object.fromEntries(keyNames.map((name, index) => [name, keys[index].mock.callCount()])),
      });
    }
    // Compare signatures with a capture that has no facts.
    assert.deepEqual(signatures, controlSignatures, "normal and supplemental capture signatures");
    assert.deepEqual(calls, [
      { fullSnapshots: 0, maskedReaders: 0,
        keyLoads: kind === "Memory" ? { userKey: 1, userKeyForWrite: 3, retainedDigesters: 2 } : { userKey: 2 } },
      { fullSnapshots: 1, maskedReaders: 0,
        keyLoads: kind === "Memory" ? { userKey: 0, userKeyForWrite: 0, retainedDigesters: 3 } : { userKey: 0 } },
    ]);
  });

  test(`${kind}: a masked-only card title skips the card write while the Raw document remains visible`, async t => {
    const f = await fixture(t, open, { supplemental: true });
    const content = "Workshop contact fixture@example.net " + "while the assembly bench remains in service ".repeat(8);
    const message = { ...document, content };
    await f.mark(content.slice(0, 200));
    await f.admit([message]);
    const result = await f.run({ document: true });
    assert.equal(result.status, "done");
    assert.deepEqual(await f.stored(), stored(message));
    assert.deepEqual(await f.visible(), [message.id]);
    assert.equal(f.putCard.mock.callCount(), 0);
    assert.deepEqual(result.result.cards, []);
  });

  test(`${kind}: a save with a receipt for a masked-only Raw source is stored and returns suppressed, and correcting it returns not_found`, async t => {
    const f = await fixture(t, open);
    await f.mark();
    const { client, sessionId } = event;
    await f.service.importRawMessages(scope, [{ client, sessionId, messages: [hidden] }]);
    const receipt = { client, sessionId, eventId: hidden.id, role: hidden.role, occurredAtMs: hidden.occurredAtMs };
    const insert = t.mock.method(f.storage.memories, "insert");
    const saved = await f.service.save(scope, clear.content, origin, "fact", { receipt });
    assert.equal(saved.status, "suppressed");
    const { id } = await insert.mock.calls[0].result;
    const row = await f.read(tx => f.storage.memories.get(tx, scope, id));
    assert.equal(row.text, clear.content);
    const replacement = "The desk opens every afternoon.";
    const corrected = await f.service.correct(scope, id, row.revision, replacement, origin, { receipt });
    assert.equal(corrected.status, "not_found");
    assert.equal((await f.read(tx => f.storage.memories.get(tx, scope, id))).text, clear.content);
    for (const marker of [id, clear.content, replacement, hidden.content]) {
      assert.ok(!JSON.stringify([saved, corrected]).includes(marker));
    }
    assert.deepEqual(await f.visible(), []);
  });
}

export function captureMaskingHooksTest(test, open, syntheticHooks) {
  test("Memory: the capture hook lists a masked-only source, and correcting a memory hidden by it calls no predecessor hook", async t => {
    let captureSources, affectedMessages;
    const f = await fixture(t, open, { keyed: true, hooks: syntheticHooks({
      async onCaptureFinish(_tx, context) { captureSources = context.sources; },
      async onCorrect(_tx, context) { affectedMessages = context.affectedMessages; },
    }) });
    await f.mark();
    await f.admit([hidden]);
    assert.equal((await f.run()).status, "done");
    assert.deepEqual(captureSources.map(({ messageId }) => messageId), [hidden.id]);
    const receipt = { client: event.client, sessionId: event.sessionId, eventId: hidden.id,
      role: hidden.role, occurredAtMs: hidden.occurredAtMs };
    const insert = t.mock.method(f.storage.memories, "insert");
    const saved = await f.service.save(scope, clear.content, origin, "fact", { receipt });
    assert.equal(saved.status, "suppressed");
    const { id } = await insert.mock.calls[0].result;
    const row = await f.read(tx => f.storage.memories.get(tx, scope, id));
    assert.equal(row.text, clear.content);
    const replacement = "The desk opens every afternoon.";
    const corrected = await f.service.correct(scope, id, row.revision, replacement, origin, { receipt });
    assert.equal(corrected.status, "not_found");
    assert.equal((await f.read(tx => f.storage.memories.get(tx, scope, id))).text, clear.content);
    for (const marker of [id, clear.content, replacement, hidden.content]) {
      assert.ok(!JSON.stringify([saved, corrected]).includes(marker));
    }
    assert.equal(affectedMessages, undefined);
  });
}
