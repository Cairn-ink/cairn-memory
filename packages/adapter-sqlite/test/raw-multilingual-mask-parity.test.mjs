import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const symbol = Symbol.for("cairn.test.sqlite-multilingual-mask-parity");
const probe = globalThis[symbol] = { full: false, originalOnly: false, scans: 0, aliases: 0, reuse: 0 };
const privacy = new URL("../privacy/", import.meta.resolve("@cairn-ink/core/routing"));
const edits = new Map([
  [new URL("text.mjs", privacy).href, [
    ["export function maskedComparisonTexts(text, wholeSpellings, workLimit) {",
      "export function maskedComparisonTexts(text, wholeSpellings, workLimit) { parityProbe.scans++;"],
    ["if (canSkipComparisonMasks(text, source, sentences, remaining)) return [];",
      "if (!parityProbe.full && canSkipComparisonMasks(text, source, sentences, remaining)) return [];"],
    ["if (cannotChangeComparisonSpelling(text, workLimit)) return [];",
      "if (!parityProbe.full && cannotChangeComparisonSpelling(text, workLimit)) return [];"],
  ]],
  [new URL("../src/raw-facts.mjs", import.meta.url).href, [
    ["function exactDigests(content) {", `function exactDigests(content) {
      parityProbe.aliases++;
      if (parityProbe.full) {
        const digests = [digest(normalizeForHash(prepareCoreText(content)), "core", core)];
        appendDigest(digests, digest(normalizeForHash(redactV1(cleanContent(content))), "hosted-v1", v1));
        try {
          appendDigest(digests, digest(boundedText(content, 4000).toLowerCase(), "engine-legacy", v1));
        } catch (error) {
          if (!(error instanceof CoreError) || error.code !== "invalid_text") throw error;
        }
        return digests;
      }`],
    ["const spell = prepareUnkeyedDigestSpans", "const spell = parityProbe.full ? undefined : prepareUnkeyedDigestSpans"],
    ["function plainSentenceDigest(content) {", "function plainSentenceDigest(content) { if (parityProbe.full) return;"],
  ]],
  [new URL("mask-spelling-memo.mjs", privacy).href, [
    ["if (prior) return prior.value;", "if (prior) { parityProbe.reuse++; return prior.value; }"],
  ]],
  [new URL("../src/masked-read.mjs", import.meta.url).href, [
    ["export function maskedTextReader(scope, facts, allPassageOrigins = false) {",
      "export function maskedTextReader(scope, facts, allPassageOrigins = false) { if (parityProbe.originalOnly) return;"],
    ["reuseMasks: true", "reuseMasks: !parityProbe.full"],
    ["shareSpellings: true", "shareSpellings: !parityProbe.full"],
  ]],
]);
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!edits.has(url)) return loaded;
    const binding = `const parityProbe = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(symbol))})];\n`;
    let source = Buffer.from(loaded.source).toString("utf8");
    for (const [anchor, replacement] of edits.get(url)) source = source.replace(anchor, replacement);
    return { ...loaded, source: binding + source };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { convertPlacement }, { scratch, seedFact, sha256 },
  { coreDigest, hostedV1Digest, prepareMemoryText }, { buildDocumentCard }, { archivedReceiptExcerpt }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("../src/migrate/placement.mjs"),
  import("./storage-fixtures.mjs"), import("@cairn-ink/core"), import("@cairn-ink/core/routing"),
  import("../src/storage-values.mjs"),
]).finally(() => hooks.deregister());

const scope = { owner: "fixture-owner", namespace: "personal\0" };
const legacy = { owner_id: scope.owner, scope: "personal", project_id: "" };
const selection = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const source = { kind: "import", client: null, sessionId: null };
const original = "舊版清冊已封存。 The review closes here.";
const contact = "窯爐備用聯絡 0200-000-000，明日更新 kiln 清冊。";
const overflow = Array.from({ length: 170 }, (_, i) => `kiln 工具第 ${i} 批已覆核。 交接表留在工作桌。`).join("");
const wire = value => Buffer.from(JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));

function fixtureTurns() {
  let state = 0xed73c449;
  const words = [
    "請確認工具、清冊和標籤。", "下班前把 kiln 試燒結果交給同伴。",
    "Hold the new inventory sheet for review!", "本週採用 v2.4.1 檔案。", "Ｈｏｌｄ 42 pieces in storage.",
    "注意運送日期 2025/04/12。", "Please keep j\u030c / İ intact. Σ\ufeffΑ is in the notes.",
    "請確認標籤\u3000\u00a0上有批次。\r\n Record the result in the kiln log.",
  ];
  return [
    contact, overflow, `請按原計畫辦理！${original}\n下週再談。`, "請確認實驗用標籤。 The new kiln log is complete.",
    ...Array.from({ length: 16 }, (_, i) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return `第 ${i} 批資料。` + words[(state >>> 16) % words.length].repeat(1 + state % 10);
    }),
  ];
}

test("multilingual Raw, receipts, cards, amendments and title sources preserve their two lanes", async t => {
  const file = scratch();
  const store = await openStorage(file.path);
  const adapter = createSqliteAdapter(store, {
    legacyInspectPlacements: true, capabilities: { contextRead: true, contextRawRead: true, documentCards: true, placement: true },
  });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const rows = [];
  await write(async tx => {
    for (const [i, content] of fixtureTurns().entries()) {
      const address = { client: "fixture", sessionId: `session-${i}`, messageId: `turn-${i}` };
      const message = { id: address.messageId, role: "user", content, occurredAtMs: 100 + i };
      const proof = { ...address, messageId: "card-" + message.id };
      await adapter.raw.archive(tx, { ...address, scope, eventId: `archive-${i}`, payloadDigest: sha256(address.sessionId) },
        [message, { ...message, id: proof.messageId }]);
      const text = `本次試燒清冊的檔案存放於 shelf ${i}。 Please keep a copy.`;
      const { id, revision, updatedAtMs } = await adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text.toLowerCase()), source, origin: "explicit",
        kind: "fact", confidence: 1, embedding: null,
      }, [{ ...address, role: "user", occurredAtMs: message.occurredAtMs, excerpt: archivedReceiptExcerpt(content) }],
      message.occurredAtMs);
      const body = "試燒資料會在交班時更新。 Keep the review worksheet.";
      const { card } = await buildDocumentCard({ ...message, id: proof.messageId, content: body },
        { scope, client: address.client, canonicalSessionKey: adapter.hashSessionKey(scope, address.client, address.sessionId) });
      assert.equal((await adapter.documentCards.put(tx, scope, {
        id: card.id, scope, origin: "router", title: "試燒資料", body, contentHash: sha256(body), date: null,
        sourceMessage: proof, sourceMemories: [], sentences: [], stale: [],
      })).status, "inserted");
      const witness = `主題索引，材料清冊第 ${i} 批。 This entry has no attachments.`;
      const witnessMemory = await adapter.memories.insert(tx, scope, {
        text: witness, textHash: "sha256:" + sha256(witness.toLowerCase()), source, origin: "explicit",
        kind: "fact", confidence: 1, embedding: null,
      }, [], message.occurredAtMs);
      rows.push({ id, revision, updatedAtMs, address, proof, cardId: card.id, content, witnessMemory });
    }
    await store.port(tx, scope.owner, { write: true }, db => {
      const topics = rows.map((_, i) => ({ ...legacy, id: `topic-${i}`, title: `工作清冊 ${i}`, level: 1n, revision: 1n }));
      const memories = [...rows, ...rows.map(row => row.witnessMemory)].map(({ id, revision, updatedAtMs }) => ({
        ...legacy, id, revision: BigInt(revision), deleted: 0n, currentness: "current",
        filing_status: "filed", updated_at: new Date(updatedAtMs).toISOString(),
      }));
      const links = memories.map(({ id, revision }, i) => ({
        moc_id: topics[i % topics.length].id, memory_id: id, memory_revision: revision, moc_revision: 1n,
      }));
      const { session_hash_key } = db.prepare("SELECT session_hash_key FROM cairn_store").get();
      const { tables } = convertPlacement(db, { rawPrivacy: null, memories, history: [], inspect: { evidence: [] },
        placement: { topics, edges: [], sources: links.slice(0, topics.length), members: links, completed: [], conflicts: [], withheld: new Set() },
      }, session_hash_key);
      for (const [name, entries] of Object.entries(tables)) {
        if (!entries.length) continue;
        const insert = db.prepare(`INSERT INTO ${name} VALUES (${entries[0].map(() => "?").join(", ")})`);
        for (const entry of entries) insert.run(...entry);
      }
    });
  });
  await seedFact(adapter, { ...scope, actionId: "original", origin: "edit", kind: "text", mode: "exact",
    text: { digests: [await coreDigest(original)] } });
  await seedFact(adapter, { ...scope, actionId: "masked", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(prepareMemoryText(contact))], maskedSpans: 1 } });

  async function capture() {
    const results = [];
    for (const row of rows) {
      results.push(await read(async tx => {
        const item = await adapter.inspect.item(tx, scope, row.id, { limit: 5 });
        const witness = await adapter.inspect.item(tx, scope, row.witnessMemory.id, { limit: 5 });
        const [card] = await adapter.documentCards.visibilityInputs(tx, scope, [{
          type: "card", id: row.cardId, namespace: scope.namespace,
        }]);
        const disposition = typeof card.sourceDisposition === "function"
          ? await card.sourceDisposition() : card.sourceDisposition;
        const amendment = await adapter.contextRead.documentCardAmendmentSource(tx, selection, scope, {
          sourceMessage: row.proof, quote: row.content.slice(0, 11),
        });
        return { item, witness, originalWithheld: !!card.sourceWithheld, disposition, amendment };
      }));
    }
    const list = await read(tx => adapter.raw.listRaw(tx, selection, { limit: 100, cursor: null }));
    const search = await read(tx => adapter.contextRead.raw.search(tx, selection, "kiln", { limit: 100 }));
    const conversations = await read(tx => adapter.raw.conversations(tx, scope));
    return { results, list, search, conversations };
  }

  for (const originalOnly of [true, false]) {
    probe.originalOnly = originalOnly;
    probe.scans = probe.aliases = probe.reuse = 0;
    const actual = await capture();
    const { scans, aliases, reuse } = probe;
    probe.scans = probe.aliases = probe.reuse = 0;
    probe.full = true;
    let full;
    try {
      full = await capture();
    } finally {
      probe.full = false;
      probe.originalOnly = false;
    }
    assert.equal(probe.reuse, 0, "full comparison reused V1 masks");
    if (!originalOnly) assert.ok(reuse > 0, "optimized comparison should reuse V1 masks");
    assert.deepEqual(wire(actual), wire(full));
    assert.ok(aliases < probe.aliases, "the optimized Raw lane should build fewer alias sets");
    if (!originalOnly) assert.ok(scans < probe.scans, "the second masked lane should reuse spelling work");
    const visible = new Set(actual.list.items.map(row => row.messageId));
    for (const [i, row] of rows.entries()) {
      const allowed = i !== 2 && (originalOnly || i > 1);
      assert.equal(visible.has(row.address.messageId), allowed);
      assert.equal(visible.has(row.proof.messageId), allowed);
      const { item, witness, originalWithheld, disposition, amendment } = actual.results[i];
      if (!originalOnly && i < 2) {
        assert.equal(item.item, null);
        for (const marker of [row.id, row.content, row.address.messageId]) assert.ok(!JSON.stringify(item).includes(marker));
      } else assert.equal(item.item.receipts.length, Number(allowed));
      assert.equal(witness.item.placements[0]?.title, allowed ? `工作清冊 ${i}` : null, `title ${i}`);
      assert.equal(originalWithheld, i === 2);
      assert.equal(disposition, !originalOnly && i === 0 ? "masked-only" :
        !originalOnly && i === 1 ? "unavailable" : undefined);
      assert.equal(!!amendment, allowed);
    }
  }
});
