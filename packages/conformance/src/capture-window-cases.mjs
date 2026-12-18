import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { message, extract, plan, correction, update } from "./capture-documents-support.mjs";
import { check, equal, caught } from "./support.mjs";

/** @import { CaptureMessage, StorageAdapter, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
export const windowCases = ["a1", "a1-full", "a2", "a3", "a4", "a5-archive", "a5-failure", "a6", "a7", "a8", "a8-document", "a9", "a10",
  "a11", "e1", "e2", "e3", "e3-final", "e4", "e5", "e6"];
const session = { client: "capture", sessionId: "session" };
const author = /** @type {const} */ ({ kind: "mcp", client: null, sessionId: null });
const fact = "Every automobile must stop before entering tunnels.";
const extra = "Glaciers carved deep valleys near frozen lakes.";
const memory = "The glasshouse uses a thermometer.";
const twin = "Orchards need pollinating insects.";
const hidden = message("unlisted", "Remember this Saffron notebook. " + fact + " " + extra + " A brass gauge measures humidity.".repeat(5));
const other = message("other", "Apple trees produce fruit in summer.");
const page = { cursor: null, limit: 20 };
const failed = { status: "failed", code: "capture_explicit_only" };

/** @param {string} name
 * @param {{storage: StorageAdapter<StoredDocumentCardRecord>, owner: string, toggle?: (on: boolean) => Promise<void>,
 *   sessionKey?: (client: string, sessionId: string) => string, install?: () => Promise<void>, sql?: () => number, denied?: () => Promise<boolean>}} fixture */
export async function checkWindow(name, { storage: base, owner, toggle, install, sql, denied, sessionKey }) {
  const scope = { owner, namespace: null };
  const event = { ...session, eventId: "batch", sessionId: name === "e4" ? "mcp-save:example" : session.sessionId };
  let claims = 0, transactions = 0, detections = 0, finishes = 0;
  let cardId = "", switched = false, forgetText = "";
  /** @type {Tx | undefined} */
  let lease;
  /** @type {Tx | undefined} */
  let abandoned;
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const embeddings = [];
  /** @type {string[]} */
  const archived = [];
  const { capture, pause, uow, suppressions, raw, documentCards } = base;
  const { load, deniedModelPositions } = capture;
  check(raw && documentCards && load && deniedModelPositions, "capture fixture");
  /** @param {boolean} on */
  async function set(on) {
    if (toggle) await toggle(on);
    else switched = on;
  }
  /** @type {StorageAdapter<StoredDocumentCardRecord>} */
  const storage = {
    ...base,
    uow: { run(...args) { transactions++; return uow.run(...args); } },
    pause: { ...pause, async get(...args) {
      const state = await pause.get(...args);
      return switched ? { ...state, explicitOnly: true } : state;
    } },
    capture: { ...capture,
      async claim(...args) { claims++; lease = args[0]; return capture.claim(...args); },
      async abandon(...args) { abandoned = args[0]; return capture.abandon(...args); },
      async finish(...args) { finishes++; return capture.finish(...args); },
      async deniedModelPositions(...args) {
        if (name === "a5-archive") return args[2].map((_, index) => index);
        return deniedModelPositions(...args);
      },
    },
    raw: { ...raw, async archive(...args) {
      archived.push(...args[2].map(m => m.id));
      return raw.archive(...args);
    } },
    suppressions: { ...suppressions, async writeFact(...args) {
      forgetText = args[3]?.forgetText ?? "";
      return suppressions.writeFact(...args);
    } },
  };
  const clock = assemblyClock();
  const noModel = name === "a6" || name === "a8-document";
  const service = createMemoryService({
    storage, clock, config: { documentCards: { enabled: true, amendments: name === "a7" },
      ...(name === "a5-failure" && { rawCapture: { onModelFailure: true } }) },
    documentCardSessionKey: ({ client, sessionId }) => sessionKey?.(client, sessionId) ?? sessionId,
    tokens: { countTokens: () => 1 },
    gate: { async assertOpen(_, stage) { if (stage === "pre-send" && name === "e2") await set(true); } },
    model: noModel ? null : {
      model: "fixture", countTokens: () => 1, contextWindow: 32768,
      async call(_, request) {
        calls.push(JSON.stringify(request));
        if (name === "a5-failure") throw new Error("provider unavailable");
        if (name === "e3") await set(true);
        const { messages } = /** @type {{messages: {content: string, index: number}[]}} */ (request.input);
        return { items: messages.flatMap(({ content, index }) => {
          if (content.includes("Saffron")) return [extract(memory, [index])];
          if (content.includes("Apple trees")) return [extract(twin, [index])];
          return [];
        }) };
      },
      async detectChanges() { detections++; return { changes: [{ card_id: cardId, quote: update, new_value: update }] }; },
      async verifyChange() { return { applies: true, line: update }; },
    },
    embedder: noModel ? null : { dimensions: 1536, model: "fixture", async embed(texts) {
      embeddings.push(...texts);
      if (name === "e3-final" && texts.some(t => t.includes("maintenance"))) await set(true);
      return texts.map(text => {
        const vector = new Float32Array(1536);
        vector[text.includes("Orchards") ? 1 : text.includes("automobile") ? 2 : 0] = 1;
        return vector;
      });
    } },
  });
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const read = fn => uow.run(owner, { readOnly: true, pauseLock: true }, fn);
  const cards = () => read(tx => documentCards.list(tx, scope));
  const rows = async () => (await service.listRawMessages(scope, page)).items;
  const recent = async () => (await service.recent(scope, page)).items;
  /** @param {CaptureMessage[]} messages @param {typeof event} [key] */
  async function enqueue(messages, key = event) {
    equal((await service.enqueueCapture(scope, { ...key, messages })).status, "accepted", "admission");
  }
  /** @param {readonly string[] | undefined} ids @param {typeof event} [key] */
  const run = (ids, key = event) => service.runCapture(scope, key, ids === undefined ? undefined :
    { archiveMessageIds: ids, document: noModel });
  async function forget() {
    const saved = await service.save(scope, fact, author, "fact");
    check(saved.status === "saved", "seed forget");
    equal((await service.forget(scope, saved.item.id, author)).status, "forgotten", "forget");
  }
  if (name === "e5") {
    const state = () => read(tx => pause.get(tx, owner));
    const initial = await state();
    equal(await service.setPause(owner, true), { paused: true, generation: 1 }, "public pause");
    const existing = await state();
    await install?.();
    equal(initial.explicitOnly, undefined, "native default");
    equal(existing.explicitOnly, undefined, "existing row before column");
    if (install && toggle) {
      equal((await state()).explicitOnly, undefined, "column default");
      await toggle(true);
      equal((await state()).explicitOnly, true, "column enabled");
    }
    equal(await service.setPause(owner, false), { paused: false, generation: 1 }, "public resume");
    equal(await service.pauseState(owner), { paused: false, generation: 1 }, "public read");
    const change = await uow.run(owner, { pauseLock: true }, tx => pause.set(tx, owner, true));
    equal(change.explicitOnly, toggle ? true : undefined, "pause write preserves setting");
    return;
  }
  await install?.();
  if (name === "e1" || name === "e4") await set(true);
  if (name === "a7") {
    // A matching prior Raw row makes the correction eligible even for a receipt recheck.
    const prior = { ...event, eventId: "prior" };
    await enqueue([correction], prior);
    equal((await run(undefined, prior)).status, "done", "safe prior Raw");
    const first = { ...event, sessionId: "before", eventId: "before" };
    await enqueue([plan], first);
    equal((await run(undefined, first)).status, "done", "original");
    cardId = (await cards())[0].id;
    await enqueue([correction]);
    equal((await run([])).status, "done", "unlisted update");
    equal(detections, 0, "no detection");
    equal((await cards())[0].amendments.length, 0, "no change");
    const next = { ...event, eventId: "next" };
    await enqueue([correction], next);
    equal((await run([correction.id], next)).status, "done", "listed update");
    equal((await cards())[0].amendments.map(a => a.quote), [update], "positive update");
    return;
  }
  if (name.startsWith("a8")) {
    const first = { ...event, eventId: "before" };
    await enqueue([message(hidden.id, "A preserved original.")], first);
    equal((await run(undefined, first)).status, "done", "winner");
    archived.length = 0;
  }
  if (name === "a9" || name === "a10") await forget();
  const start = performance.now(), before = sql?.() ?? 0;
  const second = name === "a9" ? message(hidden.id, fact) :
    name === "a8-document" ? message(hidden.id, "A preserved original.") : hidden;
  await enqueue(name === "a11" ? [plan, hidden, other] : [plan, second]);
  if (name === "a4") {
    for (const ids of [["unknown-secret"], [hidden.id, hidden.id], [1], Array.from({ length: 25 }, (_, i) => String(i)),
      Array(1), null, "secret"]) {
      transactions = 0;
      const error = await caught(() => run(/** @type {string[]} */ (ids)));
      check(error instanceof Error && "code" in error && error.code === "invalid_input" &&
        error.message === "invalid_input" && !JSON.stringify(error).includes("secret"), "code-only invalid input");
      equal(claims, 0, "no claim");
      equal(transactions > 0, Array.isArray(ids) && ids[0] === "unknown-secret", "validation phase");
    }
    const ids = [plan.id];
    const pending = run(ids);
    ids.push(hidden.id);
    equal((await pending).status, "done", "recover");
    equal(archived, [plan.id], "snapshot");
    return;
  }
  if (name === "a9" || name === "a10") {
    const admission = await read(tx => load(tx, { scope, ...event }));
    check(admission, "admitted");
    const veto = await read(tx => deniedModelPositions(tx, admission.key, [message(hidden.id, "Innocent copy.")]));
    equal(veto, [0], "durable address denial before claim");
    if (denied) check(await denied(), "physical denial");
    calls.length = embeddings.length = 0;
  }
  const ids = name.startsWith("e") || name === "a1" ? undefined : name === "a1-full" ? [hidden.id, plan.id] : name === "a3" ? [] :
    name === "a9" ? [hidden.id, plan.id] : [plan.id];
  const result = await run(ids);
  if (sql && ["a1", "a1-full", "a2"].includes(name)) console.log("COST", name, sql() - before, performance.now() - start);
  if (["e1", "e2", "e3", "e3-final"].includes(name)) {
    equal(result, failed, "explicit refusal");
    if (name === "e1") check(lease && lease === abandoned, "atomic claim and abandonment");
    equal(calls.length, name.startsWith("e3") ? 1 : 0, "model dispatch");
    if (name !== "e3-final") equal(embeddings, [], "no embeddings");
    await set(false);
    equal(await service.captureStatus(scope, event.eventId), failed, "terminal ledger");
    equal(await run(undefined), failed, "replay failure");
    equal([claims, finishes], [1, 0], "no second claim or finish");
    equal([await rows(), await recent(), await cards()], [[], [], []], "no writes");
    return;
  }
  equal(result.status, "done", "finish " + JSON.stringify(result));
  const full = ids === undefined || name === "a1-full";
  const expected = full ? [plan.id, hidden.id] : name === "a3" ? [] : [plan.id];
  equal(archived, expected, "archive input " + JSON.stringify(archived));
  const rawRows = await rows();
  equal(rawRows.map(m => m.messageId).sort(), (name.startsWith("a8") ? [...expected, hidden.id] : expected).sort(), "Raw");
  const docs = await cards();
  if (name.startsWith("a5") || name === "a6") {
    equal(calls.length, name === "a5-failure" ? 1 : 0, "model calls");
    if (name === "a5-failure") equal(result.code, "extraction_failed", "fallback");
    equal(docs.map(c => c.sourceMessage?.messageId), name === "a6" ? [plan.id] : [], "documents");
    return;
  }
  if (name.startsWith("a8")) equal(rawRows.find(r => r.messageId === hidden.id)?.content, "A preserved original.", "winner intact");
  if (!full) {
    equal(docs.map(c => c.sourceMessage?.messageId), expected, "only listed cards");
    check(!/Saffron|unlisted/.test(JSON.stringify([docs, embeddings])), "private card or vector");
    if (name === "a9" || name === "a10") {
      check(!/automobile|Glaciers|Saffron/.test(JSON.stringify(calls)), "denied dispatch");
      equal(await recent(), [], "no other sentence");
      return;
    }
  }
  if (name.startsWith("a8")) return;
  check(calls.some(call => call.includes("Saffron")), "full extraction");
  const saved = (await recent()).find(row => row.text === memory);
  check(saved, "unlisted memory");
  const ref = { type: /** @type {const} */ ("memory"), id: saved.id };
  const detail = await service.read(scope, ref);
  check(detail.status === "found" && detail.receipts.some(r => r.messageId === hidden.id), "receipt");
  if (full) {
    equal(docs.length, 2, "default cards");
    check(embeddings.some(t => t.includes("Saffron")), "default vector");
    return;
  }
  equal((await service.find(scope, "Saffron", { kinds: ["raw"] })).raw, [], "Raw search");
  equal(await service.readRawApplied(scope, { refs: [{ ...session, messageId: hidden.id }] }),
    [{ status: "not_found" }], "Raw address");
  if (name === "a2") {
    check(service.fetchEvidence, "Context Read");
    const evidence = await service.fetchEvidence({ owner, namespaces: [null], accessGenerations: [1] },
      { intent: "current", refs: [{ ...ref, scope, revision: saved.revision }] });
    const item = evidence.items[0];
    check(item?.type === "memory" && item.provenance.completeness === "excerpt-only" &&
      item.provenance.sources.every(source => source.completeness === "excerpt-only") &&
      !JSON.stringify(item).includes(extra), "excerpt-only context");
    check(embeddings.some(t => t.includes("maintenance")), "listed vector");
  }
  if (name === "a11") {
    const sibling = (await recent()).find(row => row.text === twin);
    check(sibling, "twin");
    const { placement } = storage;
    check(placement, "topic witness");
    const title = "Glasshouse readings";
    const memoryId = saved.id, revision = saved.revision;
    const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
    await uow.run(owner, { pauseLock: true }, async tx => {
      const placed = await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [{ memoryId, revision }] },
        { items: [{ memoryId, parentIds: [], newL1: { title, parentL2Ids: [] } }] });
      equal(placed.createdTopics.length, 1, "topic created");
      const body = "Dependent notebook";
      const put = await documentCards.put(tx, scope, {
        id: "dependent", scope, origin: "manual", title, body, date: null, contentHash: await clock.sha256Hex(body),
        sourceMessage: null, sourceMemories: [{ id: memoryId, revision }], sentences: [], stale: [],
      });
      equal(put.status, "inserted", "dependent card created");
    });
    const catalog = () => read(tx => placement.catalog(tx, scope, page));
    const linked = () => read(tx => documentCards.get(tx, scope, "dependent"));
    check((await catalog()).items.some(topic => topic.title === title) && await linked(), "visible before forget");
    await forget();
    if (base.capabilities.fingerprintKey) equal(forgetText, fact, "full keyed forget");
    const visible = await recent();
    equal(visible.map(row => row.id), [sibling.id], "twin remains");
    equal((await service.read(scope, ref)).status, "not_found", "read after forget");
    equal((await service.read(scope, { ...ref, id: sibling.id })).status, "found", "twin read");
    const results = await service.find(scope, "glasshouse", { kinds: ["memory"] });
    equal(await linked(), null, "linked card hidden");
    const json = JSON.stringify([visible, results, await catalog(), await cards()],
      (_, v) => typeof v === "bigint" ? String(v) : v);
    check(![saved.id, title, memory, "Dependent notebook"].some(value => json.includes(value)) &&
      !results.memories.length, "no forgotten link or title");
  }
}
