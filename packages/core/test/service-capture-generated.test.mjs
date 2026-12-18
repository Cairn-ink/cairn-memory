import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { factIncarnationBody, keyedExactText } from "../src/index.mjs";
import { CoreError } from "../src/errors.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { CONTAINMENT_THRESHOLD } from "../src/decisions.mjs";
import { fingerprintMemoryPassages, shingleGrams } from "../src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, keyedForgetPassages } from "../src/privacy/legacy-passages.mjs";
import { normalizeForHash, prepareCoreText } from "../src/privacy/text.mjs";
import { passageWithholding, shingleContainmentMatch } from "../src/privacy/withholds.mjs";
import { clock, event, item, openCapture, other, scope, source, turn, vector } from "./helpers/generated-capture.mjs";

const f1 = "The greenhouse ventilation schedule starts at seven each morning.";
const rewrite = "Each morning at seven the greenhouse ventilation schedule starts.";
const related = "Each morning at nine the greenhouse irrigation crew tests the valves.";
const clean = "A notebook records the greenhouse temperature.";
const answer = clean + " " + f1;
const boundary = "abcdefghijklmnopqrstuvw";
const equal = boundary.slice(0, 15) + " stays open.";
const below = boundary.slice(0, 14) + " stays open.";
const sibling = "The blue binder holds spare labels.";
const json = value => normalizeForHash(JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v)
  .replace(/\\[nrt]/gu, " "));
function excludes(value, ...markers) {
  const serialized = json(value);
  for (const marker of markers) assert.equal(serialized.includes(normalizeForHash(marker)), false, "private marker");
}
function contains(value, ...markers) {
  const serialized = json(value);
  for (const marker of markers) assert.ok(serialized.includes(normalizeForHash(marker)), "visible marker");
}
const quantity = (item, measure) => ({ item, measure, kind: "goal", category: "garden", value: 8, unit: "hours",
  group: "work", period: "week", comparator: "at_least" });

async function fixture(t, kind, ledger = false) {
  const { storage, committed, documentCardSessionKey, rotate } = await openCapture(t, kind, undefined, ledger);
  if (ledger) {
    storage.capabilities = { ...storage.capabilities, quantityLedger: true };
    storage.quantityLedger = { async listForMemory() { return []; }, async put(_tx, _scope, rows) { return { inserted: rows.length }; },
      async dropWhere() { return { dropped: 0 }; } };
  }
  const trace = { amendments: [], dispatches: [], calls: [], embeds: [], tokens: [], hooks: [], finish: [], diagnostics: [], cards: [], quantities: [], retries: [] };
  const control = {};
  const record = (port, method, list) => {
    if (!port) return;
    const original = port[method].bind(port);
    t.mock.method(port, method, (tx, key, ...args) => {
      list.push(structuredClone(args));
      return original(tx, key, ...args);
    });
  };
  record(storage.capture, "finish", trace.finish);
  record(storage.capture, "abandon", trace.retries);
  record(storage.documentCards, "put", trace.cards);
  record(storage.documentCards, "amend", trace.amendments);
  record(storage.quantityLedger, "put", trace.quantities);
  const hostWriteHooks = storage.capabilities.hostWriteHooks ? {
    async beforeSave() { return { status: "proceed" }; }, async beforeCorrect() { return { status: "proceed" }; },
    async onSave() {}, async onForget() {}, async onCorrect() {},
    async onCaptureFinish(_tx, context) { trace.hooks.push(structuredClone(context)); },
  } : undefined;
  const deps = {
    storage, clock, documentCardSessionKey, hostWriteHooks, diagnostics: value => trace.diagnostics.push(value),
    config: { documentCards: { enabled: true, amendments: true }, quantityLedger: { enabled: true } },
    gate: { assertOpen(_, phase) {
      if (phase === "dispatch") trace.dispatches.push(phase);
      return control.gate?.(phase);
    } }, tokens: { countTokens: () => 1 },
    model: {
      model: "fixture", contextWindow: 32_768,
      countTokens(text) { trace.tokens.push(text); return control.count?.(text) ?? 1; },
      async call(stage, request) {
        trace.calls.push({ stage, request });
        const response = control.extract(request.input.messages);
        control.returned.push(structuredClone(response));
        return response;
      },
      async detectChanges(request) {
        trace.calls.push({ stage: "detect", request });
        return control.detect?.() ?? { changes: [] };
      },
      async verifyChange(request) {
        trace.calls.push({ stage: "verify", request });
        await control.verify?.();
        return { applies: true, line: "confirmed" };
      },
    },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      trace.embeds.push([...texts]);
      await control.embed?.(texts);
      return texts.map(vector);
    } },
  };
  const service = createMemoryService(deps);
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  async function seed(text = f1, target = scope, defer = false) {
    // Postgres Raw and document cards support only the null namespace.
    let writer = service;
    if (kind === "postgres" && target.namespace !== null) {
      const { raw, sessionLineage, documentCards, hostWriteHookPort, ...namespaced } = storage;
      writer = createMemoryService({ ...deps, hostWriteHooks: undefined, config: {}, storage: { ...namespaced, capabilities: {
        ...storage.capabilities, hostWriteHooks: false, rawArchive: false, documentCards: false, sessionLineage: false,
      } } });
    }
    const saved = await writer.save(target, text, source);
    assert.equal(saved.status, "saved");
    const forget = async () => {
      assert.equal((await writer.forget(target, saved.item.id, source)).status, "forgotten");
      return saved.item.id;
    };
    if (!defer) await forget();
    return { id: saved.item.id, forget };
  }
  async function capture(messages, extract, selection = event, options) {
    for (const values of Object.values(trace)) values.length = 0;
    control.extract = extract;
    control.returned = [];
    assert.equal((await service.enqueueCapture(scope, { ...selection, messages })).status, "accepted");
    const { key } = await read(tx => storage.capture.load(tx, { ...selection, scope }));
    const result = await service.runCapture(scope, selection, options);
    assert.equal(result.status, "done", JSON.stringify(result));
    const counts = [trace.calls.length, trace.embeds.length];
    const replay = await service.runCapture(scope, selection, options);
    assert.deepEqual(replay, options?.document ? { status: "duplicate" } : result);
    assert.deepEqual([trace.calls.length, trace.embeds.length], counts);
    assert.deepEqual(await read(tx => storage.capture.deniedModelPositions(tx, key, messages)), []);
    assert.equal(trace.finish.length, 1);
    assert.equal(trace.retries.length, 0);
    if (hostWriteHooks) assert.equal(trace.hooks.length, 1);
    return { result, replay, committed: await committed(), trace };
  }
  return { service, storage, control, seed, capture, trace, read, rotate };
}

async function checkOverlap(f, reference, output, shared, total, expected) {
  const [{ fact }] = await f.read(async tx => (await f.storage.suppressions.snapshot(tx, scope, {})).passages);
  assert.equal(fact.mode, "full");
  const key = await f.storage.keys.userKey(scope.owner);
  const passages = await fingerprintMemoryPassages(output, prepareCoreText(output), key);
  const grams = shingleGrams(normalizeForHash(reference));
  const candidate = shingleGrams(normalizeForHash(output));
  assert.equal(grams.size, total);
  assert.equal([...grams].filter(gram => candidate.has(gram)).length, shared);
  assert.equal(fact.text.shingles.length, total);
  assert.equal(CONTAINMENT_THRESHOLD, 0.60);
  assert.equal(shingleContainmentMatch(passages[0], fact.text, CONTAINMENT_THRESHOLD, true), expected);
  assert.equal(passageWithholding(passages, [fact]), expected);
  if (reference !== output) {
    assert.equal(forgetPassageMatcher(scope, [fact])?.(output) ?? false, false);
    assert.equal(passageWithholding(passages, [{ ...fact, mode: "exact" }]), false);
    assert.ok(passages.every(p => p.digests.every(d => !fact.text.digests.some(r => d.value === r.value))));
  }
}

const stores = ["memory", "sqlite", "keyed memory", ...(process.env.CORE_PG_TEST_URL ? ["postgres"] : [])];
for (const kind of stores) {
  const keyed = kind === "keyed memory" || kind === "postgres";
  const cell = (label, run) => test(kind + " generated " + label, async t => run(await fixture(t, kind)));
  for (const [label, output, target, visible, reference = f1, overlap] of [
    ["verbatim", answer, scope, false],
    ["normalized", clean + "\nＴＨＥ   GREENHOUSE\tVENTILATION SCHEDULE STARTS AT SEVEN EACH MORNING.", scope, false],
    ["no forget", answer, null, true],
    ["other owner", answer, other, true],
    ["other namespace", answer, { ...scope, namespace: "other" }, true],
    ...(keyed ? [
      ["whole", f1, scope, false, f1, [62, 62]],
      ["rewrite", rewrite, scope, false, f1, [55, 62]],
      ["same subject", related, scope, true, f1, [25, 62]],
      ["threshold equality", equal, scope, false, boundary, [12, 20]],
      ["below threshold", below, scope, true, boundary, [11, 20]],
    ] : []),
  ]) {
    cell(label, async f => {
      const saved = target && await f.seed(reference, target);
      if (target === scope) {
        const snapshot = await f.read(tx => f.storage.suppressions.snapshot(tx, scope, {}));
        assert.equal(snapshot.passages.length, 1);
        assert.equal(snapshot.passages[0].fact.mode, keyed ? "full" : "exact");
      }
      if (overlap) await checkOverlap(f, reference, output, ...overlap, !visible);
      const response = { items: [item(output)], ...(f.storage.quantityLedger && { quantities: [quantity(0, "garden target")] }) };
      const delivered = await f.capture([turn(clean)], () => response);
      const { trace, result, committed } = delivered;
      assert.deepEqual(trace.calls.map(({ stage, request }) => [stage, request.input.messages]),
        [["extract", [{ index: 0, role: "user", content: clean }]]]);
      excludes(trace.calls, reference, output);
      assert.deepEqual(f.control.returned, [response]);
      if (saved) excludes(delivered, saved.id);
      const [items] = trace.finish[0];
      if (visible) {
        assert.equal(result.result.memories.length, 1);
        const [{ id }] = result.result.memories;
        contains(committed, id, output);
        contains(items, output, "clean-source");
        assert.deepEqual(trace.embeds, [[normalizeForHash(output)]]);
        assert.deepEqual(items[0].embedding.vector, vector(normalizeForHash(output)));
        if (trace.hooks.length) contains(trace.hooks, id);
        if (f.storage.quantityLedger) contains(committed.quantities, id, "garden target");
      } else {
        excludes(delivered, reference, output, "garden target");
        assert.deepEqual(trace.embeds, []);
        assert.deepEqual(items, []);
        assert.deepEqual(result.result.memories, []);
        assert.equal(committed.rows.length, 0);
        assert.deepEqual(trace.quantities, []);
        assert.deepEqual(trace.diagnostics, [{ version: 1, stage: "extract", layer: "core_finish", reason: "candidate_withheld" }]);
        assert.equal(trace.dispatches.length, 1, "preflight rejected before the embedding gate");
      }
    });
  }
  cell("mixed siblings", async f => {
    const { id } = await f.seed();
    const quantities = [quantity(0, "blocked goal"), quantity(1, "binder goal")];
    const delivered = await f.capture([turn(clean), turn("A second inventory exists.", "sibling-source")],
      () => ({ items: [item(answer), item(sibling, 1)], ...(f.storage.quantityLedger && { quantities }) }));
    excludes(delivered, id, f1, "blocked goal");
    const { trace, committed, result } = delivered;
    assert.deepEqual(trace.embeds, [[normalizeForHash(sibling)]]);
    const [[items]] = trace.finish;
    assert.deepEqual(items.map(i => i.receipts.map(r => r.messageId)), [["sibling-source"]]);
    assert.deepEqual(items[0].embedding.vector, vector(normalizeForHash(sibling)));
    contains(committed, sibling, result.result.memories[0].id);
    if (f.storage.quantityLedger) contains(committed.quantities, "binder goal", "sibling-source");
  });
}

for (const kind of stores) {
  for (const point of ["dispatch", "between batches", "before finish"]) {
    test(kind + " generated forget " + point, async t => {
      const f = await fixture(t, kind);
      const { id, forget } = await f.seed(f1, scope, true);
      const multiple = point === "between batches";
      const messages = multiple ? Array.from({ length: 7 }, (_, i) => turn("Inventory page " + i + ".", "page-" + i)) : [turn(clean)];
      // Force seven real extraction requests with five distinct results each.
      if (multiple) f.control.count = text => JSON.parse(text).input.messages.length > 1 ? 7000 : 1;
      let committed = false;
      const commit = async () => { await forget(); committed = true; };
      let dispatches = 0;
      f.control.gate = async phase => {
        if (phase !== "dispatch") return;
        dispatches++;
        if ((multiple && dispatches === 3) || (point === "dispatch" && dispatches === 2)) await commit();
      };
      if (point === "before finish") f.control.embed = commit;
      const outputs = multiple ? Array.from({ length: 35 }, (_, i) => i === 32 ? answer : "Archive entry " + i + ".") : [answer];
      let offset = 0;
      const delivered = await f.capture(messages, () => {
        const items = outputs.slice(offset, offset + 5).map(text => item(text));
        offset += items.length;
        return { items };
      });
      assert.equal(committed, true);
      assert.equal(f.trace.calls.length, messages.length);
      const survivors = outputs.filter(text => text !== answer);
      const [[items]] = f.trace.finish;
      assert.deepEqual(items.map(i => i.content), survivors);
      const { embeds, ...after } = f.trace;
      excludes({ ...delivered, trace: after }, f1, id);
      if (point === "before finish") assert.deepEqual(embeds, [[normalizeForHash(answer)]]);
      else excludes(embeds, f1);
      if (multiple) {
        assert.deepEqual(embeds.map(batch => batch.length), [32, 2]);
        assert.deepEqual(embeds.flat(), survivors.map(normalizeForHash));
        assert.deepEqual(items.at(-1).embedding.vector, vector(normalizeForHash(outputs.at(-1))));
        assert.equal(items.at(-1).receipts[0].messageId, "page-6");
        contains(delivered.committed, outputs.at(-1));
      } else if (point === "dispatch") assert.deepEqual(embeds, []);
    });
  }
}

for (const forget of [true, false]) {
  test("memory generated verification " + (forget ? "withheld" : "visible"), async t => {
    const f = await fixture(t, "memory");
    const id = forget && (await f.seed()).id;
    const document = turn("Remember this equipment plan. " + "The hatch opens in the afternoon. ".repeat(8), "document");
    const first = await f.capture([document], () => ({ items: [item(answer)] }), event, { document: true });
    const [{ id: cardId }] = first.result.result.cards;
    contains(first.trace.cards, cardId, "equipment plan");
    if (forget) excludes(first, id, f1);
    const selection = { ...event, sessionId: "subsequent", eventId: "update" };
    f.control.detect = () => ({ changes: [{ card_id: cardId, quote: clean, new_value: answer }] });
    const update = await f.capture([turn(clean)], () => ({ items: [] }), selection);
    assert.deepEqual(update.trace.calls.map(c => c.stage), forget ? ["extract", "detect"] : ["extract", "detect", "verify"]);
    if (forget) excludes(update, id, f1);
    else contains(update.trace.calls.at(-1), f1, clean);
  });
}

for (const kind of ["memory", "sqlite"]) {
  test(kind + " generated retry sends only the sibling", async t => {
    const f = await fixture(t, kind);
    const { id } = await f.seed();
    const { trace, control, service } = f;
    trace.embeds.length = 0;
    control.returned = [];
    control.extract = () => ({ items: [item(answer), item(sibling)] });
    control.embed = () => { throw new CoreError("embedding_failed"); };
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [turn(clean)] })).status, "accepted");
    const failure = await service.runCapture(scope, event);
    assert.deepEqual(failure, { status: "failed", code: "embedding_failed" });
    assert.equal(trace.retries.length, 1);
    assert.equal(trace.retries[0][0].retryable, true);
    control.embed = undefined;
    const success = await service.runCapture(scope, event);
    assert.equal(success.status, "done");
    excludes({ trace, failure, success }, id, f1);
    assert.deepEqual(trace.embeds, [[normalizeForHash(sibling)], [normalizeForHash(sibling)]]);
    assert.deepEqual(trace.calls.map(c => c.request.input.messages[0].content), [clean, clean]);
    contains(trace.finish, sibling, "clean-source");
    assert.equal(success.result.memories.length, 1);
  });
}

for (const unavailable of [false, true]) {
  test("keyed memory generated retained signer " + (unavailable ? "unavailable" : "comparable"), async t => {
    const f = await fixture(t, "keyed memory");
    const { id } = await f.seed();
    await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
    const [signer] = await f.storage.keys.retainedDigesters(scope.owner);
    const output = unavailable ? "Wind speed is recorded daily." : rewrite;
    const retained = { ...signer, async mac(text) {
      if (unavailable && text === "wind") throw new Error("fixture unavailable");
      return signer.mac(text);
    } };
    t.mock.method(f.storage.keys, "retainedDigesters", async () => [retained]);
    const [{ fact }] = await f.read(async tx => (await f.storage.suppressions.snapshot(tx, scope, {})).passages);
    const key = await f.storage.keys.userKey(scope.owner);
    assert.notEqual(key.id, fact.text.keyId);
    const passages = await fingerprintMemoryPassages(output, output, key, undefined, [retained]);
    assert.equal(passageWithholding(passages, [fact]), unavailable ? "ineligible" : true);
    const delivered = await f.capture([turn(clean)], () => ({ items: [item(output), item(related)] }));
    excludes(delivered, id, output, f1, "fixture unavailable");
    assert.deepEqual(f.trace.embeds, [[normalizeForHash(related)]]);
    contains(delivered.committed, related, delivered.result.result.memories[0].id);
  });
}

async function writeExact(f) {
  const signer = await f.storage.keys.userKey(scope.owner);
  const text = await keyedExactText(f1, signer);
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "exact-capture", mode: "exact", text };
  await f.storage.uow.run(scope.owner, { pauseLock: true }, tx =>
    f.storage.suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact))));
  const [{ fact: stored }] = await f.read(async tx => (await f.storage.suppressions.snapshot(tx, scope, {})).passages);
  assert.equal(stored.mode, "exact");
  assert.deepEqual(stored.text.digests.map(d => [d.alg, d.pipeline]), [["hmac", "core"]]);
  const match = keyedForgetPassages(scope, [stored], "");
  assert.equal(await match(answer, [signer]), true);
  assert.equal(await match(clean, [signer]), false);
  return { signer, stored };
}

const marked = "A bronze sundial [REDACTED]";
const plain = "A bronze sundial spins.";
async function followUp(f, values) {
  const document = turn("Remember this equipment plan. " + "The hatch opens in the afternoon. ".repeat(8), "document");
  const first = await f.capture([document], () => ({ items: [item("Equipment plan.")] }), event, { document: true });
  const [{ id: card_id }] = first.result.result.cards;
  const quotes = [clean, "The west window is open."];
  f.control.detect = () => ({ changes: values.map((new_value, i) => ({ card_id, quote: quotes[i], new_value })) });
  return f.capture([turn(quotes[0]), turn(quotes[1], "quote-2")], () => ({ items: [] }),
    { ...event, sessionId: "subsequent", eventId: "update" });
}

for (const kind of stores.filter(kind => kind === "keyed memory" || kind === "postgres")) {
  for (const point of ["preflight", "dispatch", "finish", "work limit"]) {
    test(kind + " generated exact HMAC " + point, async t => {
      const f = await fixture(t, kind);
      let written = false;
      const commit = async () => { await writeExact(f); written = true; };
      if (point === "dispatch") f.control.gate = async phase => {
        if (phase === "dispatch" && f.trace.dispatches.length === 2) await commit();
      };
      else if (point === "finish") f.control.embed = commit;
      else await commit();
      const output = point === "work limit" ? Array.from({ length: 65 }, (_, i) => "S" + i + ".").join(" ") : answer;
      const delivered = await f.capture([turn(clean)], () => ({ items: [item(output), item(sibling)] }));
      assert.ok(written);
      const { embeds, ...rest } = f.trace;
      assert.deepEqual(embeds, [[...(point === "finish" ? [normalizeForHash(output)] : []), normalizeForHash(sibling)]]);
      excludes({ ...delivered, trace: rest }, f1, output);
      assert.equal(delivered.result.result.memories.length, 1);
      contains(delivered.committed, sibling, delivered.result.result.memories[0].id);
    });
  }
  test(kind + " generated exact HMAC amendment", async t => {
    const f = await fixture(t, kind);
    await writeExact(f);
    const delivered = await followUp(f, [answer, sibling]);
    excludes(delivered, f1);
    contains(f.trace.amendments, sibling);
    contains(delivered.committed.amendments ?? delivered.committed.cards, sibling);
  });
}

class LocalRetainedDigester {
  alg = "hmac";
  label = "core";
  attempts = 0;

  constructor(key) {
    this.keyId = key.id;
    Object.defineProperty(this, "signingKey", { value: key.signingKey });
  }

  async mac(text) {
    if (text === normalizeForHash(f1)) {
      this.attempts++;
      if (this.fail) throw new Error("synthetic signing error");
    }
    const bytes = await crypto.subtle.sign("HMAC", this.signingKey, new TextEncoder().encode(text));
    return Buffer.from(bytes).toString("hex");
  }
}

for (const kind of stores.filter(kind => kind === "keyed memory" || kind === "postgres")) {
  for (const fail of [false, true]) {
    test(kind + " generated local retained class " + (fail ? "throws" : "matches"), async t => {
      const f = await fixture(t, kind);
      const { signer, stored } = await writeExact(f);
      if (f.rotate) await f.rotate();
      else await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
      assert.notEqual((await f.storage.keys.userKey(scope.owner)).id, signer.id);
      const retained = new LocalRetainedDigester(signer);
      assert.equal(await retained.mac(normalizeForHash(f1)), stored.text.digests[0].value);
      retained.attempts = 0;
      retained.fail = fail;
      f.storage.keys.retainedDigesters = async () => [retained];
      const delivered = await f.capture([turn(clean)], () => ({ items: [item(answer), item(sibling)] }));
      const boundaries = [f.trace.embeds, f.trace.finish, delivered.committed.rows];
      assert.deepEqual(boundaries.map(value => json(value).includes(normalizeForHash(f1))), [false, false, false]);
      assert.ok(retained.attempts > 0);
      assert.deepEqual(f.trace.embeds, [[normalizeForHash(sibling)]]);
      assert.deepEqual(f.trace.finish[0][0].map(entry => entry.content), [sibling]);
      assert.equal(delivered.committed.rows.length, 1);
      contains(delivered.committed.rows, sibling);
      excludes(delivered, "synthetic signing error");
      // The shared matcher also serves generated document text.
      const match = keyedForgetPassages(scope, [stored], "", [retained]);
      assert.equal(await match(answer, []), fail ? "unavailable" : true);
      assert.equal(await keyedForgetPassages(scope, [stored], "", [])(answer, []), "unavailable");
    });
  }
}

test("generated retained sentence evidence unavailable when a forget arrives during embedding", async t => {
  const f = await fixture(t, "keyed memory");
  const key = await f.storage.keys.userKey(scope.owner);
  // The late fact is unrelated. Re-signing after recovery would incorrectly
  // allow the candidate whose evidence was incomplete at preparation.
  const text = await keyedExactText(related, key);
  const fact = { ...scope, kind: "text", origin: "forget", actionId: "late-exact", mode: "exact", text };
  await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
  const retained = new LocalRetainedDigester(key);
  retained.fail = true;
  t.mock.method(f.storage.keys, "retainedDigesters", async () => [retained]);
  f.control.embed = async () => {
    assert.ok(retained.attempts > 0);
    retained.fail = false;
    await f.storage.uow.run(scope.owner, { pauseLock: true }, tx =>
      f.storage.suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact))));
  };
  const delivered = await f.capture([turn(clean)], () => ({ items: [item(answer), item(sibling)] }));
  assert.deepEqual(f.trace.embeds, [[normalizeForHash(answer), normalizeForHash(sibling)]]);
  excludes([f.trace.finish, delivered.committed.rows], f1);
  contains(delivered.committed.rows, sibling);
});

for (const withMask of [false, true]) {
  test("generated retained sentence signing stays outside capture transactions" +
    (withMask ? " with a masked fact" : ""), async t => {
    const f = await fixture(t, "keyed memory");
    await writeExact(f);
    if (withMask) await f.seed(marked);
    await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
    const { keys, uow, capture } = f.storage;
    const [signer] = await keys.retainedDigesters(scope.owner);
    const current = new AsyncLocalStorage();
    const writes = new Set();
    const run = uow.run.bind(uow);
    t.mock.method(uow, "run", (owner, options, work, ...args) => run(owner, options, tx => {
      if (options.pauseLock) writes.add(tx);
      return current.run(tx, () => work(tx));
    }, ...args));
    const calls = [];
    t.mock.method(keys, "retainedDigesters", async () => [{ ...signer, async mac(text) {
      calls.push({ tx: current.getStore(), text });
      return signer.mac(text);
    } }]);
    const output = sibling + " The labels are sorted by color.";
    const delivered = await f.capture([turn(clean)], () => ({ items: [item(output)] }));
    contains(delivered.committed.rows, output);
    const finish = capture.finish.mock.calls[0].arguments[0];
    assert.ok(writes.has(finish));
    const sentence = calls.filter(call => call.text === normalizeForHash(sibling));
    assert.ok(sentence.length > 0);
    assert.deepEqual([sentence.filter(c => c.tx === finish).length, calls.filter(c => writes.has(c.tx)).length,
      calls.filter(c => c.tx !== undefined).length], [0, 0, 0]);
  });
}

for (const failure of [false, true]) {
  test("generated retained exact HMAC " + (failure ? "signing error" : "match"), async t => {
    const f = await fixture(t, "keyed memory");
    await writeExact(f);
    await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
    const [signer] = await f.storage.keys.retainedDigesters(scope.owner);
    let attempted = false;
    t.mock.method(f.storage.keys, "retainedDigesters", async () => [{ ...signer, async mac(text) {
      if (text === normalizeForHash(f1)) {
        attempted = true;
        if (failure) throw new Error("synthetic signing error");
      }
      return signer.mac(text);
    } }]);
    const delivered = await f.capture([turn(clean)], () => ({ items: [item(answer), item(sibling)] }));
    excludes(delivered, f1, "synthetic signing error");
    assert.ok(attempted);
    assert.deepEqual(f.trace.embeds, [[normalizeForHash(sibling)]]);
  });
}

for (const kind of ["memory", "keyed memory"]) {
  test(kind + " generated refresh before sizing second verify", async t => {
    const f = await fixture(t, kind);
    const { forget } = await f.seed(f1, scope, true);
    let committed = false;
    const counts = [];
    f.control.verify = async () => { await forget(); committed = true; };
    f.control.count = text => { if (committed) counts.push(text); return 1; };
    const delivered = await followUp(f, [sibling, answer]);
    assert.ok(committed);
    excludes(counts, f1);
    assert.deepEqual(f.trace.calls.map(c => c.stage), ["extract", "detect", "verify"]);
    contains(f.trace.calls.at(-1), sibling);
    contains(delivered.committed.cards, sibling);
    excludes([f.trace.calls, f.trace.amendments, delivered.committed.cards], f1);
  });
}

for (const forget of [true, false]) {
  test("generated plain amendment " + (forget ? "masked forget" : "visible"), async t => {
    const f = await fixture(t, "keyed memory");
    if (forget) await f.seed(marked);
    const delivered = await followUp(f, [plain, sibling]);
    contains(f.trace.amendments, sibling);
    contains(delivered.committed.cards, sibling);
    if (forget) excludes(delivered, plain);
    else for (const payload of [f.trace.tokens, f.trace.calls, f.trace.amendments, delivered.committed.cards]) contains(payload, plain);
  });

  test("generated plain quantity " + (forget ? "masked forget" : "visible"), async t => {
    const f = await fixture(t, "keyed memory", true);
    if (forget) await f.seed(marked);
    const delivered = await f.capture([turn(clean)], () => ({
      items: [item(sibling)], quantities: [quantity(0, plain), quantity(0, "binder goal")],
    }));
    contains(f.trace.quantities, "binder goal", delivered.result.result.memories[0].id);
    if (forget) excludes(delivered, plain);
    else contains(f.trace.quantities, plain);
  });
}

test("generated retained signer fails only on a mask interior", async t => {
  const f = await fixture(t, "keyed memory");
  await f.seed(marked);
  await f.storage.harness.setFingerprintSecret("rotated synthetic fixture");
  const [signer] = await f.storage.keys.retainedDigesters(scope.owner);
  let failures = 0;
  t.mock.method(f.storage.keys, "retainedDigesters", async () => [{ ...signer, async mac(text) {
    if (text === "[red") { failures++; throw new Error("interior unavailable"); }
    return signer.mac(text);
  } }]);
  const delivered = await f.capture([turn(clean)], () => ({ items: [item(plain)] }));
  assert.ok(failures > 0);
  assert.deepEqual(f.trace.calls.map(c => c.stage), ["extract"]);
  excludes(delivered, plain, "interior unavailable");
  assert.deepEqual(f.trace.embeds, []);
  assert.deepEqual(f.trace.finish[0][0], []);
  assert.deepEqual(delivered.committed.rows, []);
});

test("generated detector reads one full snapshot per transaction", async t => {
  const f = await fixture(t, "keyed memory");
  await f.seed();
  const reads = new Map();
  const snapshot = f.storage.suppressions.snapshot.bind(f.storage.suppressions);
  t.mock.method(f.storage.suppressions, "snapshot", (tx, scope, query) => {
    if (f.trace.calls.some(c => c.stage === "detect") && !Object.keys(query).length) {
      reads.set(tx, (reads.get(tx) ?? 0) + 1);
    }
    return snapshot(tx, scope, query);
  });
  const delivered = await followUp(f, [answer, f1]);
  assert.deepEqual(f.trace.calls.map(c => c.stage), ["extract", "detect"]);
  excludes(delivered, f1);
  assert.equal(Math.max(...reads.values()), 1);
});
