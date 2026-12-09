import assert from "node:assert/strict";
import test from "node:test";
import { capabilities, regroupTopics } from "@cairn-ink/core";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { coreDigest, coreFingerprintLabels, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { MAX_ISLANDS } from "../../core/src/topics/regroup-plan.mjs";
import { createCardRawSourceChecks } from "../src/context-raw-read.mjs";
import { createDocumentCardStore, createForgottenReceiptCheck } from "../src/document-cards.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryStore } from "../src/memory-store.mjs";
import { createFactStore } from "../src/privacy.mjs";
import { createRawPorts } from "../src/raw.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { createCardVisibility, createCardVisibilityInputs } from "../src/retrieval.mjs";
import { createTopicStore } from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

function fixture(_t, scope = personal) {
  const flags = capabilities({ placement: true, documentCards: true, rawArchive: true });
  const now = () => 100;
  const newId = () => crypto.randomUUID();
  const work = createUnitOfWork({}, now, true);
  const { uow, port, runSeed } = work;
  const keys = { async userKey() { return null; } };
  const ringKeys = async () => [];
  const matchFacts = createFactMatcher(false);
  const raw = createRawPorts(work, keys, ringKeys, coreFingerprintLabels);
  const { receiptReadSafety } = createReceiptReadSafety(ringKeys, raw.receiptSourcesVisible);
  const { sourceVisible } = createCardRawSourceChecks(raw, matchFacts, receiptReadSafety);
  const checkReceipt = createForgottenReceiptCheck(matchFacts, ringKeys);
  const { cardVisibilityInput, amendmentWithheld } =
    createCardVisibilityInputs(matchFacts, keys, sourceVisible, raw.sourceWithholding, checkReceipt);
  const documentCards = createDocumentCardStore(port, now, cardVisibilityInput, amendmentWithheld, false, undefined, checkReceipt);
  const { memories } = createMemoryStore(port, flags, newId, matchFacts);
  const { suppressions } = createFactStore(port, runSeed, { now }, matchFacts);
  const rebuild = (scopeOverride = scope) => {
    const placement = createTopicStore(port, flags, newId, now, matchFacts, {},
      createCardVisibility(cardVisibilityInput), raw.maskedTopicSourceReader);
    return helpers({ uow, placement, memories, raw: raw.raw, suppressions, documentCards }, scopeOverride);
  };
  const rows = (selected = scope) => uow.run(selected.owner, { readOnly: true }, tx =>
    port.read(tx, selected, getState => structuredClone(getState().topics.get(selected.namespace))));
  const removeMask = () => runSeed(scope.owner, tx => port.write(tx, scope, "conditional", () =>
    (getState, _markDirty, run) => {
      for (const [id, { fact }] of getState().facts) if (fact.actionId === "mask") getState().facts.delete(id);
      run.stateWritten = true;
    }));
  return { store: rebuild(), rebuild, rows, removeMask };
}

const personal = { owner: "owner", namespace: null };
const binding = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";
const maskedText = "The kiln contact is [REDACTED].";
const block = "a".repeat(64);

function helpers(adapter, scope) {
  const { uow, raw, memories, placement, suppressions, documentCards } = adapter;
  const store = topicRegroupFixture({ ...adapter, scope, regroup: regroupTopics });
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);

  async function archive(address) {
    const result = await write(tx => raw.archive(tx, { ...address, scope, eventId: address.sessionId, payloadDigest: block },
      [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]));
    assert.equal(result.archived, 1);
  }

  async function hiddenTopic(newL2Title, parentIds = [], parentL2Ids = []) {
    await archive(binding);
    const text = "Evidence for kiln maintenance";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact",
      origin: "explicit", confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null },
    [{ ...binding, role: "user", excerpt: rawText, occurredAtMs: 1 }], 2));
    const { createdTopics } = await store.file({ memoryId, revision }, {
      parentIds, newL1: { title: "Kiln maintenance", parentL2Ids, ...(newL2Title && { newL2Title }) },
    });
    return { id: createdTopics.find(({ level }) => level === "L1").id, memoryId,
      islandId: createdTopics.find(({ level }) => level === "L2")?.id };
  }

  async function cardTopic(parentL2Ids = []) {
    const address = { ...binding, sessionId: "guides", messageId: "guide" };
    await archive(address);
    const { memoryId, revision } = await store.save("Evidence for the kiln guide");
    const body = "Kiln maintenance stays on schedule.";
    const card = { id: "authored", scope, title: "Kiln guide", body, contentHash: "authored", origin: "manual", date: null,
      sourceMessage: null, sentences: [{ start: 0, end: body.length, source: address }],
      sourceMemories: [{ id: memoryId, revision }], stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    const { indexRevision } = await store.snapshot();
    const { createdTopics } = await write(tx => placement.applyCardPlacement(tx, scope,
      { indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }] },
      { items: [{ cardId: card.id, parentIds: [],
        newL1: { title: "Kiln guide topic", parentL2Ids } }] }));
    return { id: createdTopics.find(({ level }) => level === "L1").id,
      read: () => read(tx => documentCards.get(tx, scope, card.id)) };
  }

  async function mask(text = maskedText) {
    const digest = await hostedV1Digest(text);
    await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "mask", origin: "forget",
      kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, block));
  }

  return {
    ...store, hiddenTopic, cardTopic, mask,
    forScope: next => helpers(adapter, next),
    seedForScope: (next, seed) => uow.run(next.owner, { pauseLock: true }, tx =>
      seed(helpers({ ...adapter, uow: { run: (_owner, _options, action) => action(tx) } }, next))),
    async regroup(respond, { newTopicIds, project, onDiagnostic, dryRun = false } = {}) {
      const selected = project || dryRun ? {
        ...placement,
        async regroupSnapshot(tx, scope) {
          const snapshot = await placement.regroupSnapshot(tx, scope);
          return project ? project(snapshot) : snapshot;
        },
        ...(dryRun && { async applyRegroup() { return zeros; } }),
      } : placement;
      return regroupTopics({
        uow, scope, placement: selected, memories, newTopicIds, onDiagnostic,
        model: { contextWindow: 8192, countTokens: () => 1, async call(_stage, request) { return respond(request); } },
        gate: { async assertOpen() {} },
      });
    },
  };
}

const zeros = { topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };

const idle = { status: "idle", mode: "idle" };
const byId = (a, b) => a.id < b.id ? -1 : Number(a.id > b.id);
const empty = ({ schema }) => schema.properties.assignments ? { assignments: [], newIsland: null } : { islands: [] };

function counting(respond = empty) {
  const requests = [];
  return {
    requests,
    model(request) {
      requests.push(request);
      return respond(request);
    },
  };
}

async function forgetName(store, title, island) {
  const origin = await store.topic(title, island ? { parentIds: [island] } : { newIsland: title + " room" });
  await store.erase(origin.memoryId);
  return origin;
}

async function seedWindow(store) {
  const islands = [];
  for (let i = 0; i < 9; i++) {
    islands.push(await store.topic("Child " + i, { newIsland: "Island " + i }));
  }
  islands.sort((a, b) => byId({ id: a.islandId }, { id: b.islandId }));
  await store.erase(islands[8].memoryId);
  for (const [i, { islandId }] of islands.entries()) await forgetName(store, "Withheld " + i, islandId);
  const hidden = await store.hiddenTopic(undefined, [], [islands[0].islandId]);
  await store.topic("Unparented evidence");
  return { islands, hidden };
}

test("T1: omitting the first of nine protected islands preserves the original idle mode", async t => {
  const { store, rows, removeMask } = await fixture(t);
  const { islands, hidden } = await seedWindow(store);
  const original = await store.snapshot();
  assert.equal(original.islands[8].title, null);
  const stored = await rows();
  const stub = counting();

  await store.mask();
  const masked = await store.snapshot();
  assert.equal(masked.islands.length, 8);
  assert.ok(masked.islands.every(({ id }) => id !== islands[0].islandId));
  assert.ok(masked.topics.every(({ id }) => id !== hidden.id));
  assert.deepEqual(await store.regroup(stub.model), idle);
  assert.deepEqual(masked.modeBasis.islands,
    islands.map(({ islandId }, index) => ({ id: islandId, named: index !== 8 })));
  assert.deepEqual(masked.modeBasis.topics.find(({ id }) => id === hidden.id), {
    id: hidden.id, named: true, parentIds: [islands[0].islandId], members: 1,
  });
  assert.deepEqual(await rows(), stored);

  await removeMask();
  assert.deepEqual(await store.regroup(stub.model), idle);
  assert.deepEqual(await rows(), stored);
  assert.equal(stub.requests.length, 0);
});

test("T2: seeded users have no masking-only mode escalations", async t => {
  const { store: root, rows } = await fixture(t);
  const seed = 0xa6e82b17;
  let state = seed;
  const next = limit => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
  const users = 128;
  const started = performance.now();
  const ranks = { idle: 0, join: 1, full: 2 };
  const seen = { idle: 0, join: 0, full: 0 };
  for (let i = 0; i < users; i++) {
    const scope = { owner: "seeded-" + i, namespace: null };
    const store = root.forScope(scope);
    const fresh = await root.seedForScope(scope, async store => {
      const count = next(10);
      if (count === 9) await seedWindow(store);
      else {
        const hidden = await store.hiddenTopic(count ? "Workshop" : undefined);
        if (count > 1) await store.topic("Independent", { newIsland: "Independent room" });
        if (count > 3) await forgetName(store, "Deferred");
        if (count > 5) await forgetName(store, "Withheld", hidden.islandId);
        if (count > 7) await store.topic("Related", { parentIds: [hidden.islandId] });
        if (next(2)) await store.topic("Detached evidence");
      }
      return store.topic("Fresh topic");
    });
    const newTopicIds = next(2) ? [fresh.id] : [];
    const before = await rows(scope);
    const original = await store.regroup(empty, { newTopicIds, dryRun: true });
    seen[original.mode]++;
    await store.mask();
    const masked = counting();
    // The original idle cases exercise real apply. Other modes are observed without changing the fixture.
    const result = await store.regroup(masked.model, { newTopicIds, dryRun: original.mode !== "idle" });
    assert.ok(ranks[result.mode] <= ranks[original.mode], "user " + i + ": " + original.mode + " → " + result.mode);
    if (original.mode === "idle") {
      assert.equal(masked.requests.length, 0);
      assert.deepEqual(await rows(scope), before);
    }
  }
  assert.ok(Object.values(seen).every(Boolean));
  t.diagnostic(`seed=0x${seed.toString(16)} users=${users} duration_ms=${(performance.now() - started).toFixed(1)} modes=${JSON.stringify(seen)}`);
});

test("T3: an original full repair can wait while the only member topic is masked", async t => {
  const { store, rows, rebuild, removeMask } = await fixture(t);
  const forgotten = await forgetName(store, "Old guide");
  const member = await store.cardTopic([forgotten.islandId]);
  const independent = await store.topic("Painting", { newIsland: "Painting room" });
  const before = await rows();
  await store.mask();
  const stub = counting();
  for (let i = 0; i < 3; i++) {
    const current = await rebuild();
    const snapshot = await current.snapshot();
    assert.deepEqual(await current.regroup(stub.model), idle);
    assert.equal(snapshot.modeBasis.islands.find(({ id }) => id === forgotten.islandId).named, false);
    assert.deepEqual(snapshot.modeBasis.topics.find(({ id }) => id === member.id), {
      id: member.id, named: true, parentIds: [forgotten.islandId], members: 1,
    });
    assert.ok(snapshot.islands.every(({ id }) => id !== forgotten.islandId));
    assert.ok(snapshot.topics.every(({ id }) => id !== member.id));
    assert.deepEqual(await rows(), before);
  }
  assert.equal(stub.requests.length, 0);

  await removeMask();
  const current = await rebuild();
  const repair = counting(({ input }) => ({ islands: input.islands.map(({ id, title }) => {
    const child = input.topics.find(topic => topic.title === (title ? independent.title : "Kiln guide topic")).id;
    return { i: id, n: title ?? "Repaired guide room", t: [child], h: [child] };
  }) }));
  assert.deepEqual(await current.regroup(repair.model), {
    ...zeros, status: "applied", mode: "full", islandsRenamed: 1,
  });
  assert.equal(repair.requests.length, 1);
  assert.equal((await current.snapshot()).islands.find(({ id }) => id === forgotten.islandId).title, "Repaired guide room");
});

async function seedFull(store) {
  const hidden = await store.hiddenTopic("Workshop");
  const retired = await forgetName(store, "Retired");
  await store.topic("Repair evidence", { parentIds: [retired.islandId] });
  await store.topic("Independent");
  await store.mask();
  return { hidden, retired };
}

function captureStalledKeys(t, snapshot) {
  const expected = JSON.stringify([snapshot.topics, snapshot.islands]);
  const hashed = [];
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  t.mock.method(globalThis.crypto.subtle, "digest", async (algorithm, bytes) => {
    const result = await digest(algorithm, bytes);
    if (new TextDecoder().decode(bytes) === expected) hashed.push(Buffer.from(result).toString("hex"));
    return result;
  });
  return hashed;
}

test("T4: equal modes keep model requests, counts, stall behavior and rows equal", async t => {
  const { store, rows } = await fixture(t);
  const hidden = await store.hiddenTopic("Workshop");
  for (let i = 0; i < MAX_ISLANDS; i++) await forgetName(store, "Withheld " + i);
  await store.topic("Independent evidence");
  await store.mask();
  const masked = await store.snapshot();
  const before = await rows();
  const hashed = captureStalledKeys(t, masked);
  const one = counting();
  const two = counting();
  const diagnostics = [[], []];
  const strip = ({ modeBasis, ...snapshot }) => snapshot;
  const first = await store.regroup(one.model, { onDiagnostic: event => diagnostics[0].push(event) });
  assert.deepEqual(await rows(), before);
  const second = await store.regroup(two.model, { project: strip, onDiagnostic: event => diagnostics[1].push(event) });
  assert.deepEqual(first, { status: "applied", mode: "full", ...zeros });
  assert.deepEqual(first, second);
  assert.deepEqual(diagnostics[0], diagnostics[1]);
  assert.equal(JSON.stringify(one.requests), JSON.stringify(two.requests));
  assert.equal(hashed.length, 2);
  assert.equal(hashed[0], hashed[1]);
  assert.deepEqual(await rows(), before);
  assert.ok(masked.islands.every(({ id }) => id !== hidden.islandId));
  const recorded = JSON.stringify([one.requests, diagnostics, first]);
  assert.ok(!recorded.includes(hidden.id));
  assert.ok(!recorded.includes(hidden.islandId));
});

test("T5: ordinary forgetting stays on the original visibility lane", async t => {
  const { store } = await fixture(t);
  const retired = await forgetName(store, "Forgotten evidence");
  const survivor = await store.topic("Surviving evidence", { parentIds: [retired.islandId] });
  const forgotten = await store.save("Another forgotten member");
  await store.file(forgotten, { parentIds: [survivor.id] });
  await store.erase(forgotten.memoryId);
  const control = await store.snapshot();
  assert.equal(Object.hasOwn(control, "modeBasis"), false);
  assert.equal(control.islands.find(({ id }) => id === retired.islandId).title, null);
  await store.mask("Unrelated marked text");
  const unmasked = await store.snapshot();
  assert.equal(JSON.stringify(unmasked), JSON.stringify({ ...control, indexRevision: unmasked.indexRevision }));
});

test("T5: a basis keeps an ordinarily forgotten title unnamed and excludes forgotten members", async t => {
  const { store } = await fixture(t);
  const retired = await forgetName(store, "Forgotten evidence");
  const survivor = await store.topic("Surviving evidence", { parentIds: [retired.islandId] });
  const forgotten = await store.save("Another forgotten member");
  await store.file(forgotten, { parentIds: [survivor.id] });
  await store.erase(forgotten.memoryId);
  await store.hiddenTopic("Workshop");
  await store.mask();
  const { modeBasis } = await store.snapshot();
  assert.equal(modeBasis.islands.find(({ id }) => id === retired.islandId).named, false);
  assert.deepEqual(modeBasis.topics.find(({ id }) => id === survivor.id), {
    id: survivor.id, named: true, parentIds: [retired.islandId], members: 1,
  });
});

test("T6: the original basis is scoped to one owner and namespace", async t => {
  const { store } = await fixture(t);
  const local = await store.hiddenTopic("Workshop");
  const others = await Promise.all([
    { owner: "other", namespace: null }, { owner: "owner", namespace: "another" },
    { owner: "other", namespace: "another" },
  ].map(async scope => {
    const scoped = store.forScope(scope);
    const topic = await scoped.topic("Private subject", { newIsland: "Private room" });
    return [topic.id, topic.islandId];
  }));
  await store.mask();
  const { modeBasis } = await store.snapshot();
  assert.deepEqual(modeBasis.islands, [{ id: local.islandId, named: true }]);
  assert.deepEqual(modeBasis.topics.map(({ id }) => id), [local.id]);
  for (const id of others.flat()) assert.ok(!JSON.stringify(modeBasis).includes(id));
});

for (const kind of ["full create", "join create", "full rename"]) {
  test("T7: a hidden title collision aborts " + kind + " without reoffering", async t => {
    const { store, rows, rebuild } = await fixture(t);
    const join = kind.startsWith("join");
    const rename = kind.endsWith("rename");
    let fresh;
    if (join) {
      await store.hiddenTopic("Workshop");
      await store.topic("Existing child", { newIsland: "Existing room" });
      fresh = await store.topic("Fresh topic");
      await store.mask();
    } else {
      await seedFull(store);
    }
    const before = await rows();
    const respond = ({ input }) => {
      const t = [input.topics[0].id];
      const group = { n: "workshop", t, h: t };
      if (join) return { assignments: [], newIsland: group };
      return { islands: [{ i: rename ? input.islands.find(({ title }) => title === null).id : null, ...group }] };
    };
    const run = async (select, stub) => {
      const results = [];
      const calls = [];
      for (let round = 0; round < 3; round++) {
        const current = await select();
        const sent = stub.requests.length;
        // Each placement tick only passes IDs created during that tick.
        results.push(await current.regroup(stub.model, { newTopicIds: join && round === 0 ? [fresh.id] : [] }));
        calls.push(stub.requests.length - sent);
      }
      return { results, calls };
    };
    const conflict = { status: "failed", mode: join ? "join" : "full",
      error: { code: "moc_title_conflict", retryable: false } };
    // One store object keeps its stalled map key, so the later rounds make no call.
    const stub = counting(respond);
    const same = await run(() => store, stub);
    t.diagnostic(`same_store_calls=${same.calls.join(",")}`);
    assert.ok(stub.requests.length <= 1);
    assert.deepEqual(same.results, [conflict, idle, idle]);
    assert.deepEqual(await rows(), before);
    // A store rebuilt for every round, as a hosted placement run does, loses that key:
    // each round makes at most one failed call and still writes nothing.
    const rebuilt = await run(rebuild, counting(respond));
    t.diagnostic(`rebuilt_calls=${rebuilt.calls.join(",")}`);
    assert.ok(rebuilt.calls.every(count => count <= 1));
    assert.deepEqual(rebuilt.results[0], conflict);
    for (const result of rebuilt.results) assert.deepEqual(result, result.status === "failed" ? conflict : idle);
    assert.deepEqual(await rows(), before);
  });
}

test("T8: a hidden island uses the eighth stored slot", async t => {
  const { store, rows } = await fixture(t);
  for (let i = 1; i < MAX_ISLANDS; i++) await store.topic("Child " + i, { newIsland: "Room " + i });
  const fresh = await store.topic("Fresh subject");
  const control = counting();
  await store.regroup(control.model, { newTopicIds: [fresh.id], dryRun: true });

  await store.hiddenTopic("Workshop");
  await store.mask();
  const before = await rows();
  const stub = counting(({ input }) => {
    const t = [input.topics[0].id];
    return { assignments: [], newIsland: { n: "Over cap", t, h: t } };
  });
  const outcome = await store.regroup(stub.model, { newTopicIds: [fresh.id] });
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(outcome, { status: "failed", mode: "join", error: { code: "invalid_model_output", retryable: false } });
  const after = await store.snapshot();
  assert.equal(after.islands.length, MAX_ISLANDS - 1);
  assert.equal(after.modeBasis.islands.length, MAX_ISLANDS);
  assert.deepEqual(await rows(), before);
  assert.equal(control.requests.length, 1);
  assert.equal(JSON.stringify(stub.requests[0]), JSON.stringify(control.requests[0]));
  assert.equal(stub.requests[0].input.newIslands, 1);
});

test("T9: the same masked map has the same stalled key with either basis", async t => {
  const { store, rows } = await fixture(t);
  const { hidden } = await seedFull(store);
  const snapshot = await store.snapshot();
  const serialize = rows => JSON.stringify(rows, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value instanceof Map ? [...value] : value);
  const before = serialize(await rows());
  const hashed = captureStalledKeys(t, snapshot);
  const conflict = ({ input }) => {
    const t = [input.topics[0].id];
    return { islands: [{ i: null, n: "workshop", t, h: t }] };
  };
  const vary = snapshot => ({ ...snapshot, modeBasis: {
    ...snapshot.modeBasis,
    topics: snapshot.modeBasis.topics.map(topic => topic.id === hidden.id ? { ...topic, members: topic.members + 1 } : topic),
  } });
  const first = await store.regroup(conflict);
  const second = await store.regroup(conflict, { project: vary });
  assert.equal(first.error?.code, "moc_title_conflict");
  assert.deepEqual(first, second);
  assert.equal(hashed.length, 2);
  assert.equal(hashed[0], hashed[1]);
  assert.equal(serialize(await rows()), before);
});
