import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const probe = globalThis[Symbol.for("cairn.test.sqlite-masked-verdicts")] = {
  full: false, originalOnly: false, candidates: 0, hits: {},
  shortcut(name, condition) {
    if (this.full || !condition) return false;
    this.hits[name] = (this.hits[name] ?? 0) + 1;
    return true;
  },
};
const privacy = new URL("../privacy/", import.meta.resolve("@cairn-ink/core/routing"));
function guard(name, condition) {
  return [condition, `parityProbe.shortcut("${name}", ${condition})`];
}
const edits = new Map([
  [new URL("redact.mjs", privacy).href, [
    ["return HISTORICAL_SECRET_CUE.test(text)\n    ? rules.reduce",
      'return !parityProbe.shortcut("redact", !HISTORICAL_SECRET_CUE.test(text))\n    ? rules.reduce'],
    ["if (!HISTORICAL_SECRET_CUE.test(text)) return [];",
      'if (parityProbe.shortcut("unionMasks", !HISTORICAL_SECRET_CUE.test(text))) return [];'],
  ]],
  [new URL("text.mjs", privacy).href, [
    guard("bounded", "clean.length <= max"),
    guard("email", "!HAS_EMAIL_AT.test(text)"),
    guard("phone", "!PHONE_CANDIDATE.test(chunk)"),
    guard("tail", "tail !== undefined && stop >= 0"),
    ["if (canSkipComparisonMasks(text, source, sentences, remaining)) return [];",
      'if (!parityProbe.full && parityProbe.shortcut("comparison", canSkipComparisonMasks(text, source, sentences, remaining))) return [];'],
    guard("input", String.raw`mask === maskMemoryTextV1 && !/[@＠\p{Nd}]/u.test(input) && !mayHaveMemorySecretV1(input)`),
    ["if (unmasked.length > MASKED_MEMORY_MAX_UNITS) break;",
      "if ((parityProbe.full ? unmaskedMemoryText(cleanContent(run)) : unmasked).length > MASKED_MEMORY_MAX_UNITS) break;"],
    ["normalizedMemoryMaskPasses(normalized, mask, unmasked);",
      'parityProbe.shortcut("normalized", true) ? normalizedMemoryMaskPasses(normalized, mask, unmasked) : memoryMaskPasses(cleanContent(run), mask);'],
  ]],
  [new URL("withholds.mjs", privacy).href, [
    ["if (cached) return cached;", "if (!parityProbe.full && cached) return cached;"],
    ["requireRetainedEvidence: true, exactOnly }",
      'requireRetainedEvidence: true, exactOnly: parityProbe.shortcut("exact", exactOnly) }'],
  ]],
  [new URL("mask-spelling-memo.mjs", privacy).href, [
    ["if (prior) return prior.value;",
      'if (prior) { parityProbe.hits.reuse = (parityProbe.hits.reuse ?? 0) + 1; return prior.value; }'],
    ["return match?.variants;", 'return parityProbe.shortcut("memo", match) ? match.variants : undefined;'],
  ]],
  [new URL("../src/raw-facts.mjs", import.meta.url).href, [
    ["hostedInput !== coreInput", '!parityProbe.shortcut("hosted", hostedInput === coreInput)'],
    ["engineInput !== coreInput && engineInput !== hostedInput",
      '!parityProbe.shortcut("engine", engineInput === coreInput || engineInput === hostedInput)'],
    ["const spell = prepareUnkeyedDigestSpans", "const spell = parityProbe.full ? undefined : prepareUnkeyedDigestSpans"],
    // Reconstruct the original line scan independently of sentence offsets.
    ["const span = content.slice(start, end).trim();",
      'const span = (typeof start === "string" ? start : content.slice(start, end)).trim();'],
    ["for (const [start, end] of lines) {", String.raw`if (parityProbe.full) {
        for (const line of content.split(/\r\n?|[\n\u2028\u2029]/u)) {
          if (matchesSpan(line)) return true;
        }
      } else for (const [start, end] of lines) {`],
    ["if (spell) {", 'if (parityProbe.shortcut("span", spell)) {'],
  ]],
  [new URL("../src/raw-read.mjs", import.meta.url).href, [
    ["export function rawContentCandidate(policy, message, masked) {",
      "export function rawContentCandidate(policy, message, masked) { parityProbe.candidates++;"],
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
    const changes = edits.get(url);
    if (!changes) return loaded;
    const original = Buffer.from(loaded.source).toString("utf8");
    let source = original;
    for (const [anchor, replacement] of changes) {
      assert.equal(original.split(anchor).length, 2, `${url} expected one ${anchor}`);
      const changed = source.replace(anchor, replacement);
      assert.notEqual(changed, source, `${url} unchanged at ${anchor}`);
      source = changed;
    }
    edits.delete(url);
    return { ...loaded, source: 'const parityProbe = globalThis[Symbol.for("cairn.test.sqlite-masked-verdicts")];\n' + source };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { scratch, seedFact, sha256 }, { coreDigest, factIncarnationBody }, { buildDocumentCard },
  { archivedReceiptExcerpt }] =
  await Promise.all([
    import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("./storage-fixtures.mjs"),
    import("@cairn-ink/core"), import("@cairn-ink/core/routing"), import("../src/storage-values.mjs"),
  ]).finally(() => hooks.deregister());

assert.deepEqual([...edits.keys()], [], "all instrumented modules loaded");

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const original = "The kiln guide is retired.";
const contact = "The kiln contact is guest@example.test.";
const overflow = Array.from({ length: 110 }, (_, i) => `Kiln order ${2100 + i} costs $24.50.`).join(" ");
const source = { kind: "import", client: null, sessionId: null };

test("seeded Raw, receipt, card and amendment decisions agree with full comparison in both lanes", async t => {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, {
    capabilities: { contextRead: true, contextRawRead: true, documentCards: true },
  });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const rows = [];
  let seed = 0x4fe4e50b;
  const clear = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return `Kiln inventory item ${seed >>> 20} is stored over by the door.`;
  };
  const groups = [[contact, clear(), "Kiln phone 23456789! Inventory remains here."], [overflow, clear(), clear()],
    [original, contact, original], [contact, overflow], [original, clear(), clear()],
    ...Array.from({ length: 5 }, () => [clear(), clear(), clear(), clear()])];

  await write(async tx => {
    for (const [i, group] of groups.entries()) {
      const session = { client: "fixture", sessionId: `studio-${i}` };
      const messages = group.map((content, j) => ({
        id: `turn-${i}-${j}`, role: "user", content, occurredAtMs: 100 + 10 * i + j,
      }));
      await adapter.raw.archive(tx, { ...session, scope, eventId: session.sessionId,
        payloadDigest: sha256(session.sessionId) }, [...messages, ...messages.map(message => ({
        ...message, id: "proof-" + message.id,
      }))]);
      for (const message of messages) {
        const address = { ...session, messageId: message.id };
        const text = `A studio reference for ${message.id}.`;
        const receipt = { ...address, role: "user", excerpt: archivedReceiptExcerpt(message.content), occurredAtMs: message.occurredAtMs };
        const memory = await adapter.memories.insert(tx, scope, {
          text, textHash: "sha256:" + sha256(text.toLowerCase()), source, origin: "explicit",
          kind: "fact", confidence: 1, embedding: null,
        }, [receipt], message.occurredAtMs);
        const body = "Kiln storage instructions.";
        const proof = { ...address, messageId: "proof-" + message.id };
        const { card: routed } = await buildDocumentCard({ ...message, id: proof.messageId, content: body },
          { scope, client: session.client, canonicalSessionKey: adapter.hashSessionKey(scope, session.client, session.sessionId) });
        const card = { id: routed.id, scope, origin: "router", title: "Studio reference", body, contentHash: sha256(body),
          date: null, sourceMessage: proof, sourceMemories: [], sentences: [], stale: [] };
        assert.equal((await adapter.documentCards.put(tx, scope, card)).status, "inserted");
        rows.push({ message, address, proof, memory, card });
      }
    }
  });

  const list = () => read(tx => adapter.raw.listRaw(tx, selection, { limit: 100, cursor: null }));
  const conversations = () => read(tx => adapter.raw.conversations(tx, scope));
  const initial = await conversations();
  assert.equal((await list()).items.length, rows.length * 2);
  for (const [actionId, text, mask] of [["original", original, false], ["contact", "The kiln contact is [REDACTED].", true]]) {
    await seedFact(adapter, { ...scope, actionId, kind: "text", origin: mask ? "forget" : "edit", mode: "exact",
      text: { digests: [await coreDigest(text)], ...(mask && { maskedSpans: 1 }) } });
  }

  async function evidence() {
    const collected = [];
    for (const { message, proof, memory, card } of rows) {
      collected.push(await read(async tx => {
        const item = await adapter.inspect.item(tx, scope, memory.id, { limit: 5 });
        const refs = [{ type: "card", id: card.id, namespace: scope.namespace }];
        const [input] = await adapter.documentCards.visibilityInputs(tx, scope, refs);
        const disposition = typeof input.sourceDisposition === "function" ? await input.sourceDisposition() : input.sourceDisposition;
        const amendment = await adapter.contextRead.documentCardAmendmentSource(tx, selection, scope,
          { sourceMessage: proof, quote: message.content.slice(0, 12) });
        return [item, !!(await adapter.documentCards.get(tx, scope, card.id)), !!input.sourceWithheld, disposition, !!amendment];
      }));
    }
    return {
      list: await list(),
      search: await read(tx => adapter.contextRead.raw.search(tx, selection, "kiln", { limit: 100 })),
      collected,
    };
  }

  for (const originalOnly of [true, false]) {
    probe.originalOnly = originalOnly;
    try {
      probe.hits = {};
      const actual = await evidence();
      const optimized = probe.hits;
      probe.hits = {};
      probe.full = true;
      let reference;
      try {
        reference = await evidence();
      } finally {
        probe.full = false;
      }
      assert.deepEqual(probe.hits, {}, "full comparison took a shortcut");
      if (!originalOnly) {
        for (const name of ["redact", "unionMasks", "bounded", "email", "phone", "tail", "comparison", "input", "normalized",
          "exact", "memo", "reuse", "hosted", "engine", "span"]) {
          assert.ok(optimized[name] > 0, `missing ${name} shortcut in ${JSON.stringify(optimized)}`);
        }
      }
      assert.deepEqual(actual, reference);
      const visible = new Set(reference.list.items.map(({ messageId }) => messageId));
      assert.deepEqual(new Set(actual.search.turns.map(({ messageId }) => messageId)),
        new Set([...visible].filter(id => id.startsWith("proof-"))));
      for (const [index, { message, address }] of rows.entries()) {
        const [item, card, originalWithheld, disposition, amendment] = actual.collected[index];
        const originalHit = message.content === original;
        const maskedHit = message.content === contact;
        const unavailable = message.content === overflow;
        const allowed = !originalHit && (originalOnly || !(maskedHit || unavailable));
        assert.equal(visible.has(address.messageId), allowed, address.messageId);
        assert.equal(visible.has("proof-" + address.messageId), allowed, address.messageId);
        assert.equal(card, allowed, address.messageId);
        assert.equal(originalWithheld, originalHit, address.messageId);
        if (!originalOnly && (maskedHit || unavailable)) {
          assert.equal(item.item, null, address.messageId);
          for (const marker of [rows[index].memory.id, message.content, address.messageId]) {
            assert.ok(!JSON.stringify(item).includes(marker));
          }
        } else assert.equal(item.item?.receipts.length, Number(allowed), address.messageId);
        assert.equal(amendment, allowed, address.messageId);
        assert.equal(disposition, !originalOnly && maskedHit ? "masked-only" :
          !originalOnly && unavailable ? "unavailable" : undefined, address.messageId);
      }

      // Form the exhaustive conversation verdict from every individual Raw verdict.
      const visibleSessions = new Set(reference.list.items.map(({ sessionId }) => sessionId));
      const summaries = initial.map(row => ({ ...row, hidden: !visibleSessions.has(row.sessionId) }));
      probe.candidates = 0;
      assert.deepEqual(await conversations(), summaries);
      if (!originalOnly) assert.ok(probe.candidates < rows.length * 2, `checked ${probe.candidates} of ${rows.length * 2}`);
      for (const summary of summaries) {
        assert.deepEqual(await read(tx => adapter.raw.conversations(tx, scope, summary.id)), [summary]);
      }
    } finally {
      probe.originalOnly = false;
    }
  }

  // A caller can write within this transaction while masking is pending.
  // The conversation read captures its suppression evidence at invocation.
  const target = initial.find(row => row.sessionId === "studio-0");
  const fact = { ...scope, actionId: "retire-inventory", kind: "text", origin: "edit", mode: "exact",
    text: { digests: await Promise.all(groups[0].slice(1).map(text => coreDigest(text))) } };
  await write(async tx => {
    const pending = adapter.raw.conversations(tx, scope, target.id);
    await adapter.suppressions.writeFact(tx, fact, sha256(factIncarnationBody(fact)));
    assert.equal((await pending)[0].hidden, false);
    assert.equal((await adapter.raw.conversations(tx, scope, target.id))[0].hidden, true);
  });

});

test("one projection shares V1 spellings across readers but evaluates each fact set", async () => {
  const { createMaskReaders } = await import("../src/masked-read.mjs");
  const facts = async text => [{ factId: "fixture", incarnation: "one", fact: {
    ...scope, kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest(text)], maskedSpans: 1 },
  } }];
  const unrelated = await facts("Another contact is [REDACTED].");
  const matching = await facts("The kiln contact is [REDACTED].");
  const readers = createMaskReaders();
  probe.hits = {};
  assert.equal(await readers(scope, unrelated, false)(contact), "clear");
  const cold = probe.hits.reuse ?? 0;
  assert.equal(await readers(scope, matching, true)(contact), "masked");
  assert.ok(probe.hits.reuse > 2 * cold);
  probe.hits = {};
  assert.equal(await createMaskReaders()(scope, unrelated, false)(contact), "clear");
  assert.equal(probe.hits.reuse ?? 0, cold);
});
