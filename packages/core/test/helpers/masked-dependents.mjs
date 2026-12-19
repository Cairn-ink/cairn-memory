import { buildDocumentCard } from "../../src/routing/index.mjs";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createMemoryService } from "../../src/service/index.mjs";

const sha = input => createHash("sha256").update(input).digest("hex");
const author = { kind: "mcp", client: null, sessionId: null };
const page = { cursor: null, limit: 20 };
const now = Date.UTC(2026, 0, 1);
export const clock = {
  nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha,
  hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex"),
};
export const features = { supersession: true, conflictEdges: true, semanticRetrieval: true, contextRead: true, documentCards: true, placement: true };
const session = { client: "capture", sessionId: "workshop" };
const source = { ...session, messageId: "source-cobalt" };
const clean = { client: "capture", sessionId: "library", messageId: "source-almanac" };
const note = "Notebook cobalt supplies arrive on Thursdays.";
const sibling = "Notebook almanac covers the reading room inventory.";
const target = "Page tamarind@example.invalid";
const other = "The aurora viewing platform has a safety rail.";
const control = "Almanac reading hours extend until sunset.";
const title = "Cobalt inventory";
const json = output => JSON.stringify(output, (_, value) => typeof value === "bigint" ? String(value) : value);

export function absent(output, markers, route) {
  const encoded = json(output);
  for (const marker of markers) assert.ok(!encoded.includes(marker), route + " exposed " + marker);
}
function present(output, markers, route) {
  const encoded = json(output);
  for (const marker of markers) assert.ok(encoded.includes(marker), route + " omitted " + marker);
}
const turn = (address, content) => ({ id: address.messageId, role: "user", content, occurredAtMs: now });
const receipt = address => ({ ...address, role: "user", occurredAtMs: now });
const vector = n => Float32Array.from({ length: 1536 }, (_, i) => Number(i === n));

export function openService(storage, gate = { assertOpen() {} }, embedQuery) {
  return createMemoryService({
    storage, clock, embedQuery, config: { explicitWindowFence: { enabled: false } }, gate, tokens: { countTokens: () => 1 },
    contextReadCounter: { count: text => text.length }, contextReadFormat: ({ items }) => JSON.stringify(items),
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call(method) {
      assert.equal(method, "extract");
      return { items: [{ content: note, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      return texts.map(text => vector(text.includes("cobalt") ? 1 : text.includes("almanac") ? 2 :
        text.includes("aurora") ? 3 : 0));
    } },
  });
}

export async function exercise(t, mode, { storage, dump, scope, placement = storage.placement,
  cards = storage.documentCards, project, rotate, setOffline, denials }) {
  const { owner } = scope;
  const selection = { owner, namespaces: [null] };
  const context = { ...selection, accessGenerations: [1] };
  const { uow, raw, suppressions } = storage;
  const service = openService(storage);
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  async function forget(text) {
    const saved = await service.save(scope, text, author, "fact");
    assert.equal(saved.status, "saved");
    assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
  }
  const imported = (address, content) => service.importRawMessages(scope, [{
    client: address.client, sessionId: address.sessionId, messages: [turn(address, content)],
  }]);
  const save = (address, text) => service.save(scope, text, author, "fact", { receipt: receipt(address) });
  const late = mode === "maskLate";
  let ack;
  if (late) {
    const event = { ...session, eventId: "cobalt-event" };
    const enqueued = await service.enqueueCapture(scope, { ...event, messages: [turn(source, target)] });
    assert.equal(enqueued.status, "accepted");
    const done = await service.runCapture(scope, event);
    assert.equal(done.status, "done");
    assert.equal(done.result.memories.length, 1);
  } else {
    await forget(target);
    await imported(source, target);
    ack = await save(source, note);
  }
  const retained = await dump();
  const row = retained.find(row => row.text === note);
  assert.ok(row, "the original-only admission retained the cited row");
  const { id, revision } = row;
  const markers = [id, note, title, source.messageId, target, "linked-cobalt", "direct-cobalt",
    "Cobalt linked body", "Cobalt direct body", "Cobalt linked title", "Cobalt direct title"];
  if (ack) {
    for (const result of [ack, await save(source, note)]) {
      absent(result, markers, "save or duplicate");
      assert.equal(result.status, "suppressed");
      assert.equal(result.item, undefined);
      assert.equal(result.relations, undefined);
    }
    assert.equal((await dump()).filter(row => row.text === note).length, 1);
  }
  await imported(clean, control);
  const twin = await save(clean, sibling);
  assert.equal(twin.status, "saved");
  assert.equal(twin.item.text, sibling);
  const cleanId = twin.item.id;
  const memory = (id, revision) => ({ type: "memory", scope, id, revision });
  const refs = [memory(id, revision), memory(cleanId, twin.item.revision)];
  const rows = refs.map(({ id }) => ({ id, type: "memory", namespace: null }));
  const guards = refs.map(({ id, revision }) => ({ memoryId: id, revision }));
  async function file(guard, proposal) {
    const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
    const result = await write(tx => placement.applyPlacement(tx, scope,
      { indexRevision, memoryRevisions: [guard] }, { items: [{ memoryId: guard.memoryId, ...proposal }] }));
    assert.equal(result.placed.length, 1);
    return result.createdTopics[0]?.id;
  }
  const topicId = await file(guards[0], { parentIds: [], newL1: { title, parentL2Ids: [] } });
  await file(guards[1], { parentIds: [topicId] });
  const cardIds = new Map();
  // A direct card must stand on its own, without a matching memory receipt.
  for (const [index, original] of [source, clean].entries()) {
    const address = { ...original, messageId: original.messageId + "-direct" };
    await imported(address, index ? control : target);
    for (const direct of [false, true]) {
      const name = direct ? "direct" : "linked";
      const suffix = index ? "almanac" : "cobalt";
      const label = (index ? "Almanac " : "Cobalt ") + name;
      const body = label + " body";
      const key = name + "-" + suffix;
      const { client, sessionId } = address;
      const canonicalSessionKey = storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId;
      const cardId = direct ? (await buildDocumentCard(turn(address, body), { scope, client, canonicalSessionKey })).card.id : key;
      cardIds.set(key, cardId);
      if (!index) markers.push(cardId);
      const result = await write(tx => cards.put(tx, scope, {
        id: cardId, scope, origin: direct ? "router" : "manual",
        title: label + " title", body, contentHash: sha(body), date: null,
        sourceMessage: direct ? address : null, sourceMemories: direct ? [] : [{ id: refs[index].id, revision: refs[index].revision }],
        sentences: direct ? [{ start: 0, end: body.length, source: address }] : [], stale: [],
      }, storage.contextRead.cardVector ? { model: "fixture", vector: vector(index + 1) } : undefined));
      assert.equal(result.status, "inserted");
    }
  }
  for (const [i, original] of [source, clean].entries()) {
    const address = { ...original, messageId: original.messageId + "-amendment" };
    await imported(address, i ? control : target);
    const amendmentId = i ? "amend-almanac" : "amend-cobalt";
    const sentence = i ? "Reading room reopens in June." : "Cobalt deliveries moved to August.";
    if (!i) markers.push(amendmentId, sentence);
    assert.equal((await write(tx => cards.amend(tx, scope, "linked-almanac", {
      amendmentId, sentence, quote: sentence, sourceMessage: address, date: "2026-01-01",
    }))).status, "inserted");
  }
  const edge = ({ id, revision }) => ({ id, revision });
  assert.ok((await write(tx => storage.conflicts.insert(tx, scope, {
    left: edge(refs[0]), right: edge(refs[1]), relation: "contradicts", source: "explicit-hint",
  }, now))).inserted);
  async function observe(hidden) {
    function check(name, output, positives, sensitive) {
      present(output, positives, name);
      if (hidden) absent(output, markers, name);
      else present(output, sensitive, name);
    }
    const pair = (name, output) => check(name, output, [cleanId], [id]);
    const receipts = await read(tx => project(tx, [id, cleanId]));
    assert.equal(receipts.length, 2);
    const delivered = receipts.flat();
    check("retained receipt projector", delivered, [clean.messageId], [source.messageId]);
    assert.equal(receipts[0].length, hidden ? 0 : 1);
    assert.equal(receipts[1].length, 1);
    if (storage.name !== "postgres") {
      assert.equal(receipts[1][0].excerpt, sibling);
      if (!hidden) assert.equal(receipts[0][0].excerpt, target);
    }
    const relations = await read(tx => storage.conflicts.readMany(tx, scope, [id, cleanId]));
    const edges = [...relations.values()].flat();
    if (hidden) {
      absent(edges, markers, "conflicts");
      assert.deepEqual(edges, []);
    } else present(edges, [id, cleanId], "conflicts");
    pair("export-v1 candidates", await read(tx => storage.memories.exportPage(tx, scope, page)));
    pair("export-v1", await service.exportMemories(scope, page));
    pair("list", await service.recent(scope, page));
    pair("recall", await service.recall(scope, "notebook", { mode: "search" }));
    pair("find", await service.find(scope, "notebook", { kinds: ["memory"] }));
    pair("lexical candidates", await read(tx => storage.lexical.lexical(tx, selection, "notebook", 10)));
    if (hidden) {
      pair("lexical refill", await read(tx => storage.lexical.lexical(tx, selection, "notebook", 1)));
      pair("vector refill", await read(tx => storage.vector.vector(tx, selection, vector(1), "fixture", 1)));
    }
    const ranked = await read(tx => storage.vector.vector(tx, selection, vector(1), "fixture", 10));
    pair("vector candidates", ranked);
    assert.equal(ranked.coverage.complete, true);
    assert.equal(ranked.coverage.eligible, hidden ? 1 : 2);
    assert.equal(ranked.coverage.embedded, hidden ? 1 : 2);
    for (const receipts of [false, true]) {
      pair("hydrate", await read(tx => storage.hydrate.hydrate(tx, selection, rows, "read", { receipts })));
    }
    pair("fence", await read(tx => storage.fence.assertVisible(tx, selection, rows, "read")));
    const one = await service.read(scope, { type: "memory", id });
    const two = await service.read(scope, { type: "memory", id: cleanId });
    check("read", [one, two], [cleanId, sibling, clean.messageId], [id, note]);
    assert.equal(two.status, "found");
    assert.equal(one.status === "found", !hidden);
    const members = await read(tx => placement.members(tx, scope, topicId, page));
    pair("topic members", members);
    assert.equal(members.items.length, hidden ? 1 : 2);
    for (const fn of ["catalog", "list"]) {
      const topics = await read(tx => placement[fn](tx, scope, page));
      check(fn, topics, [topicId], [title]);
      assert.equal(topics.items.find(topic => topic.id === topicId).title, hidden ? null : title);
    }
    if (placement.forMemories) pair("reverse topics", await read(tx => placement.forMemories(tx, scope, [id, cleanId])));
    if (placement.memoryCounts) assert.equal((await read(tx => placement.memoryCounts(tx, scope))).memoryCount, hidden ? 1 : 2);
    for (const kind of ["linked", "direct"]) {
      const get = suffix => read(tx => cards.get(tx, scope, cardIds.get(kind + "-" + suffix)));
      const results = [await get("cobalt"), await get("almanac")];
      check(kind + " service", await Promise.all(["cobalt", "almanac"].map(suffix =>
        service.readCard(scope, cardIds.get(kind + "-" + suffix)))),
        [cardIds.get(kind + "-almanac")], [cardIds.get(kind + "-cobalt")]);
      check(kind, results, [cardIds.get(kind + "-almanac"), "Almanac " + kind + " body"], [cardIds.get(kind + "-cobalt"), "Cobalt " + kind + " body"]);
      if (hidden) assert.equal(results[0], null);
    }
    check("card list", await read(tx => cards.list(tx, scope)), [cardIds.get("direct-almanac"), "linked-almanac"],
      [cardIds.get("direct-cobalt"), "linked-cobalt"]);
    check("amendments", await read(tx => cards.get(tx, scope, "linked-almanac")),
      ["amend-almanac", "Reading room reopens in June."], ["amend-cobalt", "Cobalt deliveries moved to August."]);
    if (storage.contextRead.cardVector) {
      const candidates = await read(tx => storage.contextRead.cardVector(tx, context, vector(1), "fixture", 10, {}));
      check("card vectors", candidates, ["linked-almanac", cardIds.get("direct-almanac")],
        ["linked-cobalt", cardIds.get("direct-cobalt")]);
    }
    if (cards.embeddingBacklog) {
      const backlog = await read(tx => cards.embeddingBacklog(tx, context,
        { model: "sweep", dimensions: 1536, limit: 20 }));
      check("re-embedding", backlog, ["linked-almanac"], ["linked-cobalt"]);
    }
    if (storage.inspect) {
      const inspect = storage.inspect;
      pair("Inspect list", await read(tx => inspect.list(tx, scope, { states: ["active"], limit: 10 })));
      const items = await read(async tx => [await inspect.item(tx, scope, id, { limit: 10 }),
        await inspect.item(tx, scope, cleanId, { limit: 10 })]);
      check("Inspect item", items, [cleanId, sibling], [id, note]);
      if (hidden) assert.equal(items[0].item, null);
    }
    const pending = await read(tx => placement.pendingCards(tx, scope, { limit: 5, includeTitleSources: true }));
    check("card pending", pending, [cardIds.get("direct-almanac"), "linked-almanac"],
      [cardIds.get("direct-cobalt"), "linked-cobalt"]);
    const rawRows = await read(tx => raw.listRaw(tx, selection, page));
    check("Raw list", rawRows, [clean.messageId, control], [source.messageId, target]);
    const rawSearch = query => read(tx => raw.raw(tx, selection, query, "search", { limit: 10 }));
    check("Raw search", [await rawSearch("tamarind"), await rawSearch("almanac")],
      [clean.messageId], [source.messageId]);
    const applied = await service.readRawApplied(scope, { refs: [source, clean] });
    check("Raw applied", applied, [control], [target]);
    if (storage.contextRead) {
      const types = { types: ["memory"], intent: "current" };
      await storage.contextRead.prepareLexical?.(context, types, {});
      pair("Context lexical", await read(tx => storage.contextRead.lexical(tx, context, types, "notebook", 10, {})));
      const request = { ...types, query: "notebook", semantic: false };
      pair("Context candidates", await service.findCandidates(context, request));
      check("Context assembly", await service.readContext(context, { ...request, raw: false }), [sibling], [note]);
      pair("Context history", await read(tx => storage.contextRead.evidence(tx, context, refs, "history")));
      const fetch = ref => service.fetchEvidence(context, { refs: [ref], intent: "current" });
      const twin = await fetch(refs[1]);
      check("clean fetch", twin, [cleanId, sibling], []);
      if (hidden) await assert.rejects(fetch(refs[0]), error => {
        assert.equal(error.code, "evidence_unavailable");
        absent(error, markers, "denied fetch");
        return true;
      });
      else present(await fetch(refs[0]), [id, note], "visible fetch");
      const evidence = await read(tx => storage.contextRead.evidence(tx, context, refs, "current"));
      check("context evidence", evidence, [cleanId, sibling], [id, note]);
      if (hidden) assert.equal(evidence[0], null);
    }
    assert.equal(await read(tx => suppressions.receiptWithheld(tx, scope, { ...receipt(source), excerpt: note })), false);
    assert.ok((await dump()).some(row => row.id === id && row.text === note));
  }
  if (late) {
    await observe(false);
    await forget(target);
  }
  const denied = await denials();
  assert.equal(denied.length, 0);
  await observe(true);
  assert.deepEqual(await denials(), denied);
  await forget(other);
  await observe(true);
  assert.deepEqual(await denials(), denied);
  if (mode === "keyMaskImport") {
    await rotate();
    const hydrate = () => read(tx => storage.hydrate.hydrate(tx, selection, rows, "read", { receipts: false }));
    const rotated = await hydrate();
    absent(rotated, markers, "retained signer");
    present(rotated, [cleanId, sibling], "rotation");
    if (setOffline) {
      setOffline(true);
      assert.deepEqual(await hydrate(), []);
      setOffline(false);
      assert.deepEqual(await hydrate(), rotated);
    }
    assert.deepEqual(await denials(), denied);
  }
  if (late) {

    const successor = await service.save(scope, "Pine trees line the northern boundary.", author, "fact");
    assert.equal(successor.status, "saved");
    const retired = await write(async tx => {
      await storage.supersession.record(tx, scope, { previous: edge(refs[0]), replacement: edge(successor.item) }, [], now);
      await storage.supersession.markHistorical(tx, scope, id, now);
      return storage.memories.get(tx, scope, id);
    });
    assert.equal(retired.historical, true);
    const pair = (name, output) => {
      present(output, [cleanId], name);
      absent(output, markers, name);
    };
    pair("historical hydrate", await read(tx => storage.hydrate.hydrate(tx, selection, rows, "read")));
    pair("historical fence", await read(tx => storage.fence.assertVisible(tx, selection, rows, "read")));
    const history = await read(tx => storage.contextRead.evidence(tx, context,
      [{ ...refs[0], revision: retired.revision }, refs[1]], "history"));
    pair("historical Context", history);
    assert.equal(history[0], null);
    const view = await read(tx => storage.supersession.read(tx, scope, successor.item.id));
    absent(view, markers, "historical relation");
    assert.deepEqual(view.supersedes, []);
    const linked = await read(tx => cards.list(tx, scope));
    present(linked, ["linked-almanac"], "historical card");
    absent(linked, markers, "historical card");
    assert.deepEqual(await denials(), denied);

    // The write-only predecessor lookup can see a masked historical row.
    // A successful restore must leave the delivery veto intact.
    const forgotten = await service.forget(scope, successor.item.id, author);
    assert.equal(forgotten.status, "forgotten");
    absent(forgotten, markers, "automatic restore");
    assert.ok(Object.keys(forgotten).every(key => ["status", "removedSimilar", "indexRevision"].includes(key)));
    const restored = await read(tx => storage.memories.get(tx, scope, id));
    assert.equal(restored.historical, false);
    assert.ok(restored.revision > retired.revision);
    refs[0].revision = restored.revision;
    await observe(true);
    const requests = [];
    const judge = createMemoryService({
      storage, clock, config: {}, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
      model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call(...args) {
        requests.push(args);
        return { transitions: [] };
      } },
      embedder: { model: "fallback", dimensions: 1536, async embed(...args) {
        requests.push(args);
        return args[0].map(() => vector(1));
      } },
    });
    assert.equal((await judge.judgeRelations(scope, edge(restored))).status, "skipped");
    absent(requests, markers, "automatic restore judge and embedding");
    assert.deepEqual(requests, []);
    assert.deepEqual(await denials(), denied);
    await extraCitations({ storage, scope, source, clean, read, write });
  }
}

async function extraCitations({ storage, scope, source, clean, read, write }) {
  const archive = async (address, content, target = scope, anchor = false) => write(async tx => {
    const event = { ...address, scope: target, eventId: address.sessionId + address.messageId, payloadDigest: sha(content) };
    const messages = [turn(address, content)];
    if (storage.name === "postgres" && target.namespace !== null) {
      // The hosted archive is personal. Project citations can still have admitted evidence.
      assert.equal((await storage.capture.admit(tx, event, messages)).status, "admitted");
      return;
    }
    assert.equal((await storage.raw.archive(tx, event, messages)).archived, 1);
    if (anchor) await storage.raw.recordLineage(tx, event, messages);
  });
  const insert = async (label, addresses, destination = scope) => ({ text: label, ...await write(tx => storage.memories.insert(tx, destination, {
    text: label, textHash: "sha256:" + sha(label.toLowerCase()), kind: "fact", origin: "explicit",
    confidence: 1, source: author, embedding: { model: "fixture", vector: vector(1) },
  }, addresses.map(receipt), now)) });
  const qualify = async (label, hidden, visible, namespace = null) => {
    const selection = { owner: scope.owner, namespaces: [namespace] };
    const refs = [hidden, visible].map(({ id }) => ({ type: "memory", namespace, id }));
    for (const result of [
      await read(tx => storage.hydrate.hydrate(tx, selection, refs, "read", { receipts: false })),
      await read(tx => storage.fence.assertVisible(tx, selection, refs, "read")),
    ]) {
      present(result, [visible.id], label);
      absent(result, [hidden.id, hidden.text, target], label);
    }
  };
  if (storage.raw.recordLineage) {
    const project = { ...scope, namespace: storage.name === "postgres" ? "pottery" : "project\0pottery" };
    const root = { ...source, messageId: "lineage", sessionId: "original" };
    const fork = { ...root, sessionId: "fork" };
    const separate = { ...fork, messageId: "other-root" };
    await archive(root, target, scope, true);
    await archive(fork, target, project);
    await archive(separate, target, project);
    await qualify("cross-namespace root", await insert("Copied evidence.", [fork], project),
      await insert("Independent project evidence.", [separate], project), project.namespace);
  }
  const sibling = await insert("Clean companion on the ledger.", [clean]);
  const masked = await insert("Both sources are required.", [clean, source]);
  await qualify("mixed citations", masked, sibling);
  const alias = { client: "mcp", sessionId: "mcp-save:alternate", messageId: "alias-contact" };
  await archive(alias, target);
  await qualify("explicit save alias", await insert("Evidence with another client.", [{ ...alias, client: "office" }]), sibling);
  const addresses = Array.from({ length: 512 }, (_, i) =>
    ({ client: "capture", sessionId: "a-prefix", messageId: "prefix-" + i }));
  const last = { ...source, sessionId: "z-last", messageId: "hidden-tail" };
  await archive(last, target);
  await qualify("last receipt", await insert("Complete receipt pagination.", [...addresses, last]), sibling);
  const overflow = { ...source, sessionId: "long-source", messageId: "long-turn" };
  await archive(overflow, Array.from({ length: 110 }, (_, i) => `Kiln order ${2100 + i} costs $24.50.`).join(" "));
  await qualify("bounded comparison", await insert("Budget limited evidence.", [overflow]), sibling);
  if (storage.inspect) {
    const unavailable = await insert("Unresolved inspection.", [overflow, clean]);
    const lookup = row => read(tx => storage.inspect.item(tx, scope, row.id, { limit: 10 }));
    const hidden = await lookup(unavailable);
    assert.equal(hidden.item, null);
    absent(hidden, [unavailable.id, unavailable.text, overflow.messageId, "Kiln order"], "unavailable Inspect");
    present(await lookup(sibling), [sibling.id, sibling.text], "clean Inspect");
    for (const excerpt of [false, true]) {
      for (const address of [source, overflow]) {
        const label = "Mixed " + address.messageId + " " + excerpt;
        const primary = { ...address, ...(excerpt && { excerpt: address === source ? target : "Kiln order" }) };
        const entry = await insert(label, [primary, clean]);
        const context = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
        const refs = [entry, sibling].map(({ id, revision }) => ({ type: "memory", scope, id, revision }));
        const result = await read(tx => storage.contextRead.evidence(tx, context, refs, "current"));
        assert.equal(result[0], null);
        absent(result, [entry.id, entry.text, address.messageId, target, "Kiln order"], "mixed Context evidence");
        present(result, [sibling.id, sibling.text], "clean Context evidence");
      }
    }
  }
  const unarchived = { ...source, sessionId: "admitted", messageId: "retained" };
  const claim = { ...unarchived, eventId: "outbox", scope, payloadDigest: sha("admitted") };
  assert.equal((await write(tx => storage.capture.admit(tx, claim, [turn(unarchived, target)]))).status, "admitted");
  await qualify("admitted before archive", await insert("Receipt on the admitted turn.", [unarchived]), sibling);
}
