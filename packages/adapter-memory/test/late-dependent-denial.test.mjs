import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { allDigests, coreDigest, factIncarnationBody, FUSION_PRESETS, normalizeForHash } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";

const echoCases = ["echo-single", "4a-mixed-echo"];
export const cases = [
  ...echoCases,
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
const address = (id, source = session) => ({ ...source, messageId: id });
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

function services(storage, extract, spy = () => {}, document = false, gate = { assertOpen() {} }) {
  const deps = {
    storage, clock, config: document ? { documentCards: { enabled: true } } : {},
    documentCardSessionKey: ({ client, sessionId }) => sha(JSON.stringify([client, sessionId])), gate, tokens: { countTokens: () => 1 },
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
      sourceMessage: direct ? address(w.messageId, w.session) : null, sourceMemories: direct ? [] : [{ id, revision }],
    }));
    assert.equal(put.status, "inserted");
  }
}

// A vector-only probe cannot match while find falls back to lexical during a cache rebuild.
async function waitForVectorCoverage({ storage, scope, read }, query) {
  const readScope = { owner: scope.owner, namespaces: [scope.namespace] };
  const embedding = vector(normalizeForHash(query));
  const deadline = performance.now() + 10_000;
  do {
    const { coverage } = await read(tx => storage.vector.vector(tx, readScope, embedding, model, FUSION_PRESETS.hosted.pool));
    if (coverage.complete === true) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail("vector coverage incomplete after 10 s for " + scope.owner);
}

async function observe(context, phase, witnesses, visible, failures) {
  const { scope, service, semantic, storage, read, sibling, forgottenId, rawTurns } = context;
  const forbidden = context.forget ? [forgottenId, "automobile"] : [];
  for (const turn of rawTurns) if (turn.hidden) forbidden.push(turn.messageId, turn.content);
  if (!visible) forbidden.push(...witnesses.flatMap(w => [
    w.memory?.id, w.messageId, w.topicId, w.linked, w.direct, w.marker, w.title, w.linkedBody, w.directBody,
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
      if (visible && kind === "vector" && storage.vector) await waitForVectorCoverage(context, query);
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
              r.sessionId === (w.session ?? session).sessionId && r.messageId === w.messageId), "missing source receipt");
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
        else assert.deepEqual(card.sourceMessage, address(w.messageId, w.session));
      });
    }
  }
}

async function portCapture({ scope, storage, write }, input, text, source = session) {
  const { capture, raw } = storage;
  const key = { ...event, ...source, eventId: input.id, scope, payloadDigest: sha(serialize(input)) };
  const messages = [input];
  await write(async tx => {
    assert.equal((await capture.admit(tx, key, messages)).status, "admitted");
    if (storage.capabilities.sessionLineage) await raw.recordLineage(tx, key, messages);
  });
  const claim = () => write(tx => capture.claim(tx, key, messages, { leaseMs: 60_000 }));
  const lease = await claim();
  assert.equal(lease.status, "claimed");
  const signer = await storage.keys.userKey(scope.owner);
  const digests = await allDigests(text, signer);
  for (const { keyId, label, alg, mac } of await storage.keys.retainedDigesters?.(scope.owner) ?? []) {
    digests.push({ ...digests[0], keyId, label, alg, value: await mac(text.toLowerCase()) });
  }
  const result = await write(async tx => {
    await capture.assertEligible(tx, key, [0]);
    return capture.finish(tx, lease.token, [{
      content: text, kind: "fact", confidence: 0.9, textHash: "sha256:" + sha(text),
      ...(signer && { digests }), embedding: { model, vector: vector(text) }, receipts: [{ ...receipt(input), ...source }],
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
      const selector = { ...event, eventId: id };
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

  let prior;
  if (name === "port") prior = await populated(context, visible, failures);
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
      if (denied && (mixed || name === "time") && !safeSource) {
        const value = "Marzipan figures line the windowsill.";
        const memory = await write(tx => storage.memories.insert(tx, scope, {
          kind: "fact", origin: "inferred", text: value, textHash: "sha256:" + sha(value),
          confidence: 0.9, source: { kind: "capture", ...session }, embedding: { model, vector: vector(value) },
        }, [receipt(target)], now));
        draft = witness(owner + "-draft", value, target.id, memory);
        await attach(context, draft, true);
        await observe(context, "beforeAdmission", [draft], true, failures);
      }
      if (during) {
        // SQLite withholds card proofs for a pending message ID. Use a
        // completed ledger-only copy there, before the forget in both twins.
        const value = "Marzipan figures line the windowsill.";
        const source = storage.name === "sqlite" ? { ...session, sessionId: "during-proof" } : session;
        const proof = storage.name === "sqlite" ? { ...target, id: "during-proof" } : target;
        const { result } = await portCapture(context, proof, value, source);
        draft = witness(owner + "-during", value, proof.id, result.memories[0]);
        draft.session = source;
        await attach(context, draft, true);
      }
      await enqueue(target);
      if (during) await observe({ ...context, forget: false }, "beforeForget", [draft], true, failures);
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
  if (!["port", "conflict", "ledgerCopy"].includes(name) && !safeSource) prior = await populated(context, visible, failures);
  if (prior) witnesses.push(prior);
  await observeAll("afterRun");
  if (replay) {
    await replay();
    await observeAll("afterReplay");
  }
  if (recording) checkModel("worker", target);
  recording = false;
  // A SQLite archive in this session invalidates independent ledger-only card proofs.
  const ledgerProbes = storage.name === "sqlite" && ["port", "ledgerCopy"].includes(name);
  if (!ledgerProbes) for (const probe of probes) await probe();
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
  if (ledgerProbes) for (const probe of probes) await probe();
  if (name === "conflict" && storage.name === "sqlite") {
    recording = true;
    candidates = [f1];
    const losing = await run(second);
    if (forget) assert.deepEqual(losing.memories, []);
    else assert.ok(losing.memories.some(row => row.id === forgottenId));
    checkModel("losingCopy", target);
    assert.equal(await storedContent(address(target.id)), safe);
    // SQLite separately withholds the direct router card after a physical conflict.
    assert.equal(await read(tx => storage.documentCards.get(tx, scope, witnesses[0].direct)), null);
    assert.equal((await service.read(scope, { type: "memory", id: witnesses[0].memory.id })).status, "found");
  }
  return failures;
}

async function checkEcho(t, name, open) {
  const target = "Glaciers shaped the valley.";
  const whole = "The automobile stopped beside the lake. " + target;
  const mixed = name === "4a-mixed-echo";
  const expected = mixed ? [target, whole] : [whole];
  const twin = [];
  for (const forget of [false, true]) {
    const owner = name + (forget ? "-forgotten" : "-twin");
    const { storage, storedMemories } = await open(owner, name);
    const context = access(storage, owner);
    const { scope, read } = context;
    assert.equal(await storage.keys.userKey(owner), null);
    const inputs = [];
    const { service } = services(storage, request => {
      inputs.push(serialize(request));
      // One input position. Derive both candidates from the actual model payload.
      assert.equal(request.input.messages.length, 1);
      const [{ content }] = request.input.messages;
      return mixed ? [content.split(/(?<=\.)\s+/).at(-1), content] : [content];
    });
    let forgottenId;
    if (forget) {
      const saved = await service.save(scope, target, author, "fact");
      assert.equal(saved.status, "saved");
      forgottenId = saved.item.id;
      assert.equal((await service.forget(scope, forgottenId, author)).status, "forgotten");
    }
    const turn = message(whole);
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [turn] })).status, "accepted");
    const done = await service.runCapture(scope, event);
    assert.equal(done.status, "done");
    const rows = await storedMemories();
    const ids = done.result.memories.map(row => row.id);
    const witnesses = [];
    for (const row of rows) {
      const w = witness(name + "-" + witnesses.length, row.text, turn.id, row);
      // Make the dependency visible even on surfaces that omit memory references.
      w.title = target + " " + row.id;
      w.linkedBody = w.directBody = w.title;
      await attach(context, w, !forget);
      witnesses.push(w);
    }
    // With a working veto there is no new ID. Still query every surface using
    // the twin's real addresses, plus the forgotten ID for the memory read.
    const probes = witnesses.length ? witnesses : twin;
    const readIds = new Set([...ids, ...probes.map(w => w.memory.id)]);
    if (forget) readIds.add(forgottenId);
    const page = { cursor: null, limit: 10 };
    const list = await service.recent(scope, page);
    const find = await service.find(scope, "Glaciers", { kinds: ["memory"] });
    assert.equal(find.layers.memory.status, "ok");
    const reads = [];
    for (const id of readIds) reads.push(await service.read(scope, { type: "memory", id }));
    const topics = await read(tx => storage.placement.catalog(tx, scope, page));
    const cards = async kind => {
      const results = [];
      for (const w of probes) results.push(await read(tx => storage.documentCards.get(tx, scope, w[kind])));
      return results;
    };
    const outputs = { list, find, read: reads, title: topics, linked: await cards("linked"), direct: await cards("direct") };
    if (!forget) {
      assert.ok(inputs.some(input => input.includes(whole)));
      assert.deepEqual(rows.map(row => row.text).sort(), [...expected].sort());
      assert.deepEqual(ids.sort(), rows.map(row => row.id).sort());
      for (const [surface, output] of Object.entries(outputs)) {
        const json = serialize(output);
        for (const id of ids) assert.ok(json.includes(id), surface + " missing candidate " + id);
        assert.ok(json.includes(target), surface + " missing F1");
      }
      for (const items of [list.items, find.memories, reads.map(result => result.item)]) {
        for (const row of rows) assert.ok(items.some(item => item.id === row.id && item.text === row.text));
      }
      for (const [i, w] of witnesses.entries()) {
        assert.ok(topics.items.some(item => item.id === w.topicId && item.title === w.title));
        for (const kind of ["linked", "direct"]) assert.equal(outputs[kind][i].id, w[kind]);
      }
      twin.push(...witnesses);
      t.diagnostic("no-forget twin passed on all six surfaces");
      continue;
    }
    const failures = [];
    if (inputs.some(input => input.includes(target))) failures.push("extract received F1");
    if (rows.some(row => row.text?.includes(target))) failures.push("stored F1");
    const forbidden = [target, ...readIds, ...probes.flatMap(w => [w.topicId, w.linked, w.direct]).filter(Boolean)];
    for (const [surface, output] of Object.entries(outputs)) {
      const json = serialize(output);
      for (const marker of forbidden) if (json.includes(marker)) failures.push(surface + " returned " + marker);
    }
    if (failures.length) assert.fail(failures.join("\n"));
  }
}

export function scenarioCases(name) {
  return [
    ["no-forget twin", async (t, open) => {
      if (name === "mixedParaphrase") await checkParaphrase();
      assert.deepEqual(await scenario(open, name, false), [], "no-forget twin");
      t.diagnostic("no-forget twin passed");
    }],
    ...(name === "mixedParaphrase" ? [["safe source", async (t, open) => {
      assert.deepEqual(await scenario(open, name, true, true), [], "same paraphrase with safe source");
      t.diagnostic("safe-source paraphrase passed");
    }]] : []),
    ["", async (t, open) => {
      const failures = await scenario(open, name, true);
      if (failures.length) assert.fail(failures.join("\n"));
    }],
  ];
}

export async function checkCase(t, name, open) {
  if (echoCases.includes(name)) return checkEcho(t, name, open);
  for (const [, run] of scenarioCases(name)) await run(t, open);
}

function access(storage, owner) {
  const scope = { owner, namespace: null };
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
  return { storage, scope, write, read };
}

async function forgetOne(storage, scope) {
  const { service } = services(storage, () => []);
  const saved = await service.save(scope, f1, author, "fact");
  assert.equal(saved.status, "saved");
  assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
}

// Give every denial scenario a populated, independently observable receipt, even
// when the primary event is blanked or the model has no eligible input.
export async function populated(context, visible, failures, content = passage, id = "bound-source", beforeAdmission = async () => {}) {
  const { storage, scope, write, read } = context;
  const input = message(id === "turn-a" ? safe : "The sundial stands beside the wall.", now, id);
  const source = id === "turn-a" ? session : { ...session, sessionId: "populated" };
  const { result } = await portCapture(context, input, paraphrase, source);
  const draft = witness(scope.owner + "-prior", paraphrase, id, result.memories[0]);
  draft.session = source;
  await attach(context, draft, true);
  await observe(context, "populated", [draft], true, failures);
  const key = { scope, ...event, ...source, eventId: "late-" + id, payloadDigest: sha(content) };
  const copy = { ...input, content };
  await beforeAdmission();
  await write(async tx => {
    assert.equal((await storage.capture.admit(tx, key, [copy])).status, "admitted");
  });
  const veto = await read(tx => storage.capture.deniedModelPositions(tx, key, [input, copy]));
  assert.deepEqual(veto, visible ? [] : [0, 1]);
  await observe(context, "lateBeforeClaim", [draft], visible, failures);
  return draft;
}

export async function retainedOutputs(storage, owner, install) {
  const context = access(storage, owner);
  const { scope, read, write } = context;
  const calls = [];
  const { service, semantic } = services(storage, () => [], (stage, payload) => calls.push([stage, serialize(payload)]), true);
  if (storage.name === "memory") await install(context, f1);
  const sibling = (await service.save(scope, "Dahlia seedlings grow beside the sundial.", author, "fact")).item;
  const failures = [];
  const full = { ...context, sibling, service, semantic, rawTurns: [], forget: false };
  const draft = await populated(full, false, failures, passage, "turn-a", async () => {
    if (storage.name !== "memory") await install(context, f1);
    // Fresh addresses distinguish a copy veto from an earlier address denial.
    const hit = message(safe + " " + f1, now, "fresh");
    const control = message(safe, now, "fresh-control");
    const key = { scope, ...event, payloadDigest: sha(hit.content) };
    assert.deepEqual(await read(tx => storage.capture.deniedModelPositions(tx, key, [hit, control])), [0]);
  });
  const line = message(safe.slice(0, -1) + "\n" + f1 + "\nOther notes", now, "line");
  const clean = message(safe, now, "control");
  const key = { scope, ...second, payloadDigest: sha(line.content) };
  await write(tx => storage.capture.admit(tx, key, [line, clean]));
  assert.deepEqual(await read(tx => storage.capture.deniedModelPositions(tx, key, [line, clean])), [0]);
  calls.length = 0;
  assert.equal((await service.runCapture(scope, { ...session, eventId: "late-turn-a" }, { document: true })).status, "done");
  assert.deepEqual(calls, []);
  await observe(full, "retainedAfterRun", [draft], false, failures);
  assert.deepEqual(failures, []);
}

export async function cardChecks(storage) {
  const { scope, write, read } = access(storage, "amendments");
  await forgetOne(storage, scope);
  const { capture, documentCards: cards, fence, documentCardCandidates } = storage;
  if (storage.name === "memory") assert.ok(documentCardCandidates);
  const key = { scope, ...event, payloadDigest: sha(safe) };
  const source = address("turn-a");
  const card = { id: "parent", scope, origin: "manual", title: "Notes", body: "Garden notes.",
    contentHash: sha("Garden notes."), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const bound = { ...card, id: "bound", body: safe, contentHash: sha(safe),
    sentences: [{ start: 0, end: safe.length, source }] };
  const amendment = { amendmentId: "amend", date: "2025-01-02", sourceMessage: source, sentence: paraphrase, quote: safe };
  await write(async tx => {
    assert.equal((await capture.admit(tx, key, [message(safe)])).status, "admitted");
    for (const c of [card, bound]) assert.equal((await cards.put(tx, scope, c)).status, "inserted");
    assert.equal((await cards.amend(tx, scope, card.id, amendment)).status, "inserted");
  });
  const selection = { owner: scope.owner, namespaces: [null] };
  const refs = [{ type: "card", namespace: null, id: bound.id }];
  for (const denied of [false, true]) {
    if (denied) await write(tx => capture.admit(tx, { ...key, ...second, payloadDigest: sha(passage) }, [message(passage)]));
    assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, key, [message(safe)])), denied ? [0] : []);
    const list = await read(tx => cards.list(tx, scope));
    for (const item of [await read(tx => cards.get(tx, scope, card.id)), list.find(row => row.id === card.id)]) {
      assert.equal(item.amendments.length, denied ? 0 : 1);
      for (const marker of [paraphrase, safe, source.messageId, source.sessionId]) {
        assert.equal(serialize(item).includes(marker), !denied);
      }
    }
    assert.equal(!!await read(tx => cards.get(tx, scope, bound.id)), !denied);
    assert.equal(list.some(row => row.id === bound.id), !denied);
    // SQLite requires archived source evidence at its fence even before denial.
    const expected = denied || storage.name === "sqlite" ? [] : refs;
    assert.deepEqual(await read(tx => fence.assertVisible(tx, selection, refs)), expected);
    if (documentCardCandidates) {
      const found = await read(tx => documentCardCandidates.lexical(tx, selection, "notebook", 10));
      assert.deepEqual(found.rows.map(row => row.ref.id), denied ? [] : [bound.id]);
    }
  }
}

export async function limits(storage, owner = "limits") {
  const { scope, write, read } = access(storage, owner);
  await forgetOne(storage, scope);
  const key = { scope, ...event, payloadDigest: sha("limits") };
  const batch = [19_999, 20_000, 20_001].map(n => "x".repeat(n))
    .concat([4999, 5000, 5001].map(n => "㍿".repeat(n).normalize("NFKC")),
      [1999, 2000, 2001].map(n => "Go. ".repeat(n)), safe)
    .map((text, i) => message(text, Number.MAX_SAFE_INTEGER, "limit-" + i));
  const { capture } = storage;
  assert.equal((await write(tx => capture.admit(tx, key, batch))).status, "admitted");
  for (const copies of [batch.map(m => ({ ...m, content: safe })), batch]) {
    assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, key, copies)), [2, 5, 8]);
  }
}

export async function refreshChecks(open) {
  for (const phase of ["pre-send", "dispatch", "document"]) {
    const storage = await open("race-" + phase);
    const { scope, write } = access(storage, "race-" + phase);
    await forgetOne(storage, scope);
    const calls = [];
    let committed = false;
    let refreshed = false;
    let sent = false;
    const capture = { ...storage.capture, async deniedModelPositions(...args) {
      const veto = await storage.capture.deniedModelPositions(...args);
      if (committed && veto.length) refreshed = true;
      return veto;
    } };
    const sibling = message("Dahlia seedlings grow beside the sundial.", now, "turn-b");
    const gate = { async assertOpen(_owner, point) {
      if (point === "dispatch" && committed && phase === "document") assert.ok(refreshed, "document refresh before dispatch");
      if (point === "dispatch" && phase === "pre-send") assert.ok(refreshed, "refresh before dispatch gate");
      if (committed || point !== (phase === "document" ? "pre-send" : phase) || (phase === "document" && !sent)) return;
      const key = { ...second, scope, payloadDigest: sha(passage) };
      await write(tx => storage.capture.admit(tx, key, [message(passage)]));
      committed = true;
    } };
    const { service } = services({ ...storage, capture }, () => [], (stage, request) => {
      if (stage === "extract") sent = true;
      if (committed) calls.push([stage, serialize(request).toLowerCase()]);
    }, true, gate);
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [message(safe), sibling] })).status, "accepted");
    const done = await service.runCapture(scope, event, { document: true });
    assert.equal(done.status, "done", phase + " " + done.code);
    assert.ok(committed && refreshed, phase);
    assert.ok(calls.some(([stage, text]) => stage === (phase === "document" ? "embed" : "extract") &&
      text.includes("dahlia")), phase + " missing sibling " + serialize(calls));
    for (const [, text] of calls) assert.doesNotMatch(text, /greenhouse|automobile|turn-a/);
  }
}

export async function installFact({ scope, write, storage }, content, mode, key, shingles, actionId = "first") {
  const text = { digests: [await coreDigest(content, key)] };
  if (shingles) Object.assign(text, { keyId: key?.id ?? null, shingles });
  const fact = { ...scope, kind: "text", origin: "forget", actionId, mode, text };
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
}

export async function sentenceChecks(storage, owner, signer, labels, rotate) {
  const context = access(storage, owner);
  const { scope, read, write } = context;
  const { capture } = storage;
  const { passageShingles } = await import("../../core/src/index.mjs");
  const short = "Go.";
  const grams = signer ? await passageShingles(short, signer, labels) : [];
  assert.deepEqual(grams, []);
  await installFact(context, short, "full", signer, grams);
  const key = { scope, ...event, payloadDigest: sha(short) };
  const hit = message(safe + " " + short);
  const control = message(safe, now, "other");
  const calls = [];
  const { service } = services(storage, () => [], stage => calls.push(stage));
  const veto = batch => read(tx => capture.deniedModelPositions(tx, key, batch));
  assert.deepEqual(await veto([hit, control]), [0]);
  assert.equal((await write(tx => capture.admit(tx, key, [hit]))).status, "admitted");
  assert.deepEqual(await veto([message(safe), control]), [0]);
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.deepEqual(calls, []);
  if (rotate) await rotate();
  // Different addresses and digests keep each shape independent.
  for (const [i, mode] of ["exact", "full", "full", "exact"].entries()) {
    const content = ["Yellow flowers.", "Stone path.", f1, "The valley is quiet."][i];
    const shingles = i >= 2 && signer ? await passageShingles(content, signer, labels) : undefined;
    if (shingles) assert.ok(shingles.length);
    const id = "case-" + i;
    await installFact(context, content, mode, signer, shingles, id);
    const copy = message(safe + " " + content, now, id);
    const next = { ...key, eventId: id, payloadDigest: sha(copy.content) };
    assert.deepEqual(await veto([copy, control]), [0]);
    assert.equal((await write(tx => capture.admit(tx, next, [copy]))).status, "admitted");
    assert.deepEqual(await veto([{ ...copy, content: safe }, control]), [0]);
  }
}

export async function batchOutputs(storage, owner, install, bodies) {
  const context = access(storage, owner);
  const { read, write, scope } = context;
  const { service, semantic } = services(storage, () => []);
  const sibling = (await service.save(scope, "Dahlia seedlings grow beside the sundial.", author, "fact")).item;
  const full = { ...context, sibling, service, semantic, rawTurns: [], forget: false };
  const failures = [];
  const { result } = await portCapture(context, message(safe), paraphrase);
  const draft = witness(owner, paraphrase, "turn-a", result.memories[0]);
  await attach(context, draft, true);
  await install(context);
  await observe(full, "before", [draft], true, failures);
  const key = { scope, ...second, payloadDigest: sha(serialize(bodies)) };
  const batch = bodies.map(body => message(body, now, body.includes("\0") ? "other" : "turn-a"));
  const veto = copies => read(tx => storage.capture.deniedModelPositions(tx, key, copies));
  const expected = batch.map((_, i) => i);
  const fresh = await veto(batch);
  assert.equal((await write(tx => storage.capture.admit(tx, key, batch))).status, "admitted");
  await observe(full, "beforeClaim", [draft], false, failures);
  assert.deepEqual({ failures, fresh, persisted: await veto(batch.map(m => ({ ...m, content: safe }))) },
    { failures: [], fresh: expected, persisted: expected });
}

export async function tokenChecks(t, storage, owner, signer) {
  const context = access(storage, owner);
  const { scope, write, read } = context;
  const ports = storage.capture;
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  await installFact(context, f1, "exact", signer);
  const classified = () => sign.mock.calls.some(({ arguments: args }) =>
    new TextDecoder().decode(args[2]) === safe.toLowerCase());
  for (const change of ["forged", "batch", "event", "fact"]) {
    const key = { scope, ...event, eventId: change, payloadDigest: sha(change) };
    const clear = message(safe, now, change);
    const input = ["event", "fact"].includes(change) ? clear : { ...clear, content: passage };
    const token = change === "forged" ? { blocked: new Set() } :
      await read(tx => ports.prepareSourceDenials(tx, change === "event" ? { ...key, eventId: "other" } : key, [clear]));
    assert.ok(token);
    if (change === "fact") await installFact(context, safe, "exact", signer, undefined, "new");
    sign.mock.resetCalls();
    assert.equal((await write(tx => ports.admit(tx, key, [input], token))).status, "admitted");
    if (change === "event" && signer) assert.ok(classified(), "other event must recompute");
    const probe = { ...clear, content: "An unrelated control." };
    assert.deepEqual(await read(tx => ports.deniedModelPositions(tx, key, [probe])), change === "event" ? [] : [0], change);
  }
}

export async function wrapperChecks(t, storage, owner, signer) {
  const context = access(storage, owner);
  const { scope, write, read } = context;
  const ports = storage.capture;
  await installFact(context, f1, "exact", signer);
  const sign = t.mock.method(globalThis.crypto.subtle, "sign");
  const classified = () => sign.mock.calls.some(({ arguments: args }) =>
    new TextDecoder().decode(args[2]) === safe.toLowerCase());
  let reclassified;
  const capture = { ...ports, async admit(tx, key, messages) {
    sign.mock.resetCalls();
    const result = await ports.admit(tx, key, messages);
    reclassified = classified();
    return result;
  } };
  const { service } = services({ ...storage, capture }, () => []);
  const messages = [message(safe), message(passage, now, "hit")];
  assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  assert.equal(reclassified, false, "wrapper reclassified under lock");
  const key = { scope, ...second, payloadDigest: sha(safe) };
  const probes = messages.map(m => ({ ...m, content: safe }));
  const token = await read(tx => ports.prepareSourceDenials(tx, key, structuredClone(probes)));
  sign.mock.resetCalls();
  assert.deepEqual(await write(tx => ports.deniedModelPositions(tx, key, probes, token)), [1]);
  assert.equal(classified(), false, "veto reclassified under lock");
  assert.deepEqual(await read(tx => ports.deniedModelPositions(tx, key, probes)), [1]);
  sign.mock.resetCalls();
  assert.equal((await write(tx => ports.admit(tx, key, probes))).status, "admitted");
  assert.ok(classified(), "unprepared port must classify under lock");
}

export async function blankedOutputs(storage, owner, signer) {
  const { coreFingerprintLabels, passageShingles, capabilities } = await import("../../core/src/index.mjs");
  const context = access(storage, owner);
  const { scope, read, write } = context;
  const calls = [];
  const { service, semantic } = services(storage, () => []);
  const sibling = (await service.save(scope, "Dahlia seedlings grow beside the sundial.", author, "fact")).item;
  const { result } = await portCapture(context, message(safe), paraphrase);
  const draft = witness(owner, paraphrase, "turn-a", result.memories[0]);
  await attach(context, draft, true);
  const full = { ...context, sibling, service, semantic, rawTurns: [], forget: false };
  const failures = [];
  await observe(full, "safe ledger", [draft], true, failures);
  const text = { digests: [await coreDigest(f1, signer)], keyId: signer.id,
    shingles: await passageShingles(f1, signer, coreFingerprintLabels) };
  // Native SQLite has no signer. Keep a comparable whole-text alias for
  // the independent local reader, and use hosted-style Core for enqueue.
  if (storage.name === "sqlite") text.digests.push(await coreDigest(f1));
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "marker", mode: "full", text };
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const { capture } = storage;
  const hosted = { ...storage, capabilities: capabilities({ ...storage.capabilities,
    fingerprintKey: true, shingleSuppression: true }), keys: { async userKey() { return signer; } },
    capture: { ...capture, admit(tx, key, batch) {
      assert.equal(batch[0].content, "");
      // A three-argument wrapper cannot accidentally discard the binding.
      return capture.admit(tx, key, structuredClone(batch));
    } } };
  const runner = services(hosted, () => [], (stage, payload) => calls.push([stage, payload])).service;
  assert.equal((await runner.enqueueCapture(scope, { ...second, messages: [message(passage)] })).status, "accepted");
  const stored = await read(tx => capture.load(tx, { ...second, scope }));
  assert.equal(stored.messages[0].content, "");
  await observe(full, "before claim", [draft], false, failures);
  assert.equal((await runner.runCapture(scope, second)).status, "done");
  assert.deepEqual(calls, []);
  await observe(full, "after claim", [draft], false, failures);
  assert.deepEqual(failures, []);
  const key = { scope, ...event, payloadDigest: sha("blank") };
  const blank = message("", now, "legitimate");
  await write(tx => capture.admit(tx, key, [blank], { marked: [0] }));
  assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, key, [message(safe), { ...blank, content: safe }])), [0]);

  // Interrupt the private binding before marking. Only the bound originals
  // are evidence. A forged preparation must not clear either position.
  const originals = [message(passage, now, "missing")];
  const missing = { ...key, eventId: "missing", payloadDigest: sha(serialize(originals)) };
  await write(tx => {
    capture.bindSourceCopies(tx, missing, originals, [0]);
    return capture.admit(tx, missing, [{ ...originals[0], content: "" }], { blocked: new Set() });
  });
  assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, missing, [{ ...originals[0], content: safe }])), [0]);
  const mismatch = { ...missing, eventId: "bad" };
  const changed = { ...mismatch, payloadDigest: sha("changed") };
  const source = message(passage, now, "bad");
  const admitted = await write(tx => {
    capture.bindSourceCopies(tx, mismatch, [source], [0])([0]);
    return capture.admit(tx, changed, [{ ...source, content: "" }], { blocked: new Set() });
  });
  assert.equal(admitted.status, "admitted");
  assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, changed, [{ ...source, content: safe }])), [0]);
}

function assertStoredExact(storage, stored, expected) {
  // PostgreSQL labels keyed aliases with their pipeline. The sequence,
  // proof and every other field must round-trip unchanged.
  assert.deepEqual(stored, storage.name === "postgres"
    ? { ...expected, digests: expected.digests.map(digest => ({ ...digest, label: "core" })) }
    : expected);
}

export const quoteCases = [
  ["zh", '"雪松的枝條橫跨果園小徑。"', '我記下了。"雪松的枝條橫跨果園小徑。"'],
  ["en", '"Cedar branches stretch across the orchard path."', 'Noted."Cedar branches stretch across the orchard path." Then we left.'],
];

export async function quoteChecks(storage, owner, signer, forgotten, content) {
  const { keyedExactText } = await import("../../core/src/index.mjs");
  const { keyedForgetPassages } = await import("../../core/src/privacy/legacy-passages.mjs");
  const context = access(storage, owner);
  const { scope, read, write } = context;
  const { service, semantic } = services(storage, () => []);
  const sibling = (await service.save(scope, "Dahlia seedlings grow beside the sundial.", author, "fact")).item;
  const surface = { ...context, sibling, service, semantic, rawTurns: [], forget: false };
  const failures = [];
  const text = await keyedExactText(forgotten, signer);
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "quote", mode: "exact", text };
  const draft = await populated(surface, false, failures, content, "turn-a", async () => {
    await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  });
  const snapshot = await read(tx => storage.suppressions.snapshot(tx, scope, {}));
  const stored = snapshot.passages.find(row => row.fact.actionId === "quote").fact;
  assertStoredExact(storage, stored.text, text);
  // Exercise the keyed decision even on SQLite, whose native reader has no signer.
  const match = keyedForgetPassages(scope, [stored], "");
  assert.equal(await match(content, [signer]), true);
  assert.equal(await match(safe, [signer]), false);
  const calls = [];
  const runner = services(storage, () => [], stage => calls.push(stage)).service;
  assert.equal((await runner.runCapture(scope, { ...session, eventId: "late-turn-a" })).status, "done");
  assert.deepEqual(calls, []);
  await observe(surface, "after claim", [draft], false, failures);
  assert.deepEqual((await pages(cursor => service.listRawMessages(scope, { cursor, limit: 1 }))).flatMap(page => page.items), []);
  // SQLite withholds even unrelated rows when only an HMAC is available.
  assert.deepEqual(failures, storage.name === "sqlite" ?
    ["lateBeforeClaim / recent / missing unaffected sibling", "after claim / recent / missing unaffected sibling"] : []);
}

export async function budgetChecks(storage, owner, signer) {
  const { keyedForgetPassages, MAX_BOUNDARY_SIGNATURES } = await import("../../core/src/privacy/legacy-passages.mjs");
  const { keyedExactText, coreFingerprintLabels, passageShingles } = await import("../../core/src/index.mjs");
  const context = access(storage, owner);
  const { scope, read, write } = context;
  const { capture } = storage;
  const legacy = { digests: [await coreDigest(f1, signer)] };
  const exact = await keyedExactText(f1, signer);
  const full = { ...legacy, keyId: signer.id, shingles: await passageShingles(f1, signer, coreFingerprintLabels) };
  const future = { ...exact, sentenceMacs: { ...exact.sentenceMacs, version: 999 } };
  assert.equal(exact.sentenceMacs.keyId, signer.id);
  assert.deepEqual(exact.sentenceMacs.values, [legacy.digests[0].value]);
  const turn = n => Array.from({ length: n }, (_, i) => "Notebook row " + i + ".").join(" ");
  assert.equal(MAX_BOUNDARY_SIGNATURES, 2_048);
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "budget", mode: "exact", text: legacy };
  // 63 distinct sentences need 2,016 confirmations. 64 need 2,080.
  const under = turn(63), over = turn(64);
  for (const text of [full, exact, legacy, future]) {
    const match = keyedForgetPassages(scope, [{ ...fact, mode: text === full ? "full" : "exact", text }], "");
    for (const hit of [passage, f1 + " " + safe, f1, safe + "\n" + f1 + "\n" + safe]) {
      assert.equal(await match(hit, [signer]), true);
    }
    assert.equal(await match(under, [signer]), false);
    assert.equal(await match(over + " " + f1, [signer]), true, "check late single sentences before long runs");
    assert.equal(await match(over, [signer]), text === full ? false : "unavailable");
  }
  // Matching must not even consult the stored sequence to choose runs.
  const guarded = { ...exact, get sentenceMacs() { assert.fail("matcher read sentenceMacs"); } };
  const exhaustive = keyedForgetPassages(scope, [{ ...fact, text: guarded }], "");
  assert.equal(await exhaustive(passage, [signer]), true);
  assert.equal(await exhaustive(safe, [signer]), false);

  // Concurrent rows share the fact index. A new read builds its own.
  let scans = 0;
  const counted = [...full.shingles];
  counted[Symbol.iterator] = function () {
    scans++;
    return Array.prototype[Symbol.iterator].call(this);
  };
  const compile = () => keyedForgetPassages(scope, [{ ...fact, mode: "full", text: { ...full, shingles: counted } }], "");
  const sameRead = compile();
  assert.deepEqual(await Promise.all([sameRead(safe, [signer]), sameRead(passage, [signer])]), [false, true]);
  assert.equal(scans, 1);
  assert.equal(await compile()(safe, [signer]), false);
  assert.equal(scans, 2);

  const ordered = await keyedExactText("Sing! Sing! Dance.", signer);
  assert.equal(ordered.sentenceMacs.values.length, 3);
  assert.equal(ordered.sentenceMacs.values[0], ordered.sentenceMacs.values[1]);
  const sequence = keyedForgetPassages(scope, [{ ...fact, text: ordered }], "");
  assert.equal(await sequence("Sing! Sing! Sing! Dance.", [signer]), true);
  assert.equal(await sequence("Sing!Sing! Dance.", [signer]), false, "same sentences, different whole MAC");
  assert.equal(await sequence("Dance. Sing! Sing!", [signer]), false);
  const damaged = structuredClone(ordered);
  damaged.sentenceMacs.values.reverse();
  const fallback = keyedForgetPassages(scope, [{ ...fact, text: damaged }], "");
  assert.equal(await fallback("Sing! Sing! Dance.", [signer]), true);
  const go = { digests: [await coreDigest("Go.", signer)], keyId: signer.id, shingles: [] };
  const tiny = keyedForgetPassages(scope, [{ ...fact, mode: "full", text: go }], "");
  assert.equal(await tiny(over, [signer]), false);
  assert.equal(await tiny(over + " Go.", [signer]), true);
  const many = keyedForgetPassages(scope, [{ ...fact, mode: "full", text: full }], "");
  assert.equal(await many(Array(390).fill("Every automobile must stop before entering bridges.").join(" "), [signer]), false);
  // Install the authenticated body and a legacy fact separately, never
  // converting the latter to a whole-turn comparison.
  const view = services(storage, () => []);
  const sibling = (await view.service.save(scope, "Dahlia seedlings grow beside the sundial.", author, "fact")).item;
  const { result } = await portCapture(context, message(safe), paraphrase);
  const draft = witness(owner, paraphrase, "turn-a", result.memories[0]);
  await attach(context, draft, true);
  const surface = { ...context, ...view, sibling, rawTurns: [], forget: false };
  const failures = [];
  await observe(surface, "before budget", [draft], true, failures);
  const other = { ...fact, actionId: "new", text: await keyedExactText(f2, signer) };
  await write(tx => storage.suppressions.writeFact(tx, other, sha(factIncarnationBody(other))));
  const snapshot = await read(tx => storage.suppressions.snapshot(tx, scope, {}));
  const stored = snapshot.passages.find(({ fact }) => fact.actionId === "new").fact;
  assertStoredExact(storage, stored.text, other.text);
  const persisted = keyedForgetPassages(scope, [stored], "");
  assert.equal(await persisted(under, [signer]), false);
  assert.equal(await persisted(over, [signer]), "unavailable");
  if (storage.name !== "sqlite") {
    const probe = { scope, ...event, payloadDigest: sha(under + over) };
    const copies = [message(under, now, "under"), message(over, now, "over")];
    assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, probe, copies)), [1]);
  }
  await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
  const key = { scope, ...second, payloadDigest: sha(over) };
  const batch = [message(over)];
  const token = await read(tx => capture.prepareSourceDenials(tx, key, batch));
  await write(tx => capture.admit(tx, key, batch, token));
  assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, key, [message(safe)])), [0]);
  const calls = [];
  const { service } = services(storage, () => [], stage => calls.push(stage));
  await observe(surface, "budget", [draft], false, failures);
  // The native keyless store cannot clear even the unrelated sibling
  // against a MAC-only fact. Require that separate fail-closed outcome.
  assert.deepEqual(failures, storage.name === "sqlite" ? ["budget / recent / missing unaffected sibling"] : []);
  assert.equal((await service.runCapture(scope, second)).status, "done");
  assert.deepEqual(calls, []);
}

export async function dispatchChecks(storage, owner) {
  const context = access(storage, owner);
  const { scope, read, write } = context;
  await installFact(context, f1, "exact", null);
  const ports = storage.capture;
  const order = [];
  const capture = { ...ports,
    async prepareSourceDenials(...args) {
      order.push("prepare");
      return ports.prepareSourceDenials(...args);
    },
    async claim(...args) {
      order.push("claim");
      return ports.claim(...args);
    },
    async deniedModelPositions(...args) {
      assert.ok(args[3], "dispatch must present a preparation");
      return ports.deniedModelPositions(...args);
    } };
  const { service } = services({ ...storage, capture }, () => []);
  assert.equal((await service.enqueueCapture(scope, { ...event, messages: [message(safe)] })).status, "accepted");
  order.length = 0;
  assert.equal((await service.runCapture(scope, event)).status, "done");
  assert.deepEqual(order, storage.name === "postgres" ? ["prepare", "claim", "prepare"] : ["claim", "prepare"]);
  const key = { scope, ...second, payloadDigest: sha(safe) };
  const batch = [message(safe, now, "outside")];
  const token = await read(tx => ports.prepareSourceDenials(tx, key, batch));
  const check = messages => write(tx => ports.deniedModelPositions(tx, key, messages, token));
  assert.deepEqual(await check(batch), []);
  assert.deepEqual(await check([{ ...batch[0], content: passage }]), [0]);
  await installFact(context, safe, "exact", null, undefined, "second");
  assert.deepEqual(await check(batch), [0]);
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
        async storedMemories() {
          const state = (await storage.harness.dump()).find(row => row.owner === owner);
          return state.rows.map(entry => entry.row);
        },
        async storedContent({ client, sessionId, messageId }) {
          const state = (await storage.harness.dump()).find(row => row.owner === owner);
          return state.rawRows.find(row => row.client === client && row.sessionId === sessionId &&
            row.messageId === messageId)?.content;
        },
      }));
    });
  }
  const local = (extra = {}) => createMemoryAdapter({ now: clock.nowMs, capabilities: {
    rawArchive: true, documentCards: true, semanticRetrieval: true, inspect: true, placement: true, ...extra,
  } });
  for (const check of [tokenChecks, wrapperChecks, sentenceChecks, blankedOutputs, budgetChecks, dispatchChecks]) {
    test("memory " + check.name, async t => {
      const storage = local({ fingerprintKey: true, shingleSuppression: true });
      const key = await storage.keys.userKey(check.name);
    if ([blankedOutputs, budgetChecks, dispatchChecks].includes(check)) return check(storage, check.name, key);
    if (check !== sentenceChecks) return check(t, storage, check.name, key);
      const { coreFingerprintLabels } = await import("../../core/src/index.mjs");
      await check(storage, check.name, key, coreFingerprintLabels,
        () => storage.harness.setFingerprintSecret("synthetic-rotation"));
    });
  }
  for (const [lang, forgotten, content] of quoteCases) {
    test("memory quote-led exact " + lang, async () => {
      const storage = local({ fingerprintKey: true, shingleSuppression: true });
      const owner = "quote-" + lang;
      await quoteChecks(storage, owner, await storage.keys.userKey(owner), forgotten, content);
    });
  }
  test("memory SHA sentences", () => sentenceChecks(local(), "sha"));
  test("memory retained full outputs", async () => {
    const storage = local({ fingerprintKey: true, shingleSuppression: true });
    const { coreFingerprintLabels, passageShingles } = await import("../../core/src/index.mjs");
    await retainedOutputs(storage, "full", async (context, text) => {
      const key = await storage.keys.userKey(context.scope.owner);
      await installFact(context, text, "full", key, await passageShingles(text, key, coreFingerprintLabels));
      await storage.harness.setFingerprintSecret("synthetic-rotation");
    });
  });
  test("memory preparation checks changed facts, copies and rotation", async t => {
    const sign = t.mock.method(globalThis.crypto.subtle, "sign");
    for (const change of ["fact", "copy", "ring"]) {
      const storage = local({ fingerprintKey: true, shingleSuppression: true });
      const { read, write, scope } = access(storage, change);
      const signer = await storage.keys.userKey(scope.owner);
      const install = async (text, actionId) => {
        const fact = { ...scope, kind: "text", origin: "forget", actionId, mode: "exact",
          text: { digests: [await coreDigest(text, signer)] } };
        await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
      };
      await install(f1, "first");
      const key = { scope, ...event, payloadDigest: sha(safe) };
      const { capture } = storage;
      const prepared = await read(tx => capture.prepareSourceDenials(tx, key, [message(safe)]));
      assert.ok(prepared);
      if (change === "fact") await install(safe, "second");
      if (change === "ring") await storage.harness.setFingerprintSecret("synthetic-rotation");
      sign.mock.resetCalls();
      const input = message(change === "copy" ? passage : safe);
      assert.equal((await write(tx => capture.admit(tx, key, [input], prepared))).status, "admitted");
      if (change === "ring") assert.ok(sign.mock.calls.some(({ arguments: args }) =>
        new TextDecoder().decode(args[2]) === safe.toLowerCase()));
      assert.deepEqual(await read(tx => capture.deniedModelPositions(tx, key, [message("A clean control.")])),
        change === "ring" ? [] : [0]);
    }
  });
  test("memory limits", () => limits(local()));
  test("memory bound cards and amendments", () => cardChecks(local({ documentCardSearch: true })));
  test("memory extraction and document refresh", () => refreshChecks(() => local()));
  test("memory rotated exact MAC on sentence and line boundaries", async () => {
    const storage = local({ fingerprintKey: true, shingleSuppression: true });
    await retainedOutputs(storage, "rotation", async ({ scope, write }, text) => {
      const key = await storage.keys.userKey(scope.owner);
      const fact = { ...scope, kind: "text", origin: "forget", actionId: "old", mode: "exact",
        text: { digests: [await coreDigest(text, key)] } };
      await write(tx => storage.suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
      await storage.harness.setFingerprintSecret("synthetic-rotation");
      assert.notEqual((await storage.keys.userKey(scope.owner)).id, key.id);
    });
  });
  test("finish after embedding does not require another dispatch signer", async () => {
    const storage = local();
    const scope = { owner: "post-embedding", namespace: null };
    let embedded = false;
    const capture = { ...storage.capture, async deniedModelPositions(...args) {
      assert.equal(embedded, false);
      return storage.capture.deniedModelPositions(...args);
    } };
    const { service } = services({ ...storage, capture }, () => [note], stage => {
      if (stage === "embed") embedded = true;
    });
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [message(safe)] })).status, "accepted");
    const done = await service.runCapture(scope, event);
    assert.ok(embedded);
    assert.equal(done.status, "done");
    assert.equal(done.result.memories.length, 1);
  });
  test("undeclared storage keeps capture dispatch without a veto", async () => {
    const { durableSourceDenials, capture: { deniedModelPositions, ...capture }, ...storage } = local({ rawArchive: false });
    assert.equal(durableSourceDenials, true);
    const calls = [];
    const scope = { owner: "undeclared", namespace: null };
    const { service } = services({ ...storage, capture }, () => [], stage => calls.push(stage));
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [message(safe)] })).status, "accepted");
    assert.equal((await service.runCapture(scope, event)).status, "done");
    assert.deepEqual(calls, ["extract"]);
  });
  test("rawless forwarding wrapper cannot dispatch without a veto", async () => {
    const storage = local({ rawArchive: false });
    const { scope, read } = access(storage, "wrapper");
    await forgetOne(storage, scope);
    const calls = [];
    const { deniedModelPositions, ...capture } = storage.capture;
    const api = store => services(store, () => [], (...args) => calls.push(args), true).service;
    const wrapped = api({ ...storage, capture });
    assert.equal((await wrapped.enqueueCapture(scope, { ...event, messages: [message(passage)] })).status, "accepted");
    const key = (await read(tx => capture.load(tx, { ...event, scope }))).key;
    assert.deepEqual(await read(tx => deniedModelPositions(tx, key, [message(safe), message(passage)])), [0, 1]);
    await assert.rejects(wrapped.runCapture(scope, event, { document: true }), { code: "capability_unavailable" });
    assert.deepEqual(calls, []);
    assert.equal((await read(tx => capture.status(tx, scope, event.eventId, event.client))).status, "pending");
    assert.equal((await api(storage).runCapture(scope, event, { document: true })).status, "done");
    assert.deepEqual(calls, []);
  });
}

export async function deniedCatalog(storage) {
  const context = access(storage, "catalog");
  const { scope, read, write } = context;
  await forgetOne(storage, scope);
  const { result } = await portCapture(context, message(safe), note);
  const draft = witness(scope.owner, note, "turn-a", result.memories[0]);
  await attach(context, draft, true);
  const load = () => read(tx => storage.placement.catalog(tx, scope, { cursor: null, limit: 10 }));
  assert.equal((await load()).items[0].id, draft.topicId);
  const key = { ...second, scope, payloadDigest: sha(passage) };
  assert.equal((await write(tx => storage.capture.admit(tx, key, [message(passage)]))).status, "admitted");
  return load;
}
