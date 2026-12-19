import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";

const maskedReadUrl = new URL("../src/masked-read.mjs", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== maskedReadUrl) return loaded;
    const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
    const loader = "const keyless = async () => ({ fingerprintKey: null });";
    assert.ok(source.includes(loader));
    return { ...loaded, source: source.replace(loader, `export let keyLoads = 0;
      const keyless = async () => {
        keyLoads++;
        return { fingerprintKey: null };
      };`) };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { scratch, seedFact, sha256 }, masking] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"), import(maskedReadUrl),
]).finally(() => hooks.deregister());
assert.equal(masking.keyLoads, 0);

const scope = { owner: "owner", namespace: null };
const rawSet = { owner: scope.owner, namespaces: [null] };
const contextSet = { ...rawSet, accessGenerations: [1] };
const address = id => ({ client: "fixture", sessionId: id, messageId: id });
const hidden = "The kiln contact is fixture@example.net.";
const control = "The kiln contact works at the front desk.";
const masked = "The kiln contact is [REDACTED].";

async function open(t, { origin = "forget", passage = masked, marked = true } = {}) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const storage = await openStorage(file.path);
  let time = 100;
  adapter = createSqliteAdapter(storage, { now: () => ++time, capabilities: { contextRead: true, contextRawRead: true, documentCards: true, placement: true } });
  const service = contextReadTestService(adapter);
  const read = work => adapter.uow.run(scope.owner, { readOnly: true }, work);
  const write = work => adapter.uow.run(scope.owner, { pauseLock: true }, work);
  const archive = (id, content, occurredAtMs) => write(tx => adapter.raw.archive(tx,
    { ...address(id), scope, eventId: id, payloadDigest: "a".repeat(64) },
    [{ id, role: "user", content, occurredAtMs }]));
  const addFact = async () => seedFact(adapter, { ...scope, actionId: "passage", origin, kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(passage)], ...(marked && { maskedSpans: 1 }) } });
  const list = (cursor = null, limit = 20) => read(tx => adapter.raw.listRaw(tx, rawSet, { cursor, limit }));
  return { adapter, port: storage.port, service, read, write, archive, addFact, list };
}

test("SQLite Raw search, list, conversations, fences and Context Read hide a masked-only turn", async t => {
  const { adapter, service, read, archive, addFact, list } = await open(t);
  await archive("hidden", hidden, 1);
  await archive("control", control, 2);
  const refs = (await list()).items.map(row => row.ref);
  const contextual = () => read(tx => adapter.contextRead.raw.search(tx, contextSet, "kiln", { limit: 20 }));
  const { turns } = await contextual();
  assert.equal(turns.length, 2);
  await addFact();
  await t.test("search", async () => {
    const { segments } = await read(tx => adapter.raw.raw(tx, rawSet, "kiln", "search", { limit: 20 }));
    assert.deepEqual(segments.map(row => row.messageId), ["control"]);
  });
  await t.test("list", async () => assert.deepEqual((await list()).items.map(row => row.messageId), ["control"]));
  await t.test("conversations", async () => {
    const rows = await read(tx => adapter.raw.conversations(tx, scope));
    assert.deepEqual(rows.map(row => [row.sessionId, row.hidden]).sort(), [["control", false], ["hidden", true]]);
  });
  await t.test("ref and version fences", async () => {
    assert.deepEqual(await read(tx => adapter.fence.assertVisible(tx, rawSet, refs, "read")), [refs[1]]);
    assert.deepEqual((await read(tx => adapter.fence.readVisibleRaw(tx, rawSet, refs, () => true)))
      .map(row => row.messageId), ["control"]);
  });
  await t.test("applied version zero", async () => {
    const rows = await service.readRawApplied(scope, { refs: [address("hidden"), address("control")] });
    assert.deepEqual(rows.map(row => row.status), ["not_found", "visible"]);
  });
  await t.test("Context Read and witness revalidation", async () => {
    assert.deepEqual((await contextual()).turns.map(row => row.messageId), ["control"]);
    assert.equal(await read(tx => adapter.contextRead.raw.revalidate(tx, contextSet, turns)), false);
  });
});

test("masked gaps before and between visible rows do not consume Raw pages", async t => {
  const { archive, addFact, list } = await open(t);
  for (let i = 0; i < 9; i++) await archive(String(i), i < 4 || i === 6 ? hidden : control, i);
  await addFact();
  const first = await list(null, 2);
  assert.deepEqual(first.items.map(row => row.messageId), ["4", "5"]);
  assert.ok(first.nextCursor);
  const second = await list(first.nextCursor, 2);
  assert.deepEqual(second.items.map(row => row.messageId), ["7", "8"]);
  assert.equal(second.nextCursor, null);
});

test("receipt excerpts and inspect counts exclude only the masked match", async t => {
  const { adapter, read, write, addFact } = await open(t);
  const { id, revision } = await write(tx => adapter.memories.insert(tx, scope, {
    text: "The kiln has a maintenance schedule.", textHash: "sha256:" + sha256("the kiln has a maintenance schedule."),
    source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit", kind: "fact", confidence: 1, embedding: null,
  }, [{ ...address("hidden"), role: "user", excerpt: hidden, occurredAtMs: 1 },
    { ...address("control"), role: "user", excerpt: control, occurredAtMs: 2 }], 3));
  const evidence = () => read(tx => adapter.contextRead.evidence(tx, contextSet, [{ type: "memory", scope, id, revision }], "current"));
  const inspect = () => read(tx => adapter.inspect.item(tx, scope, id, { limit: 1 }));
  assert.equal((await evidence())[0].receipts.length, 2);
  assert.ok((await inspect()).nextAnchor);
  await addFact();
  await t.test("Context Read excerpts", async () => {
    assert.deepEqual((await evidence())[0].receipts.map(row => row.excerpt), [control]);
  });
  await t.test("inspect excerpt, count and cursor", async () => {
    const { nextAnchor, item } = await inspect();
    assert.deepEqual(item.receipts.map(row => row.excerpt), [control]);
    assert.equal(item.memory.receiptCount, 1);
    assert.equal(nextAnchor, null);
  });
});

const refFor = id => ({ type: "card", id, namespace: null });
const embedding = (model, value = 1) => ({ model, dimensions: 1, vector: Float32Array.of(value) });

async function routed(adapter, id, source = address(id), target = scope) {
  const body = "Service information for the kiln.";
  const { card } = await buildDocumentCard({ id: source.messageId, role: "user", content: body },
    { scope: target, client: source.client, canonicalSessionKey: adapter.hashSessionKey(target, source.client, source.sessionId) });
  return { id: card.id, scope: target, origin: "router", title: "Kiln guide", body, contentHash: sha256(body), date: null,
    sourceMessage: source, sentences: [{ start: 0, end: body.length, source }], sourceMemories: [], stale: [] };
}

function rows(f, tables) {
  return f.read(tx => f.port(tx, scope.owner, {}, db =>
    Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all()]))));
}

test("a masked Raw source leaves a card pending without a failure and frees the visible quota", async t => {
  const f = await open(t);
  const { adapter, read, write, archive, addFact } = f;
  const put = card => write(tx => adapter.documentCards.put(tx, scope, card));
  const pending = () => read(tx => adapter.placement.pendingCards(tx, scope, { limit: 1 }));
  const hiddenCards = [];
  for (let i = 0; i < 5; i++) {
    const id = "hidden-" + i;
    await archive(id, hidden, i);
    const card = await routed(adapter, id);
    await put(card);
    hiddenCards.push(card);
  }
  // Its independently authored card text does not reveal the source match.
  await archive("visible", control, 6);
  const visible = await routed(adapter, "visible");
  const [first] = hiddenCards;
  await put(visible);
  assert.equal((await pending())[0].cardId, first.id);
  await addFact();
  const before = await rows(f, ["cairn_document_cards", "cairn_document_card_outcomes", "cairn_document_card_failures"]);
  await t.test("placement selects the visible card beyond the masked prefix", async () => {
    assert.deepEqual(await pending(), [{ cardId: visible.id, contentHash: visible.contentHash }]);
  });
  await t.test("ordinary reads and the card fence omit masked sources", async () => {
    const refs = [first.id, visible.id].map(refFor);
    assert.equal(await read(tx => adapter.documentCards.get(tx, scope, first.id)), null);
    assert.deepEqual((await read(tx => adapter.documentCards.list(tx, scope))).map(card => card.id), [visible.id]);
    assert.deepEqual(await read(tx => adapter.fence.assertVisible(tx, rawSet, refs, "read")), [refs[1]]);
  });
  await t.test("embedding backlog and publication omit a masked source", async () => {
    const vector = embedding("probe");
    const backlog = await read(tx => adapter.documentCards.embeddingBacklog(tx, contextSet, { ...vector, limit: 10 }));
    assert.deepEqual(backlog.cards.map(({ ref }) => ref.id), [visible.id]);
    const putEmbedding = card => write(tx => adapter.documentCards.putEmbedding(tx, scope,
      { scope, id: card.id, bodyRevision: 1 }, card.contentHash, vector));
    assert.equal(await putEmbedding(first), "hidden");
    assert.equal(await putEmbedding(visible), "stored");
  });
  await t.test("current source guards report transient masking without persisting a failure", async () => {
    const [input] = await read(tx => adapter.documentCards.visibilityInputs(tx, scope, [refFor(first.id)]));
    assert.equal(typeof input.sourceDisposition, "function");
    assert.equal(await input.sourceDisposition(), "masked-only");
    await write(tx => adapter.placement.markCardsFailed(tx, scope, [first.id], "source_excluded"));
    assert.deepEqual(await rows(f, Object.keys(before)), before);
  });
});

test("an original-hidden Raw source retains its existing card treatment", async t => {
  const f = await open(t, { passage: control, marked: false, origin: "edit" });
  await f.archive("original", control, 1);
  const card = await routed(f.adapter, "original");
  await f.write(tx => f.adapter.documentCards.put(tx, scope, card));
  await f.addFact();
  const [input] = await f.read(tx => f.adapter.documentCards.visibilityInputs(tx, scope, [refFor(card.id)]));
  assert.equal(input.sourceWithheld, true);
  assert.equal(input.sourceDisposition, undefined);
  assert.deepEqual(await f.read(tx => f.adapter.placement.pendingCards(tx, scope, { limit: 5 })), []);
  assert.equal(await f.read(tx => f.adapter.documentCards.get(tx, scope, card.id)), null);
});

test("the Raw lineage verdict carries a masked root across namespaces", async t => {
  const f = await open(t);
  const project = { ...scope, namespace: "project\0kiln" };
  const fork = { ...address("root"), sessionId: "fork" };
  const message = { id: fork.messageId, role: "user", content: hidden, occurredAtMs: 1 };
  const root = { ...address("root"), eventId: "root", scope, payloadDigest: sha256(hidden) };
  await f.write(async tx => {
    await f.adapter.raw.archive(tx, root, [message]);
    await f.adapter.raw.recordLineage(tx, root, [message]);
    await f.adapter.raw.archive(tx, { ...root, ...fork, scope: project, eventId: "fork" }, [message]);
  });
  const card = await routed(f.adapter, "root", fork, project);
  await f.write(tx => f.adapter.documentCards.put(tx, project, card));
  const search = () => f.read(tx => f.adapter.contextRead.raw.search(tx, { ...contextSet, namespaces: [project.namespace] },
    "kiln", { limit: 10 }));
  const pending = () => f.read(tx => f.adapter.placement.pendingCards(tx, project, { limit: 1 }));
  assert.equal((await search()).turns.length, 1);
  assert.equal((await pending()).length, 1);
  await f.addFact();
  assert.deepEqual((await search()).turns, []);
  assert.deepEqual(await pending(), []);
  const [input] = await f.read(tx => f.adapter.documentCards.visibilityInputs(tx, project,
    [{ ...refFor(card.id), namespace: project.namespace }]));
  assert.equal(input.sourceWithheld, false);
  assert.equal(await input.sourceDisposition(), "masked-only");
});

const receipt = (id, content = hidden) => ({ ...address(id), role: "user", excerpt: content, occurredAtMs: 1 });

function insertMemory(f, receipts, kind = "instruction") {
  const text = "Check the kiln safety schedule.";
  return f.write(tx => f.adapter.memories.insert(tx, scope, {
    text, textHash: "sha256:" + sha256(text.toLowerCase()),
    source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit", kind, confidence: 1, embedding: null,
  }, receipts, 1));
}

test("hosted memory counts and unfiled use the same masked visibility", async t => {
  const f = await open(t);
  const { adapter, read, write } = f;
  const { placement } = adapter;
  const query = { cursor: null, limit: 10 };
  const counts = () => read(tx => placement.memoryCounts(tx, scope));
  const unfiled = () => read(tx => placement.unfiled(tx, scope, query));
  const offerAgain = memories => write(async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, query);
    const memoryRevisions = memories.map(({ id, revision }) => ({ memoryId: id, revision }));
    const items = memoryRevisions.map(({ memoryId }) => ({ memoryId, parentIds: [] }));
    await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions }, { items });
  });
  const maskedOnly = await insertMemory(f, [receipt("masked")]);
  const original = "The kiln is closed today.";
  const originalHidden = await insertMemory(f, [receipt("original", original)]);
  const visible = [await insertMemory(f, [receipt("visible", control)]), await insertMemory(f, [])];
  await offerAgain([maskedOnly, originalHidden, ...visible]);
  assert.deepEqual(await counts(), { memoryCount: 4, pending: 4 });
  await seedFact(adapter, { ...scope, actionId: "hide-original", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await hostedV1Digest(original)] } });

  async function assertRoutes(memories) {
    const page = await unfiled();
    assert.deepEqual(page.items.map(({ id }) => id).sort(), memories.map(({ id }) => id).sort());
    assert.equal(page.count, page.items.length);
    assert.equal(page.nextCursor, null);
    assert.deepEqual(await counts(), { memoryCount: page.items.length, pending: page.items.length });
  }

  await t.test("the original hide still applies with no masking key load or signing", async t => {
    const before = masking.keyLoads;
    const signs = t.mock.method(crypto.subtle, "sign").mock;
    await assertRoutes([maskedOnly, ...visible]);
    assert.equal(masking.keyLoads, before);
    assert.equal(signs.callCount(), 0);
  });

  await f.addFact();
  await t.test("both counts exclude the masked-only memory", async () => {
    const before = masking.keyLoads;
    await assertRoutes(visible);
    assert.ok(masking.keyLoads > before);
  });

  await t.test("both counts exclude a memory whose masked verdict is unavailable", async () => {
    const overflow = "The kiln order update. " + Array.from({ length: 95 }, (_, i) => `Order ${4100 + i} is $24.50.`).join(" ");
    await f.archive("unavailable", overflow, 1);
    const unavailable = await insertMemory(f, [receipt("unavailable", "The kiln order update.")]);
    await offerAgain([unavailable]);
    await assertRoutes(visible);
  });
});

for (const marked of [false, true]) {
  test(`shared write verdicts preserve storage with ${marked ? "marked" : "unmarked"} facts`, async t => {
    const f = await open(t, { marked });
    const { adapter, read, write, archive, addFact } = f;
    await archive("card", hidden, 1);
    const card = await routed(adapter, "card");
    const put = (input, model) => write(tx => adapter.documentCards.put(tx, scope, input, embedding(model)));
    assert.equal((await put(card, "retained")).status, "inserted");
    // Use a different address for the retained excerpt so the router source
    // can qualify independently of the Memory's capture lineage.
    const retained = receipt("retained");
    const { id, revision } = await insertMemory(f, [retained]);
    const { indexRevision } = await read(tx => adapter.placement.catalog(tx, scope, { limit: 1, cursor: null }));
    const { createdTopics } = await write(tx => adapter.placement.applyPlacement(tx, scope,
      { indexRevision, memoryRevisions: [{ memoryId: id, revision }] },
      { items: [{ memoryId: id, parentIds: [], newL1: { title: "Kiln upkeep", parentL2Ids: [] } }] }));
    assert.ok(createdTopics.length);
    const item = () => read(tx => adapter.inspect.item(tx, scope, id, { limit: 10 }));
    const [saved] = (await item()).item.receipts;
    const retainedIds = () => write(tx => adapter.capture.retainedReceiptIds(tx, scope, id, [retained]));
    assert.deepEqual(await retainedIds(), [saved.id]);
    const tag = { positive: true, origin: "explicit", anchors: [{ receiptId: saved.id, digest: sha256(hidden), start: 0, end: 3 }] };
    await write(tx => adapter.proceduralTags.write(tx, scope, id, tag));
    const persistent = ["cairn_raw_messages", "cairn_legacy_denials", "cairn_capture_outbox", "cairn_document_card_vectors",
      "cairn_topics", "cairn_topic_sources", "cairn_procedural_tags", "cairn_receipts", "cairn_inspect_receipts"];
    const before = await rows(f, persistent);
    assert.equal(before.cairn_document_card_vectors.length, 1);

    const persisted = await addFact();
    assert.deepEqual(await rows(f, persistent), before);
    const stored = await read(tx => adapter.suppressions.snapshot(tx, scope, {}));
    const forget = stored.passages.find(fact => fact.factId === persisted.factId);
    assert.ok(forget);
    assert.equal((await write(tx => adapter.raw.purgeWithheld(tx, scope, [forget]))).rawDeleted, 0);
    assert.deepEqual(await rows(f, persistent), before);
    assert.deepEqual(await retainedIds(), [saved.id]);
    const readTag = () => read(tx => adapter.proceduralTags.read(tx, scope, id));
    await t.test("read-time tag and title projections", async () => {
      assert.equal(Boolean(await readTag()), !marked);
      const { items } = await read(tx => adapter.placement.catalog(tx, scope, { limit: 10, cursor: null }));
      assert.equal(items.find(topic => topic.id === createdTopics[0].id)?.title, marked ? null : "Kiln upkeep");
      // Regroup sends topic titles to the model, so its snapshot uses the same masked projection.
      const { topics, modeBasis } = await read(tx => adapter.placement.regroupSnapshot(tx, scope));
      const regrouped = topics.find(topic => topic.id === createdTopics[0].id);
      if (marked) {
        assert.equal(regrouped, undefined);
        assert.deepEqual(modeBasis.topics.find(topic => topic.id === createdTopics[0].id),
          { id: createdTopics[0].id, named: true, parentIds: [], members: 1 });
      } else {
        assert.equal(regrouped?.title, "Kiln upkeep");
        assert.deepEqual(regrouped?.titleSources, [{ memoryId: id, revision }]);
      }
    });
    // Positive tag admission and linking both use original receipt evidence.
    await write(tx => adapter.proceduralTags.write(tx, scope, id, tag));
    await write(tx => adapter.documentCards.linkMemories(tx, scope, card.id, [{ id, revision }]));
    await t.test("strictly new vector publication", async () => {
      assert.equal((await put(card, "new")).status, "unchanged");
      assert.equal((await rows(f, ["cairn_document_card_vectors"])).cairn_document_card_vectors.length, marked ? 1 : 2);
    });
    await t.test("inserting a card skips only its new derivative", async () => {
      await archive("new-card", hidden, 2);
      const fresh = await routed(adapter, "new-card");
      assert.equal((await put(fresh, "first-vector")).status, "inserted");
      const current = await rows(f, ["cairn_document_cards", "cairn_document_card_vectors"]);
      assert.ok(current.cairn_document_cards.some(row => row.id === fresh.id));
      assert.equal(current.cairn_document_card_vectors.some(row => row.card_id === fresh.id), !marked);
    });
    const message = id => ({ id, role: "user", content: hidden, occurredAtMs: 2 });
    assert.equal((await archive("archived", hidden, 2)).archived, 1);
    assert.deepEqual(await write(tx => adapter.raw.importArchive(tx, scope, address("import"), [message("import")])),
      { archived: 1, existing: 0, withheld: 0 });
    assert.deepEqual(await write(tx => adapter.raw.recordForgottenImportSources(tx, scope, address("import"), [message("import")],
      { forgotten: [], originals: [hidden] })),
      { denied: 0 });
    const after = await rows(f, persistent);
    assert.equal(after.cairn_raw_messages.length, before.cairn_raw_messages.length + 3);
    assert.deepEqual(after.cairn_legacy_denials, before.cairn_legacy_denials);
    assert.deepEqual(after.cairn_topics, before.cairn_topics);
    assert.deepEqual(after.cairn_receipts, before.cairn_receipts);
    assert.equal(after.cairn_procedural_tags[0].tag_revision, before.cairn_procedural_tags[0].tag_revision + 1);
    assert.deepEqual(after.cairn_document_card_vectors.find(row => row.model === "retained"), before.cairn_document_card_vectors[0]);
  });
}

test("the local all-origin unlabelled SHA run matcher has no masked lane", async t => {
  const tail = " The kiln handbook stays by the window.".repeat(18);
  const f = await open(t, { origin: "edit", passage: masked + tail });
  await f.archive("hidden-only-in-a-run", "Opening.\n" + hidden + tail + "\nClosing.", 1);
  await f.archive("original-run", "Opening.\n" + masked + tail + "\nClosing.", 2);
  await f.archive("control", control, 3);
  await f.addFact();
  assert.deepEqual((await f.list()).items.map(row => row.messageId), ["hidden-only-in-a-run", "control"]);
});

test("the shared W2 verdict rejects a history when an intermediate spelling is masked", async t => {
  const { adapter, archive, read, addFact, list, write, port } = await open(t);
  await archive("root", control, 1);
  const [original] = (await list()).items;
  const after = "Use the office directory for kiln questions.";
  const first = { version: 1, correctionId: "first", start: 0, end: control.length, after: hidden, amends: null, state: "amended" };
  const second = { ...first, version: 2, correctionId: "second", after, amends: first.correctionId, state: "active" };
  const history = { rawId: original.ref.id, version: 2, rawDigest: sha256(original.content), steps: [first, second], applied: { text: after } };
  const { visibleRawCorrection } = await import("../../core/src/service/raw-correction-verdict.mjs");
  const { rawFactPolicy } = await import("../src/raw-facts.mjs");
  const { rawContentCandidate } = await import("../src/raw-read.mjs");
  const { maskedTextReader } = await import("../src/masked-read.mjs");
  const { readFacts } = await import("../src/suppressions.mjs");
  const check = async () => {
    const facts = await read(tx => port(tx, scope.owner, {}, db => readFacts(db, scope)));
    const policy = rawFactPolicy(scope, address("root"), facts, adapter.hashSessionKey);
    const masked = maskedTextReader(scope, facts);
    return visibleRawCorrection(original, history, async ({ content }) => {
      const candidate = rawContentCandidate(policy, { id: "root", role: "user", occurredAtMs: 1, content }, masked);
      return candidate === true || Boolean(candidate && await candidate() === "clear");
    });
  };
  assert.equal((await check()).text, after);
  await addFact();
  assert.equal(await check(), null);
  assert.equal((await write(tx => adapter.raw.conversations(tx, scope)))[0].hidden, false);
});

test("a masked archived excerpt stays eligible for address-only receipt reuse", async t => {
  const f = await open(t);
  const { adapter, read, write } = f;
  const source = { ...address("retained-turn"), role: "user", occurredAtMs: 1 };
  const key = { ...source, scope, eventId: "capture", payloadDigest: sha256(hidden) };
  const messages = [{ id: source.messageId, role: source.role, occurredAtMs: source.occurredAtMs, content: hidden }];
  assert.equal((await write(tx => adapter.capture.admit(tx, key, messages))).status, "admitted");
  const claim = await write(tx => adapter.capture.claim(tx, key, messages, { leaseMs: 10_000 }));
  assert.equal(claim.status, "claimed");
  await write(tx => adapter.capture.beginDispatch(tx, claim.token));
  const { memories: [{ id, revision }] } = await write(async tx => {
    await adapter.capture.assertEligible(tx, key, [0]);
    const content = "Kiln maintenance takes place on Mondays.";
    const result = await adapter.capture.finish(tx, claim.token, [{
      content, kind: "fact", confidence: 1, embedding: null, textHash: "sha256:" + sha256(content.toLowerCase()),
      receipts: [source],
    }]);
    await adapter.raw.archive(tx, key, messages);
    return result;
  });
  const evidence = async () => (await read(tx => adapter.contextRead.evidence(tx, contextSet,
    [{ type: "memory", scope, id, revision }], "current")))[0].receipts;
  const [retained] = await evidence();
  assert.ok(retained);
  const reuse = () => write(tx => adapter.capture.retainedReceiptIds(tx, scope, id, [{ ...source, excerpt: retained.excerpt }]));
  assert.deepEqual(await reuse(), [retained.id]);
  const before = await rows(f, ["cairn_receipts", "cairn_inspect_receipts", "cairn_capture_outbox"]);
  await f.addFact();
  assert.deepEqual(await reuse(), [retained.id]);
  assert.deepEqual(await rows(f, Object.keys(before)), before);
  const slots = await read(tx => adapter.contextRead.evidence(tx, contextSet,
    [{ type: "memory", scope, id, revision }], "current"));
  assert.deepEqual(slots, [null]);
  for (const marker of [id, hidden, retained.id, retained.excerpt]) assert.ok(!JSON.stringify(slots).includes(marker));
});
