import { coreDigest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { contextReadTestService } from "./context-read-cases.mjs";
import { check, equal } from "./support.mjs";

/** @import { ReadContractStorage, Tx } from "@cairn-ink/core/ports" */
/** @typedef {{quantity?(owner: string, memoryId: string, source: {client: string, sessionId: string, messageId: string}): Promise<() => Promise<number>>}} Extras */

const sessionId = "mcp-save:note";
const body = "Pack compass.";
const turn = body + " Hide saffron ledger.";
const occurredAtMs = 1735787090000;
const page = { limit: 10, cursor: null };
const dimensions = 1536;
const editor = { kind: /** @type {const} */ ("mcp"), client: null, sessionId: null };

/** @param {unknown} value */
function json(value) {
  return JSON.stringify(value, (_, v) => v instanceof Map ? [...v] : typeof v === "bigint" ? String(v) : v) ?? "";
}

/** @param {ReadContractStorage} storage @param {string} owner
 * @param {{model?: import("@cairn-ink/core/ports").ModelPort, embedder?: import("@cairn-ink/core/ports").EmbedderPort}} [ports] */
function harness(storage, owner, ports = {}) {
  const scope = { owner, namespace: null }, selection = { owner, namespaces: [null] };
  const set = { ...selection, accessGenerations: [1] };
  const { raw, uow } = storage;
  check(raw, "Raw required");
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  /** @template T @param {(tx: Tx) => Promise<T>} fn */
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  const api = createMemoryService({ storage, clock: assemblyClock(), config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 }, model: ports.model ?? null,
    embedder: ports.embedder ?? { model: "fixture", dimensions, async embed(xs) {
      return xs.map(() => Float32Array.from({ length: dimensions }, (_, i) => Number(i === 0)));
    } } });
  /** @param {string} client @param {string} session @param {string} messageId @param {string} content */
  const archive = async (client, session, messageId, content) => {
    const key = { scope, client, sessionId: session, eventId: crypto.randomUUID(), payloadDigest: "a".repeat(64) };
    const message = { id: messageId, role: /** @type {const} */ ("user"), occurredAtMs, content };
    equal((await write(tx => raw.archive(tx, key, [message]))).archived, 1, "Archive " + client);
  };
  /** @param {string} text @param {{kind: "mcp", client: string | null, sessionId: string | null}} source
   * @param {{client: string, sessionId: string, messageId: string, excerpt: string}} receipt */
  const insert = async (text, source, receipt) => {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const embedding = storage.capabilities.embeddingRequiredOnInsert
      ? { model: "fixture", vector: Float32Array.from({ length: dimensions }, (_, i) => Number(i === 1)) } : null;
    return (await write(tx => storage.memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit",
      confidence: 1, source, embedding }, [{ ...receipt, role: "user", occurredAtMs }], Date.now()))).id;
  };
  /** @param {string} query */
  const rawScan = async query => {
    const list = (await read(tx => raw.listRaw(tx, selection, { limit: 20, cursor: null }))).items;
    const context = (await read(tx => raw.raw(tx, selection, query, "context", { limit: 20 }))).segments;
    const find = (await api.find(scope, query, { kinds: ["raw"] })).raw;
    return { list, context, find };
  };
  /** @param {"deleteConversation" | "fenceSession"} op @param {string} client */
  const remove = (op, client) => write(async tx => { await raw[op](tx, scope, { client, sessionId }); });
  return { scope, selection, set, write, read, api, archive, insert, rawScan, remove };
}

/** @param {ReadContractStorage} storage @param {ReturnType<typeof harness>} h @param {string} id @param {string} word */
async function cardReads(storage, h, id, word) {
  const { documentCards: cards, contextRead } = storage;
  check(cards, "Card port required");
  const service = contextReadTestService(storage);
  /** @type {Record<string, unknown>} */
  const reads = {
    readCard: await service.readCard(h.scope, id),
    get: await h.read(tx => cards.get(tx, h.scope, id)),
    list: (await h.read(tx => cards.list(tx, h.scope))).filter(card => card.id === id),
  };
  if (storage.capabilities.contextRead && contextRead && storage.name !== "postgres") {
    const ref = { type: /** @type {const} */ ("card"), id, scope: h.scope, revision: 1, bodyRevision: 1 };
    reads.evidence = await h.read(tx => contextRead.evidence(tx, h.set, [ref], "current"));
    reads.search = (await service.findCandidates(h.set, { query: word, types: ["card"], intent: "current" })).items;
  }
  if (storage.capabilities.documentCardSearch) reads.find = (await service.find(h.scope, word, { kinds: ["card"], limit: 10 })).cards;
  if (storage.documentCardCandidates) {
    reads.lexical = (await h.read(tx => storage.documentCardCandidates?.lexical(tx, h.selection, word, 20, {}) ??
      Promise.resolve({ rows: [], matched: false }))).rows.filter(row => row.ref.id === id);
  }
  return reads;
}

const BY_REF = new Set(["search", "lexical"]);

/** Names of card reads that deliver the card, by ref for candidate lists and by text otherwise.
 * @param {Record<string, unknown>} reads @param {string} id @param {string} word */
function delivered(reads, id, word) {
  return Object.entries(reads).filter(([name, value]) => BY_REF.has(name)
    ? /** @type {{ref: {id: string}}[]} */ (value).some(row => row.ref.id === id) || json(value).toLowerCase().includes(word)
    : json(value).toLowerCase().includes(word)).map(([name]) => name);
}

/** @param {ReadContractStorage} storage @param {ReturnType<typeof harness>} h @param {string} id
 * @param {string} title @param {string} text @param {{client: string, sessionId: string, messageId: string} | null} source */
async function putCard(storage, h, id, title, text, source) {
  const cards = storage.documentCards;
  check(cards, "Card port required");
  const contentHash = "sha256:" + (await coreDigest(text)).value;
  const put = await h.write(tx => cards.put(tx, h.scope, { id, scope: h.scope, origin: "manual", title, body: text, date: null,
    contentHash, sourceMessage: null, sourceMemories: [], stale: [],
    sentences: source ? [{ source, start: 0, end: text.length }] : [] }));
  equal(put.status, "inserted", "Card " + id);
}

const cardCases = /** @type {const} */ (["fenceSession", "deleteConversation"]).map(op => ({
  title: `Card bound to a removed alias turn, ${op}`,
  /** @param {ReadContractStorage} storage @param {string} owner */
  async run(storage, owner) {
    const h = harness(storage, owner);
    await h.archive("mcp", sessionId, "turn", turn);
    await h.insert(body, { kind: "mcp", client: "desktop", sessionId },
      { client: "desktop", sessionId, messageId: "turn", excerpt: turn });
    const cardBody = "Hide saffron ledger.";
    await putCard(storage, h, "c1", "Saffron ledger", cardBody, { client: "mcp", sessionId, messageId: "turn" });
    await putCard(storage, h, "c3", "Compass draft", "Draft compass list.", null);
    const before = await cardReads(storage, h, "c1", "saffron");
    const shown = delivered(before, "c1", "saffron");
    const missing = Object.keys(before).filter(name => !shown.includes(name));
    check(!missing.length, "Positive card reads missing " + missing.join(","));
    await h.remove(op, "desktop");
    const leaks = delivered(await cardReads(storage, h, "c1", "saffron"), "c1", "saffron");
    check(!leaks.length, "Card after removal via " + leaks.join(","));
    const draft = await cardReads(storage, h, "c3", "draft");
    const kept = delivered(draft, "c3", "draft");
    const lost = Object.keys(draft).filter(name => !kept.includes(name));
    check(!lost.length, "Unbound draft lost via " + lost.join(","));
    check((await h.rawScan("saffron")).list.every(row => !row.content.includes("saffron")), "Raw after removal");
  },
}));

/** Mobile shares the session ID with the desktop explicit save but is not its alias.
 * @param {ReadContractStorage} storage @param {ReturnType<typeof harness>} h @param {Extras} extras */
async function mobileControl(storage, h, extras) {
  const mobileText = "Mobile keeps the lantern list.";
  await h.archive("mobile", sessionId, "m2", mobileText);
  // A null session keeps mobile's own Raw as the physical turn for its card.
  const mobileId = await h.insert("Lantern list kept.", { kind: "mcp", client: "mobile", sessionId: null },
    { client: "mobile", sessionId, messageId: "m2", excerpt: mobileText });
  // SQLite delivers an explicit-save card only through its MCP physical turn, which the
  // desktop alias shares at session level. Its mobile receipt carries the check instead.
  const cards = storage.documentCards && storage.name !== "sqlite";
  if (cards) await putCard(storage, h, "c2", "Lantern list", mobileText, { client: "mobile", sessionId, messageId: "m2" });
  const quantity = await extras.quantity?.(h.scope.owner, mobileId, { client: "mobile", sessionId, messageId: "m2" });
  /** @returns {Promise<string[]>} the mobile reads that no longer deliver */
  return async () => {
    const failures = [];
    const scan = await h.rawScan("lantern");
    for (const [name, rows] of Object.entries(scan)) {
      if (!rows.some(row => row.content === mobileText)) failures.push("raw " + name);
    }
    if (cards) {
      const card = await cardReads(storage, h, "c2", "lantern");
      const shown = delivered(card, "c2", "lantern");
      for (const name of Object.keys(card)) if (!shown.includes(name)) failures.push("card " + name);
    }
    if (storage.capabilities.inspect) {
      const inspected = await h.api.inspect(h.scope, { memoryId: mobileId, includeQualification: true });
      check(inspected.mode === "item", "Inspect item");
      if (inspected.receipts[0]?.excerpt !== mobileText) failures.push("inspect excerpt");
      const row = await h.read(tx => storage.memories.get(tx, h.scope, mobileId));
      const evidence = storage.contextRead ? await h.read(tx => storage.contextRead?.evidence(tx, h.set,
        [{ type: "memory", id: mobileId, scope: h.scope, revision: row?.revision ?? 1 }], "current") ?? Promise.resolve([])) : [];
      const first = evidence[0];
      if (storage.contextRead && !(first?.type === "memory" && first.receipts.some(r => r.excerpt === mobileText))) {
        failures.push("memory evidence excerpt");
      }
    }
    if (quantity && await quantity() !== 1) failures.push("quantity");
    return failures;
  };
}

/** @param {Awaited<ReturnType<ReturnType<typeof harness>["rawScan"]>>} scan */
const pairHits = scan => Object.entries(scan).flatMap(([name, rows]) =>
  ["desktop", "mcp"].filter(client => rows.some(row => row.client === client && row.content === turn)).map(client => name + " " + client));

/** Assert one cell: the removed pair is gone everywhere and the mobile control is whole.
 * @param {ReturnType<typeof harness>} h @param {"deleteConversation" | "fenceSession"} op @param {string} client
 * @param {(() => Promise<string[]>) | null} mobile @param {string[]} expected */
async function removePair(h, op, client, mobile, expected) {
  const positive = pairHits(await h.rawScan("saffron"));
  equal(positive, expected, "Positive pair reads " + positive);
  const before = await mobile?.() ?? [];
  check(!before.length, "Positive mobile reads " + before.join(","));
  check((await h.rawScan("saffron")).list.some(row => row.content === "Keep saffron elsewhere."), "Positive other session");
  await h.remove(op, client);
  const after = await h.rawScan("saffron");
  const leaks = pairHits(after);
  const lost = await mobile?.() ?? [];
  if (!after.list.some(row => row.content === "Keep saffron elsewhere.")) lost.push("other session");
  check(!leaks.length && !lost.length, "Pair still read via " + leaks.join(",") + "; mobile lost " + lost.join(","));
}

const ALL_PAIR = ["list desktop", "list mcp", "context desktop", "context mcp", "find desktop", "find mcp"];

const associationCases = /** @type {const} */ (["deleteConversation", "fenceSession"]).flatMap(op =>
  (/** @type {const} */ (["duplicate", "correction"])).flatMap(mode => ["desktop", "mcp"].map(client => ({
    title: `Alias kept after ${mode}, ${op} ${client}`,
    /** @param {ReadContractStorage} storage @param {string} owner @param {Extras} [extras] */
    async run(storage, owner, extras = {}) {
      const h = harness(storage, owner);
      const receipt = { client: "desktop", sessionId, messageId: "turn", role: /** @type {const} */ ("user"), occurredAtMs };
      const duplicate = mode === "duplicate";
      if (duplicate) equal((await h.api.save(h.scope, body, editor, "fact")).status, "saved", "First save");
      for (const side of ["desktop", "mcp"]) await h.archive(side, sessionId, "turn", turn);
      await h.archive("desktop", "elsewhere", "kept", "Keep saffron elsewhere.");
      const source = { kind: /** @type {const} */ ("mcp"), client: "desktop", sessionId: duplicate ? sessionId : null };
      // A correction masks the replaced text, so the corrected save must not quote the Raw turn.
      const saved = await h.api.save(h.scope, duplicate ? body : "Compass packed.", source, "fact", { receipt });
      equal(saved.status, duplicate ? "duplicate" : "saved", "Save result");
      if (!("item" in saved)) throw new Error("Save result " + saved.status);
      const id = saved.item.id;
      if (!duplicate) {
        const text = "Keep compass ready.";
        await h.archive("desktop", "other", "turn", text);
        const corrected = await h.api.correct(h.scope, id, saved.item.revision, text, editor,
          { receipt: { ...receipt, sessionId: "other" } });
        equal(corrected.status, "saved", "Correct");
      }
      // Removing MCP removes every client's alias in its session, mobile included.
      const mobile = client === "desktop" ? await mobileControl(storage, h, extras) : null;
      await removePair(h, op, client, mobile, ALL_PAIR);
      const memory = await h.api.read(h.scope, { type: "memory", id });
      check(memory.status === "found" && memory.item.text === (duplicate ? body : "Keep compass ready."), "Lost the memory text");
    },
  }))));

const clientCases = /** @type {const} */ (["deleteConversation", "fenceSession"]).flatMap(op =>
  ["linked", "null"].map(link => ({
    title: `Removal stays with its client, ${op}, desktop ${link}`,
    /** @param {ReadContractStorage} storage @param {string} owner @param {Extras} [extras] */
    async run(storage, owner, extras = {}) {
      const h = harness(storage, owner);
      for (const side of ["desktop", "mcp"]) await h.archive(side, sessionId, "turn", turn);
      await h.archive("desktop", "elsewhere", "kept", "Keep saffron elsewhere.");
      await h.insert(body, { kind: "mcp", client: "desktop", sessionId: link === "linked" ? sessionId : null },
        { client: "desktop", sessionId, messageId: "turn", excerpt: turn });
      await removePair(h, op, "desktop", await mobileControl(storage, h, extras), ALL_PAIR);
    },
  })));

const queuedCases = ["exact", "alias"].map(queue => ({
  title: `Queued capture after replaced-receipt forget, ${queue} address`,
  /** @param {ReadContractStorage} storage @param {string} owner */
  async run(storage, owner) {
    const near = storage.name !== "sqlite", postgres = storage.name === "postgres";
    /** @type {string[]} */
    const sent = [];
    const model = { model: "fixture", contextWindow: 16_384, countTokens: () => 1,
      /** @param {string} _stage @param {unknown} request */
      async call(_stage, request) { sent.push(json(request)); return { items: [] }; } };
    const embedder = { model: "fixture", dimensions, async embed(/** @type {string[]} */ texts) {
      sent.push(json(texts));
      return texts.map(text => {
        const vector = new Float32Array(dimensions);
        vector[text.includes("stage") ? 1 : text.includes("Lantern") ? 2 : 0] = 1;
        return vector;
      });
    } };
    const h = harness(storage, owner, { model, embedder });
    const old = "Cedar inventory at the theatre";
    const receipt = { client: "desktop", sessionId, messageId: crypto.randomUUID(), role: /** @type {const} */ ("user"), occurredAtMs };
    const importAt = async (/** @type {typeof receipt} */ at, /** @type {string} */ content) => {
      const result = await h.api.importRawMessages(h.scope, [{ client: at.client, sessionId: at.sessionId,
        messages: [{ id: at.messageId, role: at.role, occurredAtMs: at.occurredAtMs, content }] }]);
      check("imported" in result, "Import paused");
    };
    const first = await h.api.save(h.scope, near ? "Cedar inventory at the theater" : old.toUpperCase(), editor, "fact");
    check(first.status === "saved", "Initial save");
    if (postgres) await importAt(receipt, old);
    const duplicate = await h.api.save(h.scope, old, editor, "fact", { receipt });
    check(duplicate.status === "duplicate" && duplicate.item.id === first.item.id, "Duplicate " + duplicate.status);
    if (!postgres) await importAt(receipt, old);
    const replacement = { ...receipt, sessionId: "other", messageId: crypto.randomUUID() };
    if (postgres) await importAt(replacement, "Paint the stage blue.");
    const corrected = await h.api.correct(h.scope, first.item.id, duplicate.item.revision, "Paint the stage blue.", editor,
      { receipt: replacement });
    equal(corrected.status, "saved", "Correction");
    const selection = { client: queue === "exact" ? "desktop" : "mcp", sessionId, eventId: crypto.randomUUID() };
    const control = "Lanterns hang in the attic.";
    // An independent memory that only shares the session address keeps its own text and its turn.
    const shared = { ...receipt, messageId: crypto.randomUUID(), occurredAtMs: occurredAtMs + 1 };
    if (storage.name !== "sqlite") await importAt(shared, control);
    const independent = await h.api.save(h.scope, control, editor, "fact", { receipt: shared });
    equal(independent.status, "saved", "Independent save " + independent.status);
    if (!("item" in independent)) throw new Error("Independent save " + independent.status);
    if (storage.name === "sqlite") await importAt(shared, control);
    const messages = [{ id: receipt.messageId, role: /** @type {const} */ ("user"), content: old, occurredAtMs },
      { id: shared.messageId, role: /** @type {const} */ ("user"), content: control, occurredAtMs: shared.occurredAtMs }];
    equal((await h.api.enqueueCapture(h.scope, { ...selection, messages })).status, "accepted", "Queued capture");
    // Only dispatches from withdrawal onward are subject to the veto.
    sent.length = 0;
    equal((await h.api.forget(h.scope, first.item.id, editor)).status, "forgotten", "Forget");
    await h.api.runCapture(h.scope, selection);
    check(sent.some(request => request.includes("Lanterns")), "The control message never reached the model");
    check(!sent.some(request => request.includes("theatre")), "Forgotten spelling sent to the model");
    const kept = await h.api.read(h.scope, { type: "memory", id: independent.item.id });
    check(kept.status === "found" && kept.item.text === control, "The independent memory lost its text");
  },
}));

const ordinaryCases = ["turn", "other"].map(messageId => ({
  title: "Ordinary client retains its own Raw event " + messageId,
  /** @param {ReadContractStorage} storage @param {string} owner */
  async run(storage, owner) {
    const h = harness(storage, owner);
    const raw = storage.raw;
    check(raw, "Raw required");
    await h.archive("desktop", "ordinary", "turn", turn);
    await h.archive("mcp", "ordinary", messageId, turn);
    await h.write(tx => raw.deleteConversation(tx, h.scope, { client: "desktop", sessionId: "ordinary" }));
    const reads = await h.rawScan("saffron");
    for (const rows of Object.values(reads)) {
      check(rows.length === 1 && rows[0].client === "mcp" && rows[0].content === turn, "Missing independent event");
    }
  },
}));

/** Record both transports, including calls made by retries.
 * @param {ReadContractStorage} storage @param {string} owner @param {() => Promise<void>} [onEmbed] */
function dispatchHarness(storage, owner, onEmbed) {
  /** @type {string[]} */
  const calls = [], embeddings = /** @type {string[]} */ ([]);
  const h = harness(storage, owner, {
    model: { model: "fixture", contextWindow: 16_384, countTokens: () => 1,
      async call(stage, request) {
        calls.push(json({ stage, request }).toLowerCase());
        const { messages } = /** @type {{messages: {index: number, content: string}[]}} */ (request.input);
        return { items: messages.map(({ index, content }) => ({
          kind: "fact", content, confidence: 0.9, sourceIndices: [index],
        })) };
      } },
    embedder: { model: "fixture", dimensions, async embed(texts) {
      embeddings.push(json(texts).toLowerCase());
      await onEmbed?.();
      return texts.map(text => {
        const vector = new Float32Array(dimensions);
        // Keep the two batches orthogonal so the first neighbor cannot
        // absorb the second as a near duplicate.
        const offset = text.includes(sessionId) ? 4 : 2;
        vector[offset + Number(!text.toLowerCase().includes("violet"))] = 1;
        return vector;
      });
    } },
  });
  /** @param {string} client @param {string} session @param {string[]} contents */
  async function enqueue(client, session, contents) {
    const selection = { client, sessionId: session, eventId: crypto.randomUUID() };
    const messages = contents.map((content, i) => ({ content, id: i ? "neighbor" : "turn",
      occurredAtMs: occurredAtMs + i, role: /** @type {const} */ ("user") }));
    const result = await h.api.enqueueCapture(h.scope, { ...selection, messages });
    equal(result.status, "accepted", "Queue " + session);
    return () => h.api.runCapture(h.scope, selection);
  }
  return { ...h, calls, embeddings, enqueue };
}

const survivor = "Violet curtains hang upstairs.";
const payloadCases = /** @type {const} */ (["forget", "erase", "deleteConversation", "fenceSession"]).flatMap(op =>
  (op === "forget" || op === "erase" ? [false, true] : [false]).flatMap(replaced =>
  ["mcp", "desktop"].flatMap(client => [true, false].map(queued => ({
    title: `${queued ? "Queued" : "Late"} alias capture after ${op} by ${client}${replaced ? " with a replaced receipt" : ""} excludes withdrawn payloads`,
    /** @param {ReadContractStorage} storage @param {string} owner */
    async run(storage, owner) {
      const h = dispatchHarness(storage, owner);
      const alias = client === "mcp" ? "desktop" : "mcp";
      const message = op === "forget" || op === "erase";
      const source = { client, sessionId, messageId: "turn" };
      await h.archive(client, sessionId, source.messageId, turn);
      const id = message ? await h.insert(body, editor, { ...source, excerpt: turn }) : null;
      if (replaced && id) {
        const text = "Compass points north.";
        await h.archive(client, "replacement", source.messageId, text);
        const correction = await h.api.correct(h.scope, id, 1, text, editor, {
          receipt: { ...source, sessionId: "replacement", role: "user", occurredAtMs },
        });
        equal(correction.status, "saved", "Replace receipt before removal");
      }
      const queue = () => h.enqueue(alias, sessionId, [turn]);
      const run = queued ? await queue() : null;
      const control = await h.enqueue("desktop", "ordinary", [survivor]);
      h.calls.length = h.embeddings.length = 0;
      if (op === "forget" && id) equal((await h.api.forget(h.scope, id, editor)).status, "forgotten", "Forget");
      else if (op === "erase" && id) await h.write(tx => storage.memories.erase(tx, h.scope, id));
      else if (!message) await h.remove(op, client);
      await (run ?? await queue())();
      await control();
      for (const [label, requests] of Object.entries({ model: h.calls, embedder: h.embeddings })) {
        check(requests.some(value => value.includes("violet")), label + " missing ordinary capture");
        check(requests.every(value => !value.includes("saffron")), label + " received withdrawn capture");
      }
    },
  })))));

const neighborCase = {
  title: "Ordinary and prefixed batches retain the same neighbors after exact forget during embedding",
  /** @param {ReadContractStorage} storage @param {string} owner */
  async run(storage, owner) {
    const outcomes = [];
    for (const session of ["ordinary", sessionId]) {
      let forgotten = false;
      const h = dispatchHarness(storage, owner, async () => {
        if (forgotten) return;
        forgotten = true;
        equal((await h.api.forget(h.scope, id, editor)).status, "forgotten", "Forget during embedding");
      });
      const client = "desktop";
      const content = turn + " " + session;
      const neighbor = survivor + " " + session;
      await h.archive(client, session, "turn", content);
      const id = await h.insert(body + " " + session, editor, { client, sessionId: session, messageId: "turn", excerpt: content });
      const run = await h.enqueue(client, session, [content, neighbor]);
      await run();
      check(forgotten && h.embeddings.some(value => value.includes("violet")), "Batch reached embedding");
      const { items } = await h.read(tx => storage.memories.exportPage(tx, h.scope, page));
      const built = items.some(item => item.text === neighbor);
      console.info("Neighbor built", session === sessionId ? "prefixed" : "ordinary", built);
      outcomes.push(built);
    }
    equal(outcomes[1], outcomes[0], "Session spelling changes neighbor retention");
  },
};

export const ALIAS_ONE_HOP_CASES = [...cardCases, ...associationCases, ...clientCases, ...queuedCases, ...payloadCases, neighborCase, ...ordinaryCases];
