import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { coreDigest, relatePlaced } from "@cairn-ink/core";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { linkedContextCard } from "../../core/src/service/context-read-evidence.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const editor = { kind: "mcp", client: null, sessionId: null };
const turn = { client: "desktop", sessionId: "conversation", messageId: "turn" };
const receipt = { ...turn, role: "user", occurredAtMs: 1 };
const body = "Cedar inventory at the theatre";
const message = { id: turn.messageId, role: "user", content: body, occurredAtMs: 1 };
const key = { scope, client: turn.client, sessionId: turn.sessionId, eventId: "batch", payloadDigest: "a".repeat(64) };
const hash = async text => "sha256:" + (await coreDigest(text)).value;

function fixture(capabilities) {
  const storage = createMemoryAdapter({ capabilities });
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  const erase = async id => assert.equal(await write(tx => storage.memories.erase(tx, scope, id)), true);
  async function cite(text, source = receipt) {
    const row = { text, textHash: await hash(text), origin: "explicit", source: editor,
      kind: "fact", confidence: 1, embedding: null };
    const { id, revision } = await write(tx => storage.memories.insert(tx, scope, row, [source], 1));
    return { id, revision };
  }
  return { storage, read, write, erase, cite };
}

test("bare erase withdraws a host save's own Raw and sentence card", async t => {
  for (const [field, sessionId, occurredAtMs, method = "save"] of [
    ["eventId", "explicit-tool", null], ["messageId", "explicit-tool", null], ["eventId", "host", 42],
    ["messageId", "host", 42, "duplicate"], ["eventId", "host", 42, "correct"],
  ]) await t.test(method + " " + field + " in " + sessionId, async () => {
    const { storage, write, read, erase } = fixture({ rawArchive: true, documentCards: true, contextRead: true, inspect: true });
    const service = createMemoryService({ storage, embedder: null, config: {}, gate: { async assertOpen() {} },
      tokens: { countTokens: () => 1 },
      model: { model: "stub", contextWindow: 8192, countTokens: () => 1, call: () => assert.fail() },
      clock: {
        nowMs: () => 100, monotonicMs: () => 0, sha256Hex: async text => createHash("sha256").update(text).digest("hex"),
        hmacHex: () => assert.fail("unexpected HMAC"),
      },
    });
    const client = "cairn-local-mcp", messageId = randomUUID();
    const source = { client, sessionId, messageId };
    const options = {
      receipt: { client, sessionId, [field]: messageId, role: "user", occurredAtMs },
    };
    const previous = method === "save" ? null : await service.save(scope,
      method === "correct" ? "The stage is empty." : body.toUpperCase(), editor, "fact");
    const saved = method === "correct"
      ? await service.correct(scope, previous.item.id, previous.item.revision, body, editor, options)
      : await service.save(scope, body, editor, "fact", options);
    assert.equal(saved.status, method === "duplicate" ? "duplicate" : "saved");
    const imported = await service.importRawMessages(scope, [{ client, sessionId,
      messages: [{ ...message, id: messageId, occurredAtMs }] }]);
    assert.equal(imported.imported, 1);
    const card = { id: "inventory", scope, origin: "manual", title: "Inventory", body, date: null,
      contentHash: await hash(body), sourceMessage: null, sourceMemories: [], stale: [],
      sentences: [{ source, start: 0, end: body.length }] };
    assert.equal((await write(tx => storage.documentCards.put(tx, scope, card))).status, "inserted");
    const check = visible => read(async tx => {
      const page = { limit: 5, cursor: null };
      assert.deepEqual({
        memory: !!await storage.memories.get(tx, scope, saved.item.id),
        list: (await storage.raw.listRaw(tx, selection, page)).items.length,
        search: (await storage.raw.raw(tx, selection, "cedar", "search", page)).segments.length,
        card: !!await storage.documentCards.get(tx, scope, card.id),
      }, { memory: visible, list: Number(visible), search: Number(visible), card: visible });
    });
    assert.equal((await service.inspect(scope, { memoryId: saved.item.id })).receipts[0].messageId, messageId);
    await check(true);
    await erase(saved.item.id);
    await check(false);
  });
});

test("bare erase denies shared rationale evidence, query text and model input", async t => {
  for (const rawArchive of [true, false]) await t.test(rawArchive ? "Raw" : "synthetic", async () => {
    const { storage, read, write, erase } = fixture({ rawArchive, rationaleEdges: true });
    const { capture, rationale: store, uow } = storage;
    if (rawArchive) assert.equal((await write(tx => storage.raw.archive(tx, key, [message]))).archived, 1);
    else await storage.harness.seedRationaleMessage(scope, receipt, body);
    const claim = await write(tx => capture.claim(tx, key, [message], { leaseMs: 10000 }));
    assert.equal(claim.status, "claimed");
    await write(tx => capture.beginDispatch(tx, claim.token));
    const facts = await Promise.all(["Stock is counted weekly.", "The stage has oak doors."].map(async content =>
      ({ content, textHash: await hash(content), kind: "fact", confidence: 1, embedding: null, receipts: [receipt] })));
    const { memories: [first, survivor] } = await write(async tx => {
      await capture.assertEligible(tx, key, [0]);
      return capture.finish(tx, claim.token, facts);
    });
    const refs = [{ memoryId: survivor.id, revision: survivor.revision }];
    const evidence = () => read(tx => store.sourceEvidence(tx, scope, refs));
    const query = () => read(tx => storage.rationaleSourceText(tx, scope, refs));
    const requests = [];
    const review = () => relatePlaced({ scope, refs, store, uow, retrieval: storage, gate: { async assertOpen() {} },
      model: { model: "stub", contextWindow: 8192, countTokens: () => 1,
        async call(_stage, { input }) { requests.push(input); return { edges: [] }; } } });
    assert.equal((await evidence())[0].receipts[0].excerpt, body);
    assert.deepEqual(await query(), [body]);
    await review();
    const sent = requests.pop().memories[0].receipts[0];
    assert.deepEqual([sent.role, sent.excerpt], ["user", body]);
    await erase(first.id);
    const result = await review();
    const outcome = promise => promise.then(value => value, error => error.code);
    assert.deepEqual({ evidence: await outcome(evidence()), query: await outcome(query()), requests, status: result.status },
      { evidence: "revision_conflict", query: "revision_conflict", requests: [], status: "failed" });
  });
});

test("bare erase denies linked proofs on the primary while preserving ordinary reads", async t => {
  for (const shape of ["empty", "repeated", "session"]) await t.test(shape, async () => {
    const { storage, read, write, erase, cite } = fixture({ rawArchive: true, documentCards: true, contextRead: true });
    const { documentCards: cards } = storage;
    const other = { ...message, id: "other", content: "Check the doors." };
    assert.equal((await write(tx => storage.raw.archive(tx, key, [message, other]))).archived, 2);
    const live = await cite("Doors are checked.", { ...receipt, messageId: other.id });
    const { card } = await buildDocumentCard(message, { scope, client: turn.client, canonicalSessionKey: turn.sessionId });
    const { id, title, body, date } = card;
    const record = { id, title, body, date, origin: "router", scope, contentHash: await hash(body),
      sourceMessage: turn, sourceMemories: shape === "session" ? [] : [live], stale: [],
      sentences: shape === "empty" ? [] : [{ source: turn, start: 0, end: body.length }] };
    assert.equal((await write(tx => cards.put(tx, scope, record))).status, "inserted");
    const ref = { type: "card", scope, id, revision: 1, bodyRevision: 1 };
    const row = { type: "card", item: { ref, title: title ?? "", body, origin: "router", state: "active" } };
    const check = expected => read(async tx => {
      assert.ok(await cards.get(tx, scope, id));
      assert.deepEqual(await cards.cardsForMemorySessions(tx, scope, [live.id], [id]), [{ memoryId: live.id, cardId: id }]);
      const results = [];
      for (const proof of ["ref", "page"]) {
        const [input] = await cards.visibilityInputs(tx, scope, [{ type: "card", id, namespace: null }], { linkedCardProof: proof });
        results.push(!!input && (await documentCardVisible({ ...input, requestedScope: scope })).visible);
        results.push(!!await linkedContextCard(cards, storage.contextRead, storage.fence, tx, selection, row,
          false, undefined, proof, true));
      }
      assert.deepEqual(results, Array(4).fill(expected));
    });
    await check(true);
    const independent = await cite("Independent receipt for the stage.");
    await erase(independent.id);
    await check(false);
  });
});
