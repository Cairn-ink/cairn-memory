import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { decisionContext, normalizeForHash, placePendingCards, relatePlaced } from "../../src/index.mjs";
import { buildDocumentCard } from "../../src/routing/index.mjs";
import { createMemoryService } from "../../src/service/index.mjs";

export const scope = { owner: "owner", namespace: null };
const editor = { kind: "web", client: null, sessionId: null };
const page = { cursor: null, limit: 10 };
const countTokens = () => 1;
const modelName = "fixture";
const gate = { async assertOpen() {} };
const day = Date.UTC(2025, 0, 1);
const clock = {
  nowMs: () => day, monotonicMs: () => performance.now(),
  sha256Hex: text => createHash("sha256").update(text).digest("hex"),
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex"),
};
const modelWith = call => ({ model: modelName, contextWindow: 32_768, countTokens, call });
const event = (sessionId, eventId = sessionId) => ({ client: "client", sessionId, eventId });
const turn = (id, content, occurredAtMs = day) => ({ id, content, role: "user", occurredAtMs });
const read = (storage, work) => storage.uow.run(scope.owner, { readOnly: true }, work);
const write = (storage, work) => storage.uow.run(scope.owner, { pauseLock: true }, work);
const ref = ({ id }) => ({ type: "memory", id });
const cardSessionKey = (storage, { client, sessionId }) => storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId;
const candidate = (content, ...sourceIndices) => ({ kind: "fact", content, confidence: 0.9, sourceIndices });

function api(storage, { call, amendments, embed, config = {}, modelGate = gate } = {}) {
  return createMemoryService({
    storage, clock, gate: modelGate, config, tokens: { countTokens },
    model: { ...modelWith(call ?? (() => assert.fail("Unexpected model call"))), ...amendments },
    embedder: {
      model: modelName, dimensions: 2,
      async embed(texts) {
        await embed?.(texts);
        return texts.map(() => Float32Array.of(1, 0));
      },
    },
    documentCardSessionKey: session => cardSessionKey(storage, session),
    contextReadCounter: { count: text => Math.ceil(text.length / 8) }, contextReadFormat: JSON.stringify,
  });
}

async function insert(storage, text, { vector, at = day } = {}) {
  const textHash = "sha256:" + clock.sha256Hex(normalizeForHash(text));
  return write(storage, tx => storage.memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text, textHash, confidence: 1, source: editor,
    embedding: vector ? { model: modelName, vector: Float32Array.from(vector) } : null,
  }, [], at));
}

async function enqueue(service, selection, messages) {
  assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
}

async function forget(service, memory) {
  assert.equal((await service.forget(scope, memory.id, editor)).status, "forgotten");
  assert.deepEqual(await service.read(scope, ref(memory)), { status: "not_found" });
}

export async function judgeBoundary(storage, relation, forgottenEndpoint, purge, edgeCount) {
  const before = "The trailhead is on the east side.";
  const after = relation === "supersedes"
    ? "The trailhead moved from the east side to the west side."
    : "The trailhead is on the west side.";
  const previous = await insert(storage, before, { vector: [0.8, 0.6] });
  const current = await insert(storage, after, { vector: [1, 0], at: day + 1 });
  const lost = forgottenEndpoint === "candidate" ? previous : current;
  const kept = forgottenEndpoint === "candidate" ? current : previous;
  let returned = 0;
  const service = api(storage, { async call(stage, { input }) {
    assert.equal(stage, "reconcile");
    assert.equal(input.messages[0].content, after);
    assert.deepEqual(input.candidates.map(({ content }) => content), [before]);
    if (purge) await forget(service, lost);
    returned++;
    return { transitions: [{
      replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0],
      statementKind: "lasting_single_value", changeStated: relation === "supersedes" ? "stated" : "not_stated", predecessorRemainder: "none",
      relation, valueChange: "changed", adoption: "explicit",
    }] };
  } });

  const result = await service.judgeRelations(scope, { id: current.id, revision: current.revision });
  assert.equal(returned, 1);
  for (const kind of ["supersedes", "contradicts"]) {
    assert.deepEqual(result[kind === "supersedes" ? "superseded" : kind] ?? [],
      !purge && kind === relation ? [previous.id] : []);
  }
  assert.equal(await edgeCount(storage, relation, current, lost), purge ? 0 : 1);
  if (purge) {
    const inspected = await service.inspect(scope, { memoryId: kept.id });
    assert.ok(!JSON.stringify(inspected, (_key, value) => typeof value === "bigint" ? String(value) : value).includes(lost.id));
    assert.ok(!(await service.read(scope, ref(kept))).item.historical);
  }
}

export async function rationaleBoundary(storage, purge) {
  const premise = "The lowland trail floods after storms.";
  const choice = "Take the ridge route to avoid the flooded path.";
  const service = api(storage, { async call(_stage, { input }) {
    return { items: input.messages.map(({ content, index }) => candidate(content, index)) };
  } });
  async function capture(label, content) {
    const selection = event(label);
    await enqueue(service, selection, [turn(label, content)]);
    const result = await service.runCapture(scope, selection);
    assert.equal(result.status, "done", result.code);
    assert.equal(result.result.memories.length, 1);
    return result.result.memories[0];
  }
  const lost = await capture("premise", premise);
  const kept = await capture("choice", choice);
  const options = { uow: storage.uow, scope, store: storage.rationale, retrieval: storage, gate };
  const refs = [lost, kept].map(({ id, revision }) => ({ memoryId: id, revision }));
  let returned = 0;
  const reviewed = await relatePlaced({ ...options, refs, model: modelWith(async (stage, { input }) => {
    assert.equal(stage, "rationale");
    assert.deepEqual(input.memories.map(({ receipts }) => receipts[0].excerpt), [premise, choice]);
    if (purge) await forget(service, lost);
    returned++;
    return { edges: [{ from: 0, to: 1, relation: "supports-decision", fromReceipt: 0, toReceipt: 0 }] };
  }) });
  assert.equal(returned, 1);
  assert.equal(reviewed.status, purge ? "failed" : "reviewed");
  assert.equal(reviewed.inserted, purge ? 0 : 1);
  const [{ rationale }] = await storage.harness.dump();
  assert.equal(rationale.flatMap(({ edges }) => edges).length, purge ? 0 : 1);
  const context = await decisionContext({ ...options, memoryId: kept.id });
  assert.deepEqual(context.refs.map(({ id }) => id), purge ? [] : [lost.id]);
}

const doc = turn("guide", "Marsh boardwalk guide\n\nTake the footbridge to reach the reed beds.");
const cardEvent = event("guide");
const docsConfig = { documentCards: { enabled: true } };

export async function cardBoundary(storage, purge, inspectStore) {
  const service = api(storage, {
    config: docsConfig,
    async call() { return { items: [candidate(doc.content, 0)] }; },
  });
  await enqueue(service, cardEvent, [doc]);
  const capture = await service.runCapture(scope, cardEvent, { document: true });
  assert.equal(capture.status, "done", capture.code);
  const { id: cardId } = capture.result.cards[0];
  const bound = capture.result.memories[0];
  assert.deepEqual((await service.readCard(scope, cardId)).card.sourceMemoryIds, [bound.id]);

  const seed = await insert(storage, "Outdoor routes include unpaved walking trails.");
  const { createdTopics } = await write(storage, async tx => {
    const { indexRevision } = await storage.placement.catalog(tx, scope, page);
    return storage.placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId: seed.id, revision: seed.revision }],
    }, { items: [{
      memoryId: seed.id, parentIds: [],
      newL1: { title: "Walking routes", parentL2Ids: [], newL2Title: "Outdoors" },
    }] });
  });
  const topicId = createdTopics.find(({ level }) => level === "L1").id;
  const catalog = () => read(storage, tx => storage.placement.catalog(tx, scope, page));
  const list = () => read(storage, tx => storage.placement.list(tx, scope, page));
  const before = (await catalog()).items;
  const listedBefore = (await list()).items.map(({ id, title }) => ({ id, title }));
  let returned = 0;
  const result = await placePendingCards({
    uow: storage.uow, scope, placement: storage.placement, documentCards: storage.documentCards, fence: storage.fence,
    gate, model: modelWith(async (stage, { input }) => {
      assert.equal(stage, "classify");
      const [card] = input.memories;
      assert.equal(input.memories.length, 1);
      assert.ok(card.content.includes(doc.content));
      const target = input.map.find(({ moc }) => moc?.title === "Walking routes").moc.id;
      if (purge) {
        await forget(service, bound);
        assert.deepEqual(await service.readCard(scope, cardId), { status: "not_found" });
      }
      returned++;
      return { items: [{ memoryId: card.id, parentIds: [target] }] };
    }),
  });
  assert.equal(returned, 1);
  assert.equal(result.status, purge ? "failed" : "applied");
  assert.deepEqual(await read(storage, tx => storage.placement.forCard(tx, scope, cardId)), purge ? [] : [topicId]);
  const { items } = await read(storage, tx => storage.placement.members(tx, scope, topicId, page));
  assert.deepEqual(items.filter(({ kind }) => kind === "card").map(({ id }) => id), purge ? [] : [cardId]);
  assert.deepEqual((await catalog()).items, before);
  assert.deepEqual((await list()).items.map(({ id, title }) => ({ id, title })), listedBefore);
  if (purge) assert.deepEqual((await service.find(scope, "reed beds", { kinds: ["card"], limit: 10 })).cards, []);
  await inspectStore(storage, cardId, purge);
}

const sourceMessage = turn("purchase", "Workshop receipts\n\nThe replacement brass hinges cost 6 USD.");
const survivorMessage = turn("survivor", "Pantry receipts\n\nA loaf of bread cost 3 USD.");
const paraphrase = "The workshop paid six dollars for new hinges.";
const survivorText = "The pantry paid three dollars for bread.";

function quantity(item, category, value) {
  return { item, category, value, kind: "record", measure: "spend", unit: "USD", group: "shopping",
    period: "none", comparator: "none" };
}

export async function captureBoundary(storage, boundary, purge, inspectStore) {
  const selection = event("purchase");
  const sessionForget = boundary === "session during extraction";
  const embedForget = boundary === "message during item embedding";
  const messages = sessionForget ? [sourceMessage] : [sourceMessage, survivorMessage];

  const quantityLedger = storage.capabilities.quantityLedger;
  let returned = 0;
  let committed = false;
  const service = api(storage, {
    config: { ...docsConfig, quantityLedger: { enabled: quantityLedger } },
    async call(stage, { input }) {
      assert.equal(stage, "extract");
      if (committed) {
        assert.deepEqual(input.messages.map(m => m.content), [survivorMessage.content]);
        returned++;
        const items = [candidate(survivorText, 0)];
        return quantityLedger ? { items, quantities: [quantity(0, "bread", 3)] } : { items };
      }
      assert.deepEqual(input.messages.map(({ content }) => content), messages.map(({ content }) => content));
      if (purge && !embedForget) {
        await forget(service, lost);
        if (sessionForget) {
          await read(storage, async tx => {
            const admission = await storage.capture.load(tx, { scope, ...selection });
            assert.equal(await storage.raw.archiveAllowed(tx, admission.key), false);
          });
        }
        committed = true;
      }
      returned++;
      const items = [candidate(paraphrase, input.messages[0].index)];
      const quantities = [quantity(0, "hinges", 6)];
      if (!sessionForget) {
        items.push(candidate(survivorText, input.messages[1].index));
        quantities.push(quantity(1, "bread", 3));
      }
      return quantityLedger ? { items, quantities } : { items };
    },
    async embed(texts) {
      if (purge && embedForget && texts.includes(paraphrase.toLowerCase())) {
        assert.equal(committed, false);
        await forget(service, lost);
        committed = true;
      }
    },
  });
  let lost;
  if (purge) {
    if (sessionForget) {
      const text = "The workshop keeps a purchase log.";
      const seed = api(storage, { async call() { return { items: [candidate(text, 0)] }; } });
      const prior = event(selection.sessionId, "prior-purchase");
      await enqueue(seed, prior, [turn("log", text)]);
      const result = await seed.runCapture(scope, prior);
      assert.equal(result.status, "done", result.code);
      assert.equal(result.result.memories.length, 1);
      [lost] = result.result.memories;
    } else {
      const saved = await service.save(scope, sourceMessage.content, editor);
      assert.equal(saved.status, "saved");
      lost = saved.item;
    }
  }
  await enqueue(service, selection, messages);
  const result = await service.runCapture(scope, selection, { document: true });
  assert.equal(returned, purge && !sessionForget ? 2 : 1, JSON.stringify(result));
  assert.equal(committed, purge);
  if (sessionForget && purge && result.status === "failed") {
    assert.ok(["suppressed", "lineage_fenced"].includes(result.code), result.code);
  } else {
    assert.equal(result.status, "done", result.code);
  }
  const expected = (purge ? [] : [paraphrase]).concat(sessionForget ? [] : [survivorText]);
  const memories = result.result?.memories ?? [];
  const details = await Promise.all(memories.map(memory => service.read(scope, ref(memory))));
  assert.deepEqual(details.map(({ item }) => item?.text).sort(), [...expected].sort());
  const visible = await service.inspect(scope, { states: ["active"] });
  assert.deepEqual(visible.memories.map(({ id }) => id).sort(), memories.map(({ id }) => id).sort());
  const { card } = await buildDocumentCard(sourceMessage, { scope, client: selection.client, canonicalSessionKey: cardSessionKey(storage, selection) });
  const cardRead = await service.readCard(scope, card.id);
  assert.equal(cardRead.status, purge ? "not_found" : "found");
  const cards = await read(storage, tx => storage.documentCards.list(tx, scope));
  assert.deepEqual(cards.map(({ sourceMessage }) => sourceMessage.messageId).sort(),
    (purge ? [] : [sourceMessage.id]).concat(sessionForget ? [] : [survivorMessage.id]).sort());
  assert.deepEqual((result.result?.cards ?? []).map(({ id }) => id).sort(), cards.map(({ id }) => id).sort());
  await inspectStore(storage, { expected, cards, lostCardId: purge ? card.id : null });
  if (quantityLedger) {
    const rows = await read(storage, tx => storage.quantityLedger.list(tx, scope, { fromMs: 0, toMs: day + 1 }));
    assert.deepEqual(rows.map(({ category }) => category).sort(),
      (purge ? [] : ["hinges"]).concat(sessionForget ? [] : ["bread"]).sort());
    const { assembly } = await service.readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
      { types: ["memory"], intent: "current", query: "How much did I spend today?" });
    assert.deepEqual(new Set(assembly.ledgerDigest?.sources.map(({ memory }) => memory.id) ?? []),
      new Set(memories.map(({ id }) => id)));
  }
}

export async function amendmentBoundary(storage, phase, purge, inspectStore) {
  const guide = turn("plan", "Workshop hours\n\nThe workshop opens at 8 on weekdays.");
  const update = turn("update", "The workshop now opens at noon.", day + 86_400_000);
  const supplemental = turn("detail", "It also closes at five.", update.occurredAtMs);
  const beforeDetect = phase === "dispatch before detection";
  const duringVerify = phase.startsWith("verification");
  const afterWrite = phase === "after write with two sources";
  const indirect = beforeDetect || phase.endsWith("with two sources");
  const sentence = indirect ? "The workshop now opens at noon and closes at 5 p.m." : update.content;
  const correction = event("correction");
  let cardId;
  let lost;
  const detections = [];
  let verifications = 0;
  let committed = false;
  async function commit() {
    await forget(service, lost);
    committed = true;
  }
  const service = api(storage, {
    config: { documentCards: { enabled: true, amendments: true } },
    async call() { return { items: [] }; },
    modelGate: { async assertOpen(_owner, gatePhase) {
      if (purge && beforeDetect && !committed && gatePhase === "dispatch" &&
          (await service.captureStatus(scope, correction.eventId, { client: correction.client })).status === "done") {
        await commit();
      }
    } },
    amendments: {
      async detectChanges({ input }) {
        detections.push(input);
        assert.ok(input.includes(update.content));
        if (purge && !duringVerify && !beforeDetect && !afterWrite) await commit();
        return { changes: [{ card_id: cardId, quote: update.content, new_value: sentence }] };
      },
      async verifyChange({ input }) {
        assert.ok(input.includes(guide.content));
        assert.ok(input.includes(sentence));
        if (purge && duringVerify) await commit();
        verifications++;
        return { applies: true, line: update.content };
      },
    },
  });
  const plan = event("plan");
  await enqueue(service, plan, [guide]);
  const captured = await service.runCapture(scope, plan, { document: true });
  assert.equal(captured.status, "done", captured.code);
  cardId = captured.result.cards[0].id;
  if (purge) {
    const saved = await service.save(scope, (indirect ? supplemental : update).content, editor);
    assert.equal(saved.status, "saved");
    lost = saved.item;
  }
  if (phase === "after unrelated forget") {
    const saved = await service.save(scope, "The library lends umbrellas.", editor);
    assert.equal(saved.status, "saved");
    await forget(service, saved.item);
  }
  await enqueue(service, correction, indirect ? [update, supplemental] : [update]);
  const result = await service.runCapture(scope, correction);
  assert.equal(result.status, "done", result.code);
  assert.equal(committed, purge && !afterWrite);
  if (purge && beforeDetect) {
    assert.ok(detections.every(input => !input.includes(supplemental.content)), "A forgotten message reached detection");
  } else {
    assert.equal(detections.length, 1);
    if (indirect) assert.ok(detections[0].includes(supplemental.content));
  }
  async function amendmentState() {
    const context = await service.readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
      { types: ["card"], intent: "current", query: "Workshop hours" });
    assert.equal(context.assembly.items.length, 1);
    return { presented: context.assembly.items[0].body.includes(sentence), stored: await inspectStore(storage, cardId) };
  }
  assert.equal(verifications, !purge || duringVerify || afterWrite ? 1 : 0);
  assert.deepEqual(await amendmentState(), committed ? { presented: false, stored: [] } : { presented: true, stored: [sentence] });
  if (afterWrite) {
    await commit();
    assert.deepEqual(await amendmentState(), { presented: false, stored: [] });
  }
}

export const amendmentExcerptCases = [
  { phase: "dispatch gate" },
  { phase: "before capture" },
  { phase: "during detection" },
  { phase: "before capture", excerpt: "first line" },
  { phase: "before capture", excerpt: "beginning" },
  { phase: "dispatch gate", excerpt: "first line" },
];

export async function amendmentExcerptBoundary(storage, { phase, excerpt }, inspectStore) {
  const opening = excerpt
    ? "The spare brushes are beside the 🪵 cabinet, " +
      "with labeled trays for clean brushes and spare handles, ".repeat(6) + "until the next inventory."
    : "The spare brushes are in the green cupboard.";
  const guide = turn("brushes", `${opening}\n\nClean the brushes after each session.`);
  const otherGuide = turn("hours", "Workshop hours\n\nThe workshop opens at 8 on weekdays.");
  const update = turn("update", "The workshop now opens at noon.", day + 86_400_000);
  const correction = event("correction");
  const detections = [];
  let verifications = 0;
  const plan = event("brush-plan");
  const { card: forgottenCard } = await buildDocumentCard(guide, {
    scope, client: plan.client, canonicalSessionKey: cardSessionKey(storage, plan),
  });
  const excerptLength = excerpt === "first line" ? 120 : 300;
  const forgottenText = excerpt ? Array.from(opening).slice(0, excerptLength).join("") : opening;
  if (excerpt) {
    const { start, end } = forgottenCard.sentences[0];
    assert.equal(forgottenCard.body.slice(start, end), opening);
    assert.ok(Array.from(opening).length > excerptLength);
  }
  let otherCard;
  let lost;
  let committed = false;
  async function commit() {
    await forget(service, lost);
    assert.equal((await service.readCard(scope, forgottenCard.id)).status, "found");
    committed = true;
  }

  const service = api(storage, {
    config: { documentCards: { enabled: true, amendments: true } },
    async call() { return { items: [] }; },
    modelGate: { async assertOpen(_owner, gatePhase) {
      if (phase === "dispatch gate" && !committed && gatePhase === "dispatch" &&
          (await service.captureStatus(scope, correction.eventId, { client: correction.client })).status === "done") {
        await commit();
      }
    } },
    amendments: {
      async detectChanges({ input }) {
        detections.push(input);
        if (phase === "before capture") return { changes: [] };
        if (phase === "during detection") await commit();
        // Target the other listed card so withholding the selected card at verification is insufficient.
        return { changes: [{ card_id: otherCard.id, quote: update.content, new_value: update.content }] };
      },
      async verifyChange() {
        verifications++;
        return { applies: true, line: update.content };
      },
    },
  });
  const otherPlan = event("hours-plan");
  await enqueue(service, otherPlan, [otherGuide]);
  const captured = await service.runCapture(scope, otherPlan, { document: true });
  assert.equal(captured.status, "done", captured.code);
  [otherCard] = captured.result.cards;
  const sourceMessage = { client: plan.client, sessionId: plan.sessionId, messageId: guide.id };
  // Seed a retained card projection whose title and raw source differ from its first line.
  const rawGuide = { ...guide, content: "Brush care notes from the workshop." };
  await write(storage, async tx => {
    await storage.raw.archive(tx, { scope, ...plan, payloadDigest: clock.sha256Hex(rawGuide.content) }, [rawGuide]);
    const stored = await storage.documentCards.put(tx, scope, {
      id: forgottenCard.id, scope, origin: "router", title: "Brush care notes", body: forgottenCard.body,
      contentHash: "sha256:" + clock.sha256Hex(forgottenCard.body), date: forgottenCard.date,
      sourceMessage, sourceMemories: [], stale: [],
      sentences: forgottenCard.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })),
    });
    assert.equal(stored.status, "inserted");
  });
  assert.equal((await service.readCard(scope, forgottenCard.id)).status, "found");
  const saved = await service.save(scope, forgottenText, editor);
  assert.equal(saved.status, "saved");
  lost = saved.item;
  if (phase === "before capture") await commit();

  await enqueue(service, correction, [update]);
  const result = await service.runCapture(scope, correction);
  assert.equal(result.status, "done", result.code);
  assert.equal(committed, true);
  assert.equal(detections.length, phase === "dispatch gate" ? 0 : 1);
  if (phase === "before capture") {
    assert.ok(detections[0].includes(`[${otherCard.id}]`));
    assert.ok(!detections[0].includes(`[${forgottenCard.id}]`));
    assert.ok(!detections[0].includes(forgottenText));
  }
  if (phase === "during detection") {
    assert.ok(detections[0].includes(`first line: ${forgottenText}`));
    assert.ok(detections[0].includes(`[${otherCard.id}]`));
  }
  const context = await service.readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
    { types: ["card"], intent: "current", query: "Workshop hours" });
  assert.ok(context.assembly.items.some(({ body }) => body.includes(otherGuide.content)));
  const presented = context.assembly.items.some(({ body }) => body.includes(update.content));
  const stored = [...await inspectStore(storage, forgottenCard.id), ...await inspectStore(storage, otherCard.id)];
  assert.deepEqual({ presented, stored, verifications }, { presented: false, stored: [], verifications: 0 });
}
