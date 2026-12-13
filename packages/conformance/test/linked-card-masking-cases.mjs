import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";

const sentence = "The shutters open at dusk.";
const contact = "The contact is guide@example.net.";
const needs = ["contextRead", "documentCards", "rawArchive"];

async function cardWriter(storage, scope) {
  const { uow, memories, raw, documentCards, suppressions } = storage;
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  const client = "fixture", sessionId = randomUUID();
  async function archive(content, session = sessionId, target = scope, id = randomUUID()) {
    const message = { id, role: "user", content, occurredAtMs: 1 };
    const key = { scope: target, client, sessionId: session, eventId: randomUUID(), payloadDigest: await sha256Hex(content) };
    assert.equal((await write(tx => raw.archive(tx, key, [message]))).archived, 1);
    return { message, key, source: { client, sessionId: session, messageId: id } };
  }

  async function memory(text, receipts = []) {
    const input = { kind: "fact", origin: "explicit", text, textHash: "sha256:" + await sha256Hex(text),
      confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null };
    const { id, revision } = await write(tx => memories.insert(tx, scope, input, receipts, 1));
    return { id, revision };
  }
  const text = "The west dome houses a telescope.";
  const parent = await archive(text);
  const anchor = await memory(text, [{ ...parent.source, role: "user", excerpt: text, occurredAtMs: 1 }]);

  async function router(content) {
    const primary = await archive(content);
    const { card } = await buildDocumentCard(primary.message, { scope, client,
      canonicalSessionKey: storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId });
    return { id: card.id, origin: "router", sourceMessage: primary.source, sourceMemories: [] };
  }
  async function put(title, body, fields) {
    const card = { scope, title, body, contentHash: await sha256Hex(body), date: 2, sentences: [], stale: [],
      id: randomUUID(), origin: "manual", sourceMessage: null, sourceMemories: [anchor], ...fields };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
    return card;
  }
  async function mask(masked = contact, factScope = scope) {
    const digest = await hostedV1Digest(masked.replace("guide@example.net", "[REDACTED]"));
    const fact = { ...factScope, kind: "text", mode: "exact", origin: "forget", actionId: randomUUID(),
      text: { digests: [digest], maskedSpans: 1 } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    assert.equal((await write(tx => suppressions.writeFact(tx, fact, incarnation))).created, true);
  }
  return { write, archive, memory, anchor, router, put, mask };
}

export async function seedLinkedCard(storage, scope, field = "sentence") {
  const { write, archive, memory, anchor, router, put, mask } = await cardWriter(storage, scope);
  const routed = field === "sentence" || field === "primary" || field === "ancestor";
  const title = field === "title" ? contact : "West dome log";
  const body = routed ? "West dome\n" + " ".repeat(8200) + sentence : field === "body" ? contact : sentence;
  const fields = { origin: field === "body" ? "import" : "manual", sentences: [] };
  const factScope = field === "ancestor" ? { ...scope, namespace: null } : scope;
  let masked = contact;
  if (routed) {
    Object.assign(fields, await router(field === "primary" ? contact : body));
    // Only a fragment of the independent turn appears in the card, beyond page one.
    const turn = field === "primary" ? sentence : sentence + " " + contact;
    let root;
    if (field === "ancestor") {
      root = await archive(turn, randomUUID(), factScope);
      await write(tx => storage.raw.recordLineage(tx, root.key, [root.message]));
    }
    const secondary = await archive(turn, randomUUID(), scope, root?.message.id);
    fields.sentences.push({ source: secondary.source, start: body.indexOf(sentence), end: body.length });
    if (field !== "primary") masked = turn;
  }
  const card = await put(title, body, fields);
  const addReceipt = () => memory("Independent receipt for the shutters.", [
    { ...card.sentences[0].source, role: "user", excerpt: sentence, occurredAtMs: 1 },
  ]);
  return { card, anchor, mask: () => mask(masked, factScope), addReceipt };
}

// Distinct text in the compact excerpt and on the continuation page.
const longBody = part => "West dome " + part + " inspection.\n" + " ".repeat(8200) + "Replace the " + part + ".";
const explicit = ({ id, scope }) => ({ intent: "current", refs: [{ type: "card", scope, id, revision: 1, bodyRevision: 1 }] });

async function pages(fetch, card, ref) {
  const first = await fetch({ ref });
  assert.equal(first.title, card.title);
  assert.equal(first.page.text, card.body.slice(0, 8192));
  const cursor = first.page.nextCursor;
  if (card.body.length > 8192) {
    assert.ok(cursor);
    assert.equal((await fetch({ ref, cursor })).page.text, card.body.slice(8192));
  }
  return cursor;
}

async function visibility({ uow, documentCards }, card, {
  disposition = "visible", source, checked, marked, proofs = ["ref", "page", undefined],
} = {}) {
  const { id, scope } = card;
  for (const linkedCardProof of proofs) {
    const label = (linkedCardProof ?? "ordinary") + " visibility for " + card.title;
    const verdict = await uow.run(scope.owner, { readOnly: true }, async tx => {
      const [input] = await documentCards.visibilityInputs(tx, scope, [{ type: "card", id, namespace: scope.namespace }],
        linkedCardProof && { linkedCardProof });
      if (disposition === "withheld" && linkedCardProof && input === null) return null;
      assert.ok(input, label);
      if (linkedCardProof) assert.deepEqual(input.version, { revision: 1, bodyRevision: 1 });
      if (disposition !== "withheld") assert.equal(input.sourceWithheld, false, label);
      if (source) assert.equal(input.memoryStates.get(source.id)?.status, "suppressed", label);
      if (marked) {
        assert.ok(input.textFacts.some(fact => fact.text.maskedSpans === 1), label);
        assert.equal(typeof input.maskedTextKeys, "function", label);
      }
      return documentCardVisible(input);
    });
    if (verdict === null) continue;
    assert.equal(verdict.visible, disposition === "visible", label);
    if (disposition !== "withheld") assert.equal(verdict.disposition, disposition, label);
    if (source) assert.equal(verdict.reason, "source_memory_not_visible", label);
    if (disposition === "unavailable") assert.equal(verdict.reason, "source_withheld", label);
    checked?.(label);
  }
}

async function served({ storage, read, fetch, readCard }, card, anchor, options) {
  const { assembly, diagnostics, snapshot } = await read();
  const index = diagnostics.items.findIndex(item => item.ref.type === "card" && item.ref.id === card.id);
  assert.ok(index >= 0, card.title + " must be attached");
  assert.equal(diagnostics.items[index].linkedFrom.id, anchor.id);
  const { ref, body } = assembly.items[index];
  assert.equal(body, card.title + "\n" + card.body.split("\n")[0]);
  assert.equal(typeof ref, "string");
  assert.ok(snapshot);
  for (const args of [{ snapshot }, explicit(card)]) {
    const item = (await fetch(args)).items.find(item => item.type === "card" && item.ref.id === card.id);
    assert.equal(item?.title, card.title);
    assert.equal(item.body, card.body);
  }
  const cursor = await pages(fetch, card, ref);
  assert.ok(cursor);
  assert.equal((await readCard(card.id)).card?.body, card.body);
  await visibility(storage, card, options);
  return { ref, cursor, snapshot };
}

function absent(result, card, ref, text = card.body.split("\n").map(line => line.trim())) {
  const output = JSON.stringify(result);
  for (const value of [card.id, card.title, ref, ...text]) {
    assert.ok(!output.includes(value), "context exposed " + value);
  }
  assert.equal(result.assembly.omissions, undefined);
}

async function refused({ storage, read, fetch, readCard }, card, { ref, cursor, snapshot }, { source, checked }) {
  await visibility(storage, card, { disposition: source ? "original-hidden" : "unavailable", source, checked, marked: true });
  const result = await read();
  absent(result, card, ref);
  assert.equal(result.assembly.items.length, 1);
  assert.deepEqual(result.diagnostics.items.map(item => item.ref.type), ["memory"]);
  checked?.("assembly");
  await assert.rejects(fetch({ snapshot }), { code: "snapshot_stale" });
  checked?.("snapshot");
  for (const args of [{ ref }, { ref, cursor }, explicit(card)]) {
    await assert.rejects(fetch(args), { code: "evidence_unavailable" });
    checked?.(args.refs ? "explicit refs" : args.cursor ? "continuation" : "first page");
  }
  assert.deepEqual(await readCard(card.id), { status: "not_found" });
  checked?.("ordinary read");
}

export function linkedCardMaskingCases({ assemblyClock, fixtureCount, formatAssembly }, { servesUnmaskedAfterReceipt }) {
  function reader(storage, scope, session) {
    const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
    const service = createMemoryService({ storage, config: {}, clock: assemblyClock(() => 0),
      model: null, embedder: null, gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
      ...(session && { contextReadLinkedCards: "session" }) });
    const read = () => service.readContext(set, { query: "west dome", types: ["memory", "card"], intent: "current",
      semantic: false, raw: false, representation: "context-compact-v2", includeCardFetchRefs: true });
    const fetch = args => service.fetchEvidence(set, args);
    return { storage, read, fetch, readCard: id => service.readCard(scope, id) };
  }

  async function fixture(ctx, field) {
    const storage = ctx.adapter, scope = ctx.scope(field === "ancestor" ? "project\0" + randomUUID() : null);
    const { card, mask } = await seedLinkedCard(storage, scope, field);
    const { read, fetch } = reader(storage, scope, card.sourceMessage);
    const before = await read();
    const { assembly, snapshot } = before;
    const ref = assembly.items[1]?.ref;
    assert.equal(typeof ref, "string");
    const output = JSON.stringify(before);
    for (const value of [card.id, card.title, ref]) {
      assert.ok(output.includes(value), "missing before masking: " + value);
    }
    assert.equal(output.includes(contact), field === "title" || field === "body");
    assert.ok(snapshot);
    assert.equal((await fetch({ snapshot })).items.find(item => item.type === "card")?.body, card.body);
    const cursor = await pages(fetch, card, ref);
    await mask();
    return { read, fetch, ref, cursor, snapshot, card, scope };
  }

  async function ordinary({ storage, readCard, fetch }, card, visible) {
    const { uow, documentCards } = storage, { scope, id } = card;
    const read = work => uow.run(scope.owner, { readOnly: true }, work);

    const row = await read(tx => documentCards.get(tx, scope, id));
    const rows = await read(tx => documentCards.list(tx, scope));
    if (visible) {
      assert.ok(row, "get must still return the unmasked card");
      assert.equal(row.body, card.body);
      assert.equal(rows.find(item => item.id === id)?.body, card.body);
      assert.equal((await readCard(id)).card?.body, card.body);
      assert.equal((await fetch(explicit(card))).items[0]?.body, card.body);
    } else {
      assert.equal(row, null);
      assert.ok(!rows.some(item => item.id === id));
      assert.deepEqual(await readCard(id), { status: "not_found" });
      await assert.rejects(fetch(explicit(card)), { code: "evidence_unavailable" });
    }
  }

  return [
    {
      id: "linked-card-masking-assembly", title: "a masked second source removes the session attachment and its ref", needs,
      async run(ctx) {
        const { read, fetch, snapshot } = await fixture(ctx, "sentence");
        const { assembly, diagnostics } = await read();
        assert.equal(assembly.items.length, 1, "only the unaffected memory should remain");
        assert.equal(assembly.omissions, undefined);
        assert.ok(diagnostics.items.every(item => item.ref.type === "memory"));
        await assert.rejects(fetch({ snapshot }), { code: "snapshot_stale" });
      },
    },
    ...["first", "continuation"].map(page => ({
      id: "linked-card-masking-" + page, title: page + " page rechecks a masked second source", needs,
      async run(ctx) {
        const { ref, cursor, fetch } = await fixture(ctx, "sentence");
        await assert.rejects(fetch(page === "first" ? { ref } : { ref, cursor }), { code: "evidence_unavailable" });
      },
    })),
    ...["sentence", "ancestor", "primary", "title", "body"].map(field => ({
      id: "linked-card-masking-" + field, title: field + " masking survives both linked proofs and ordinary reads", needs,
      async run(ctx) {
        const { read, fetch, ref, card, scope } = await fixture(ctx, field);
        const { uow, documentCards } = ctx.adapter;
        await visibility(ctx.adapter, card, { disposition: "masked-only" });
        assert.equal(await uow.run(scope.owner, { readOnly: true }, tx => documentCards.get(tx, scope, card.id)), null);
        const result = await read();
        assert.equal(result.assembly.items.length, 1);
        assert.deepEqual(result.diagnostics.items.map(item => item.ref.type), ["memory"]);
        absent(result, card, ref, [contact]);
        await assert.rejects(fetch({ ref }), { code: "evidence_unavailable" });
        await assert.rejects(fetch(explicit(card)), { code: "evidence_unavailable" });
      },
    })),
    ...["sentence", "ancestor"].map(field => ({
      id: "linked-card-masking-receipt-" + field, title: field + " mask survives an independent receipt", needs,
      async run(ctx) {
        const scope = ctx.scope(field === "ancestor" ? "project\0" + randomUUID() : null);
        const { card, anchor, mask, addReceipt } = await seedLinkedCard(ctx.adapter, scope, field);
        const session = reader(ctx.adapter, scope, true);
        const { ref, cursor } = await served(session, card, anchor);
        await ordinary(session, card, true);
        await mask();
        for (const afterReceipt of [false, true]) {
          if (afterReceipt) await addReceipt();
          // After insertion either the mask or a rejected receipt can deny the link.
          await visibility(ctx.adapter, card, { disposition: afterReceipt ? "withheld" : "masked-only" });
          await ordinary(session, card, false);
          const result = await session.read();
          absent(result, card, ref, [contact]);
          assert.equal(result.assembly.items.length, 1);
          assert.deepEqual(result.diagnostics.items.map(item => item.ref.type), ["memory"]);
          for (const args of [{ ref }, { ref, cursor }]) {
            await assert.rejects(session.fetch(args), { code: "evidence_unavailable" });
          }
        }
      },
    })),
    {
      id: "linked-card-masking-receipt-control", title: "unmasked ordinary reads follow the sentence receipt lineage rule", needs,
      async run(ctx) {
        const scope = ctx.scope(null);
        const { card, addReceipt } = await seedLinkedCard(ctx.adapter, scope);
        const session = reader(ctx.adapter, scope, true);
        for (const afterReceipt of [false, true]) {
          if (afterReceipt) await addReceipt();
          const visible = !afterReceipt || servesUnmaskedAfterReceipt;
          await ordinary(session, card, visible);
          await visibility(ctx.adapter, card, { proofs: [undefined], disposition: visible ? "visible" : "withheld" });
        }
      },
    },
    {
      id: "linked-card-masking-memory", title: "a masked source memory revokes session and direct links", needs,
      async run(ctx) {
        const { adapter } = ctx, scope = ctx.scope(null);
        const { memory, anchor, router, put, mask } = await cardWriter(adapter, scope);
        // Only this row matches. It has no Raw turn or receipt that could independently hide either card.
        const text = prepareMemoryText(contact);
        const source = await memory(text);
        const body = longBody("shutter");
        const routed = await put("Shutter notes", body, { ...await router(body), sourceMemories: [source] });
        const manual = await put("Lens notes", longBody("lens"), { sourceMemories: [anchor, source] });
        const session = reader(adapter, scope, true), direct = reader(adapter, scope, false);
        const sourceRef = { intent: "current", refs: [{ type: "memory", scope, ...source }] };
        assert.equal((await direct.fetch(sourceRef)).items[0].text, text);
        const routedRefs = await served(session, routed, anchor);
        const directRefs = await served(direct, manual, anchor);
        await mask();
        await assert.rejects(direct.fetch(sourceRef), { code: "evidence_unavailable" });
        await refused(session, routed, routedRefs, { source });
        await refused(direct, manual, directRefs, { source });
      },
    },
    {
      id: "linked-card-masking-unavailable", title: "a rejected source mask check never releases the card", needs,
      async run(ctx) {
        const { adapter } = ctx, scope = ctx.scope(null);
        const { anchor, router, put, mask } = await cardWriter(adapter, scope);
        const body = longBody("hinge");
        const card = await put("Hinge notes", body, await router(body));
        await mask();
        // Issue the snapshot after the fact write so a generation change cannot explain a refusal.
        const refs = await served(reader(adapter, scope, true), card, anchor, { marked: true });
        const { documentCards } = adapter;
        let failures = 0;
        const failing = { ...adapter, documentCards: { ...documentCards,
          async visibilityInputs(...args) {
            const inputs = await documentCards.visibilityInputs(...args);
            return inputs.map(input => {
              if (input?.card.id !== card.id || typeof input.sourceDisposition !== "function") return input;
              return { ...input, async sourceDisposition() {
                const denial = await input.sourceDisposition();
                if (denial) return denial;
                failures++;
                throw new Error("Source mask check unavailable");
              } };
            });
          },
        } };
        function checked(path) {
          assert.ok(failures > 0, path + " must reach the rejected check");
          failures = 0;
        }
        await refused(reader(failing, scope, true), card, refs, { checked });
      },
    },
    {
      id: "linked-card-masking-control", title: "a second card in the same session stays readable after masking", needs,
      async run(ctx) {
        const { adapter } = ctx, scope = ctx.scope(null);
        const { anchor, router, put, mask } = await cardWriter(adapter, scope);
        const hidden = await put("Mirror notes", longBody("mirror"), await router(contact));
        const body = longBody("filter");
        const clear = await put("Filter notes", body, await router(body));
        const session = reader(adapter, scope, true);
        const before = await served(session, hidden, anchor);
        const prior = await served(session, clear, anchor);
        await mask();
        absent(await session.read(), hidden, before.ref);
        await assert.rejects(session.fetch({ ref: before.ref }), { code: "evidence_unavailable" });
        await served(session, clear, anchor, { marked: true });
        assert.equal((await session.fetch({ ref: prior.ref })).page.text, clear.body.slice(0, 8192));
        assert.equal((await session.fetch({ ref: prior.ref, cursor: prior.cursor })).page.text, clear.body.slice(8192));
      },
    },
  ];
}
