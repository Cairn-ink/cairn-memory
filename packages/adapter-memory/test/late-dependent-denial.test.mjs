import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { allDigests } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";

export const cases = [
  "mixed", "mixedParaphrase", "time", "port", "ledgerCopy", "during", "ordinary", "importService", "importAdapter",
];

export const now = Date.UTC(2026, 0, 1);
export const sha = text => createHash("sha256").update(text).digest("hex");
const clock = {
  nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha,
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex"),
};
const serialize = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const author = { kind: "mcp", client: null, sessionId: null };
const session = { client: "capture", sessionId: "session-a" };
const event = { ...session, eventId: "first" };
const second = { ...session, eventId: "second" };
const address = id => ({ ...session, messageId: id });
const message = (content, occurredAtMs = now, id = "turn-a") => ({ id, content, role: "user", occurredAtMs });
const receipt = ({ id, role, occurredAtMs }) => ({ ...address(id), role, occurredAtMs });

const f1 = "Every automobile must stop before entering tunnels.";
const paraphrase = "All cars need to halt outside underpasses.";
const f2 = "Glaciers carved deep valleys near frozen lakes.";
const safe = "A notebook records the greenhouse temperature.";
const passage = safe + " " + f1;
const note = "Notebook entries describe the glasshouse climate.";
const model = "fixture";

function vector(text) {
  const v = new Float32Array(1536);
  const lower = text.toLowerCase();
  const axis = ["automobile", "glaciers", "underpasses", "notebook", "tamarind", "marzipan", "dahlia"]
    .findIndex(word => lower.includes(word));
  assert.ok(axis >= 0, "missing fixture vector for " + text);
  v[axis] = 1;
  return v;
}

async function checkParaphrase() {
  const words = new Set(f1.toLowerCase().match(/[a-z]+/g));
  for (const word of paraphrase.toLowerCase().match(/[a-z]+/g)) assert.ok(!words.has(word));
  const aliases = new Set((await allDigests(f1)).map(digest => digest.value));
  for (const digest of await allDigests(paraphrase)) assert.ok(!aliases.has(digest.value));
  const original = vector(f1);
  assert.equal(vector(paraphrase).reduce((dot, x, i) => dot + x * original[i], 0), 0);
}

function services(storage, extract, spy = () => {}, document = false) {
  const deps = {
    storage, clock, config: document ? { documentCards: { enabled: true } } : {},
    documentCardSessionKey: ({ client, sessionId }) => sha(JSON.stringify([client, sessionId])), gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: {
      model, contextWindow: 32768, countTokens: () => 1,
      async call(stage, request) {
        spy(stage, request);
        assert.equal(stage, "extract");
        return { items: extract(request).map(content => ({ content, kind: "fact", confidence: 0.9, sourceIndices: [0] })) };
      },
    },
    embedder: { model, dimensions: 1536, async embed(texts) {
      spy("embed", texts);
      return texts.map(vector);
    } },
  };
  return {
    service: createMemoryService(deps),
    semantic: createMemoryService({
      ...deps, config: { readReceipts: false },
      embedQuery: { async embedQuery(_owner, query) { return { model, vector: vector(query) }; } },
    }),
  };
}

// Keep whole pages, including empty pages, diagnostics and opaque continuation tokens.
async function pages(fetch, next = page => page.nextCursor) {
  const results = [];
  let cursor = null;
  do {
    assert.ok(results.length < 32, "fixture pagination did not terminate");
    const page = await fetch(cursor);
    results.push(page);
    cursor = next(page);
    assert.ok(cursor === null || typeof cursor === "string");
  } while (cursor !== null);
  return results;
}

function witness(owner, text, messageId, memory) {
  const marker = text === paraphrase ? "underpasses" : text.split(" ")[0];
  const suffix = owner + "-" + messageId;
  const title = "Canopy " + suffix;
  return {
    memory, text, marker, messageId, title,
    linked: "linked-" + suffix, direct: "direct-" + suffix,
    linkedBody: "Folio " + suffix, directBody: "Journal " + suffix,
  };
}

async function attach({ scope, storage, read, write }, w, visible) {
  const { placement, documentCards } = storage;
  const { id, revision } = w.memory;
  assert.ok(id);
  const { indexRevision } = await read(tx => placement.catalog(tx, scope, { cursor: null, limit: 1 }));
  const result = await write(tx => placement.applyPlacement(tx, scope, {
    indexRevision, memoryRevisions: [{ memoryId: id, revision }],
  }, { items: [{ memoryId: id, parentIds: [], newL1: { title: w.title, parentL2Ids: [] } }] })).catch(error => {
    if (visible || error.code !== "revision_conflict") throw error;
    return { createdTopics: [] };
  });
  // Already withheld memories may be ineligible for placement.
  w.topicId = result.createdTopics[0]?.id;
  if (visible) assert.ok(w.topicId, "missing placement");
  for (const direct of [false, true]) {
    const body = direct ? w.directBody : w.linkedBody;
    const put = await write(tx => documentCards.put(tx, scope, {
      id: direct ? w.direct : w.linked, scope, origin: direct ? "router" : "manual",
      title: w.title, body, contentHash: sha(body), date: null, sentences: [], stale: [],
      sourceMessage: direct ? address(w.messageId) : null, sourceMemories: direct ? [] : [{ id, revision }],
    }));
    assert.equal(put.status, "inserted");
  }
}

async function observe(context, phase, witnesses, visible, failures) {
  const { scope, service, semantic, storage, read, sibling, forgottenId, rawTurns } = context;
  const forbidden = context.forget ? [forgottenId, "automobile"] : [];
  for (const turn of rawTurns) if (turn.hidden) forbidden.push(turn.messageId, turn.content);
  if (!visible) forbidden.push(...witnesses.flatMap(w => [
    w.memory?.id, w.topicId, w.linked, w.direct, w.marker, w.title, w.linkedBody, w.directBody,
  ]).filter(Boolean));
  const matches = (item, w) => item.id === w.memory?.id && item.text === w.text;

  // Collect failures so that one exposed item cannot mask another surface or a later checkpoint.
  async function check(surface, load, verify) {
    try {
      const response = await load();
      const json = serialize(response).toLowerCase();
      const hits = forbidden.filter(value => json.includes(value.toLowerCase()));
      const problems = [];
      if (hits.length) problems.push("returned " + hits.join(", "));
      try { verify(response); }
      catch (error) { problems.push(error.message.split("\n")[0]); }
      if (problems.length) failures.push(phase + " / " + surface + " / " + problems.join(" | "));
    } catch (error) {
      failures.push(phase + " / " + surface + " / " + error.message.split("\n")[0]);
    }
  }

  if (rawTurns.length) {
    // Use the physical store as the witness even when every public view is empty.
    for (const turn of rawTurns) {
      assert.equal(await context.storedContent(turn), turn.content, phase + " missing Raw row " + turn.messageId);
    }
    const refs = rawTurns.map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId }));
    await check("raw.read", () => service.readRawApplied(scope, { refs }), rows => {
      assert.equal(rows.length, refs.length);
      for (const [i, turn] of rawTurns.entries()) {
        if (turn.hidden) assert.deepEqual(rows[i], { status: "not_found" });
        else {
          assert.equal(rows[i].status, "visible");
          assert.equal(rows[i].messageId, turn.messageId);
          assert.equal(rows[i].text, turn.content);
        }
      }
    });
    function checkRows(rows, turns) {
      for (const turn of turns) {
        if (!turn.hidden) assert.ok(rows.some(row => row.messageId === turn.messageId &&
          row.client === turn.client && row.sessionId === turn.sessionId && row.content === turn.content),
        "missing visible Raw turn " + turn.messageId);
      }
    }
    await check("raw.list", () => pages(cursor => service.listRawMessages(scope, { cursor, limit: 1 })),
      results => checkRows(results.flatMap(page => page.items), rawTurns));
    for (const query of new Set(rawTurns.map(turn => turn.query))) {
      await check("raw.search." + query, () => pages(cursor => service.find(scope, query, {
        kinds: ["raw"], limit: 1, cursors: cursor === null ? {} : { raw: cursor },
      }), page => page.layers.raw.nextCursor), results => {
        for (const page of results) assert.equal(page.layers.raw.status, "ok");
        checkRows(results.flatMap(page => page.raw), rawTurns.filter(turn => turn.query === query));
      });
    }
  }

  await check("recent", () => pages(cursor => service.recent(scope, { cursor, limit: 1 })), results => {
    const rows = results.flatMap(page => page.items);
    assert.ok(rows.some(row => row.id === sibling.id && row.text === sibling.text), "missing unaffected sibling");
    if (visible) for (const w of witnesses) assert.ok(rows.some(row => matches(row, w)), "missing memory");
  });
  await check("topics.catalog", () => pages(cursor =>
    read(tx => storage.placement.catalog(tx, scope, { cursor, limit: 1 }))), results => {
    for (const page of results) assert.equal(page.exhausted, page.nextCursor === null);
    if (visible) for (const w of witnesses) {
      assert.ok(results.some(page => page.items.some(row => row.id === w.topicId && row.title === w.title)), "missing topic");
    }
  });

  for (const w of witnesses) {
    for (const [kind, api] of [["lexical", service], ["vector", semantic]]) {
      const query = kind === "lexical" ? w.marker : w.marker + "vectorprobe";
      await check("find." + kind, () => pages(cursor => api.find(scope, query, {
        kinds: ["memory"], limit: 1, cursors: cursor === null ? {} : { memory: cursor },
      }), page => page.layers.memory.nextCursor), results => {
        for (const page of results) assert.equal(page.layers.memory.status, "ok");
        if (visible) assert.ok(results.some(page => page.memories.some(row => matches(row, w))), "missing memory");
      });
    }
    // A rejected extraction supplies no ID. Its marker still has to be
    // absent on every page, and the exact case has a separate real witness.
    if (!w.memory) continue;
    for (const api of [service, semantic]) {
      const { id } = w.memory;
      await check(api === service ? "read" : "read.noReceipts",
        () => api.read(scope, { type: "memory", id }), result => {
          assert.equal(result.status, visible ? "found" : "not_found", "read status " + result.status);
          if (visible) {
            assert.ok(matches(result.item, w), "wrong memory");
            if (api === semantic) assert.deepEqual(result.receipts, []);
            else assert.ok(result.receipts.some(r => r.client === session.client &&
              r.sessionId === session.sessionId && r.messageId === w.messageId), "missing source receipt");
          }
        });
    }
    for (const kind of ["linked", "direct"]) {
      await check("cards.get." + kind, () => read(tx => storage.documentCards.get(tx, scope, w[kind])), card => {
        if (!visible) return assert.equal(card, null, "expected no card");
        assert.ok(card, "missing card");
        assert.equal(card.id, w[kind]);
        assert.equal(card.body, w[kind + "Body"]);
        assert.equal(card.title, w.title);
        if (kind === "linked") assert.ok(card.sourceMemories.some(ref => ref.id === w.memory.id));
        else assert.deepEqual(card.sourceMessage, address(w.messageId));
      });
    }
  }
}

async function portCapture({ scope, storage, write }, input, text) {
  const { capture, raw } = storage;
  const key = { ...event, eventId: input.id, scope, payloadDigest: sha(serialize(input)) };
  const messages = [input];
  await write(async tx => {
    assert.equal((await capture.admit(tx, key, messages)).status, "admitted");
    if (storage.capabilities.sessionLineage) await raw.recordLineage(tx, key, messages);
  });
  const claim = () => write(tx => capture.claim(tx, key, messages, { leaseMs: 60_000 }));
  const lease = await claim();
  assert.equal(lease.status, "claimed");
  const result = await write(async tx => {
    await capture.assertEligible(tx, key, [0]);
    return capture.finish(tx, lease.token, [{
      content: text, kind: "fact", confidence: 0.9, textHash: "sha256:" + sha(text),
      embedding: { model, vector: vector(text) }, receipts: [receipt(input)],
    }]);
  });
  return { result, async replay() { assert.equal((await claim()).status, "rawReplay"); } };
}

async function scenario(open, name, forget, safeSource = false) {
  const owner = name + (safeSource ? "-safe" : forget ? "-forgotten" : "-twin");
  const scope = { owner, namespace: null };
  const { storage, publish, denied, storedContent } = await open(owner, name);
  const write = body => storage.uow.run(owner, { pauseLock: true }, body);
  const read = body => storage.uow.run(owner, { readOnly: true }, body);
  const text = name === "mixedParaphrase" ? paraphrase : note;
  const mixed = ["mixed", "mixedParaphrase", "keyTransition"].includes(name);
  let candidates = mixed && !safeSource ? [f1, text] : [text];
  const extract = request => {
    if (mixed) assert.ok(serialize(request.input).includes(safeSource ? paraphrase : passage));
    return candidates;
  };
  const calls = [];
  let recording = false;
  function spy(stage, request) {
    if (recording) calls.push({ stage, payload: serialize(request) });
  }
  let { service, semantic } = services(storage, extract, spy);
  async function save(value) {
    const saved = await service.save(scope, value, author, "fact");
    assert.equal(saved.status, "saved");
    return saved.item;
  }
  async function fact(value) {
    const item = await save(value);
    if (forget) assert.equal((await service.forget(scope, item.id, author)).status, "forgotten");
    return item.id;
  }
  const during = name === "during";
  const forgottenId = during ? (await save(f1)).id : await fact(f1);
  if (publish) {
    await publish();
    ({ service, semantic } = services(storage, extract, spy));
  }
  const sibling = await save("Dahlia seedlings grow beside the sundial.");
  const rawTurns = [];
  const context = { scope, storage, read, write, service, semantic, sibling, forgottenId, forget, rawTurns, storedContent };
  function expectRaw({ id, content }, { client, sessionId } = session) {
    const query = content === paraphrase ? "underpasses" : content === safe ? "greenhouse" : "automobile";
    rawTurns.push({ client, sessionId, messageId: id, content, query, hidden: forget && !safeSource });
  }
  const failures = [];
  const visible = !forget || safeSource || name === "conflict";
  const witnesses = [];
  const observeAll = phase => observe(context, phase, witnesses, visible, failures);
  async function add(value, messageId, memory, positive = visible) {
    const w = witness(owner, value, messageId, memory);
    if (positive) assert.ok(memory, "no memory for " + value);
    if (memory) await attach(context, w, positive);
    witnesses.push(w);
  }
  async function enqueue(input, selector = event) {
    assert.equal((await service.enqueueCapture(scope, { ...selector, messages: [input] })).status, "accepted");
  }
  async function run(selector = event) {
    const done = await service.runCapture(scope, selector);
    assert.equal(done.status, "done");
    return done.result;
  }
  function extracted(result) {
    const rows = result.memories.filter(row => row.id !== forgottenId);
    assert.ok(rows.length <= 1);
    return rows[0];
  }

  const modelCase = mixed || during || ["time", "port", "ledgerCopy", "conflict"].includes(name);
  const checkModel = (phase, input, document = false) => {
    const markers = [input.id, input.content, f1];
    if (forget && !safeSource) {
      for (const { stage, payload } of calls) {
        for (const marker of markers) {
          if (payload.includes(marker)) failures.push(phase + " / model." + stage + " / received " + marker);
        }
      }
    } else {
      assert.ok(calls.some(({ stage, payload }) => stage === "extract" && JSON.parse(payload).input.messages
        .some(m => m.content === input.content && !!m.document === document)), phase + " missing positive extraction");
    }
    calls.length = 0;
  };

  // Port-only finish and the pending ledger copy deliberately have no worker.
  // Run independent worker and explicit-document probes without changing their checkpoints.
  const target = message(safeSource ? paraphrase : name === "port" ? f1 : passage,
    name === "time" ? Number.MAX_SAFE_INTEGER : now);
  const archivable = name !== "port" && !(name === "time" && storage.name === "postgres");
  const probes = [];
  if (modelCase) {
    for (const document of name === "port" || name === "ledgerCopy" ? [false, true] : [true]) {
      const id = document ? "document-probe" : "worker-probe";
      const selector = { ...event, sessionId: id, eventId: id };
      const input = { ...target, id };
      const api = services(storage, () => [], spy, document).service;
      if (name === "port") {
        const key = { ...selector, scope, payloadDigest: sha(serialize(input)) };
        await write(async tx => {
          assert.equal((await storage.capture.admit(tx, key, [input])).status, "admitted");
          await storage.raw.recordLineage(tx, key, [input]);
        });
      } else {
        assert.equal((await api.enqueueCapture(scope, { ...selector, messages: [input] })).status, "accepted");
      }
      probes.push(async () => {
        recording = true;
        const done = await api.runCapture(scope, selector, { document });
        assert.equal(done.status, "done");
        if (archivable) expectRaw(input, selector);
        checkModel(id, input, document);
        recording = false;
      });
    }
  }

  let replay;
  if (name.startsWith("import") || name === "exact") {
    // An early blank cannot itself supply a receipt. Exercise the same policy on
    // an independently populated address, with a real receipt before import.
    const inputs = name === "exact" ? [message(f1, now, "turn-c")] :
      [message(f1), message(passage, now, "turn-b")];
    const drafts = [];
    for (const [i, input] of inputs.entries()) {
      const value = i ? "Marzipan figures line the windowsill." : "Tamarind pods fill a basket.";
      // A SQLite router card with a receipt needs a completed capture proving
      // the exact turn. Keep the port-only copy out of the archive until import.
      const memory = storage.name === "sqlite"
        ? extracted((await portCapture(context, input, value)).result)
        : await write(tx => storage.memories.insert(tx, scope, {
          kind: "fact", origin: "inferred", text: value, textHash: "sha256:" + sha(value),
          confidence: 0.9, source: { kind: "capture", ...session }, embedding: { model, vector: vector(value) },
        }, [receipt(input)], now));
      drafts.push([value, input.id, memory]);
    }
    if (name === "importAdapter") {
      const r = await write(tx => storage.raw.importArchive(tx, scope, session, inputs));
      assert.equal(r.archived + r.withheld, inputs.length);
    } else {
      const r = await service.importRawMessages(scope, [{ ...session, messages: inputs }]);
      assert.equal(r.imported + r.suppressed, inputs.length);
    }
    if (name !== "exact") expectRaw(inputs[1]);
    for (const draft of drafts) await add(...draft);
    if (name === "exact") {
      await enqueue(message(f1));
      const result = await run();
      if (forget) assert.equal(result.memories.length, 0);
      await add(text, "turn-a", extracted(result));
      replay = run;
    }
  } else if (name === "ledgerCopy" || name === "conflict") {
    // SQLite and memory retain integer milliseconds. Leave the first copy
    // unarchived there by finishing directly through the capture port.
    const ledger = name === "ledgerCopy";
    let result;
    if (ledger && storage.name !== "postgres") {
      ({ result, replay } = await portCapture(context, message(safe), text));
    } else {
      await enqueue(message(safe, ledger ? Number.MAX_SAFE_INTEGER : now));
      result = await run();
      replay = run;
    }
    await add(text, "turn-a", extracted(result), true);
    await observe(context, "beforeCopy", witnesses, true, failures);
    if (storage.name === "sqlite") {
      // Both copies must be ledger-only here. A lineage anchor without Raw
      // would independently invalidate even the no-forget twin's receipt.
      const key = { ...second, scope, payloadDigest: sha(serialize(message(passage))) };
      const admission = await write(tx => storage.capture.admit(tx, key, [message(passage)]));
      assert.equal(admission.status, "admitted");
    } else {
      await enqueue(message(passage), second);
    }
    if (denied && await denied("turn-a") !== (forget && ledger)) failures.push("beforeClaim / denial / wrong winner");
    // SQLite records a separate direct-card conflict on archive. Test its
    // winner at admission, before the losing event tries to archive.
    if (!ledger && storage.name !== "sqlite") {
      recording = true;
      candidates = [f1];
      const losing = await run(second);
      if (forget) assert.deepEqual(losing.memories, []);
      else assert.ok(losing.memories.some(row => row.id === forgottenId));
      replay = () => run(second);
    }
  } else {
    let result;
    if (name === "port") {
      ({ result, replay } = await portCapture(context, message(f1), text));
    } else {
      // A real receipt before admission keeps the oracle diagnostic even when no extraction runs.
      let draft;
      if (denied && mixed && !safeSource) {
        const value = "Marzipan figures line the windowsill.";
        const memory = await write(tx => storage.memories.insert(tx, scope, {
          kind: "fact", origin: "inferred", text: value, textHash: "sha256:" + sha(value),
          confidence: 0.9, source: { kind: "capture", ...session }, embedding: { model, vector: vector(value) },
        }, [receipt(target)], now));
        draft = witness(owner + "-draft", value, target.id, memory);
        await attach(context, draft, true);
        await observe(context, "beforeAdmission", [draft], true, failures);
      }
      await enqueue(target);
      if (during && forget) assert.equal((await service.forget(scope, forgottenId, author)).status, "forgotten");
      if (modelCase && denied && await denied(target.id) === visible) {
        failures.push("beforeClaim / denial / unexpected address state");
      }
      if (draft) await observe(context, "beforeClaim", [draft], visible, failures);
      recording = modelCase;
      result = await run();
      if (archivable) expectRaw(target);
      if (draft) witnesses.push(draft);
      replay = run;
    }
    await add(text, "turn-a", extracted(result));
  }
  if ((name === "ordinary" && storage.name === "memory") || (rawTurns.length && !witnesses.some(w => w.memory))) {
    // The model veto can leave the hidden path without an extracted memory.
    // Keep an independent, populated card pair at the same archived address.
    const value = "Tamarind pods fill a basket.";
    const memory = await write(tx => storage.memories.insert(tx, scope, {
      kind: "fact", origin: "inferred", text: value, textHash: "sha256:" + sha(value),
      confidence: 0.9, source: { kind: "capture", ...session }, embedding: { model, vector: vector(value) },
    }, [receipt(target)], now));
    const cards = witness(owner + "-cards", value, target.id, memory);
    await attach(context, cards, visible);
    witnesses.push(cards);
  }
  await observeAll("afterRun");
  if (replay) {
    await replay();
    await observeAll("afterReplay");
  }
  if (recording) checkModel("worker", target);
  recording = false;
  for (const probe of probes) await probe();
  if (name === "mixed") {
    // A retry of an older safe copy must obey a later address denial, even
    // though its own text would still pass every content filter.
    const queued = { ...event, sessionId: "retry", eventId: "queued" };
    const input = message(safe, now, "queued-position");
    const api = services(storage, () => [], spy, true).service;
    assert.equal((await api.enqueueCapture(scope, { ...queued, messages: [input] })).status, "accepted");
    await write(async tx => {
      const { key, messages } = await storage.capture.load(tx, { scope, ...queued });
      const lease = await storage.capture.claim(tx, key, messages, { leaseMs: 60_000 });
      assert.equal(lease.status, "claimed");
      await storage.capture.abandon(tx, lease.token, { code: "model_timeout", retryable: true });
    });
    await enqueue({ ...input, content: passage }, { ...queued, eventId: "later" });
    recording = true;
    assert.equal((await api.runCapture(scope, queued, { document: true })).status, "done");
    expectRaw(input, queued);
    checkModel("queuedRetry", input, true);
    recording = false;
    const retained = await read(tx => storage.capture.load(tx, { scope, ...queued }));
    assert.equal(retained.messages[0].content, safe);
  }
  await fact(f2);
  await observeAll("afterF2");
  return failures;
}

export async function checkCase(t, name, open) {
  if (name === "mixedParaphrase") await checkParaphrase();
  assert.deepEqual(await scenario(open, name, false), [], "no-forget twin");
  t.diagnostic("no-forget twin passed");
  if (name === "mixedParaphrase") {
    assert.deepEqual(await scenario(open, name, true, true), [], "same paraphrase with safe source");
    t.diagnostic("safe-source paraphrase passed");
  }
  const failures = await scenario(open, name, true);
  if (failures.length) assert.fail(failures.join("\n"));
}

// The other packages import just the shared cases. Their CI jobs need no
// memory-adapter installation and must not register this suite a second time.
if (!new URL(import.meta.url).searchParams.has("shared")) {
  const { createMemoryAdapter } = await import("../src/index.mjs");
  for (const name of [...cases, "conflict"]) {
    test("memory " + name, async t => {
      const storage = createMemoryAdapter({
        now: clock.nowMs,
        capabilities: { rawArchive: true, inspect: true, semanticRetrieval: true, placement: true, documentCards: true },
      });
      await checkCase(t, name, owner => ({
        storage,
        async storedContent({ client, sessionId, messageId }) {
          const state = (await storage.harness.dump()).find(row => row.owner === owner);
          return state.rawRows.find(row => row.client === client && row.sessionId === sessionId &&
            row.messageId === messageId)?.content;
        },
      }));
    });
  }
}
