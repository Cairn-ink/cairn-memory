import { coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { contextReadTestService } from "./context-read-cases.mjs";
import { check, equal } from "./support.mjs";

/** @import { SuppressionFact } from "@cairn-ink/core" */
/** @import { RawCorrectionAddress, Scope, StorageAdapter, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {StorageAdapter<StoredDocumentCardRecord>} Adapter */
/** @typedef {{
 * storage: Adapter & Required<Pick<Adapter, "raw" | "rawCorrections" | "documentCards">>, scope: Scope, other: Scope,
 * deny(address: RawCorrectionAddress): Promise<void>,
 * cardSessionKey?(source: RawCorrectionAddress): string,
 * spanSessionHash(source: RawCorrectionAddress): string,
 * context?(query: string): Promise<{messageId: string, text: string}[]>
 * }} Fixture */
/** @typedef {{title: string, run(fixture: Fixture): Promise<void>}} ReadCase */

const address = { client: "mcp", sessionId: "mcp-save:source", messageId: "document" };
const session = { client: address.client, sessionId: address.sessionId };
const original = "The instrument is alder. Its casing is bronze. The sensor faces east.";
const intermediate = original.replace("alder", "jasper");
const corrected = original.replace("alder", "cobalt");
const start = original.indexOf("alder");
const end = start + "alder".length;
const notFound = { status: "not_found" };

/** @param {Fixture} fixture */
export function rawCorrectionReadFixture({ storage, scope, other, deny, context,
  cardSessionKey = source => JSON.stringify([source.client, source.sessionId]) }) {
  const service = contextReadTestService(storage);
  const { uow, raw, rawCorrections, documentCards, suppressions } = storage;
  check(raw && rawCorrections && documentCards, "Raw, corrections and card stores are installed");
  /** @template T @param {(tx: Tx) => Promise<T>} run @param {Scope} [target] */
  const write = (run, target = scope) => uow.run(target.owner, { pauseLock: true }, run);
  /** @template T @param {(tx: Tx) => Promise<T>} run */
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  /** @param {RawCorrectionAddress} [source] @param {Scope} [target] @param {string} [content] @param {number | null} [at] */
  async function seed(source = address, target = scope, content = original, at = 1200) {
    const { client, sessionId, messageId } = source;
    await write(async tx => {
      const outcome = await raw.archive(tx, { scope: target, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) },
        [{ id: messageId, role: "user", content, occurredAtMs: at }]);
      equal(outcome.archived, 1, "Archived a Raw message");
    }, target);
    const component = await uow.run(target.owner, { readOnly: true }, tx => rawCorrections.component(tx, target, source));
    check(component, "Raw message has a component");
    return component.root;
  }
  /** @param {Awaited<ReturnType<typeof seed>>} member @param {string} after @param {number} expectedVersion @param {string | null} [amends] */
  async function fix(member, after, expectedVersion, amends = null) {
    const correctionId = crypto.randomUUID();
    const result = await write(tx => rawCorrections.write(tx, scope, {
      groupId: crypto.randomUUID(), members: [{ ...member, expectedVersion,
        step: { correctionId, start, end, after, createdAtMs: 1200 - expectedVersion, amends,
          state: after === "alder" ? "withdrawn" : "active" } }],
    }));
    equal(result.status, "written", "Stored correction");
    return correctionId;
  }
  /** @param {RawCorrectionAddress} [source] @param {boolean} [legacy] */
  async function card(source = address, legacy = false) {
    const { card } = await buildDocumentCard({ id: source.messageId, role: "user", content: "Reference summary." },
      { scope, client: source.client, canonicalSessionKey: cardSessionKey(source) });
    check(card, "Built a router card");
    const { id, title, body } = card;
    const result = await write(tx => documentCards.put(tx, scope, { id, scope, title, body, date: null,
      contentHash: "sha256:" + "a".repeat(64), ...(legacy ? {} : { origin: /** @type {const} */ ("router") }), sourceMessage: source,
      sourceMemories: [], sentences: [], stale: [] }));
    equal(result.status, "inserted", "Stored router card");
    return id;
  }
  /** @param {SuppressionFact} fact */
  const addFact = fact => write(tx => suppressions.writeFact(tx, fact, "a".repeat(64)));
  /** @param {string} text */
  const forget = async text => addFact({ ...scope, actionId: crypto.randomUUID(), origin: "forget",
    kind: "text", mode: "full", text: { digests: [await coreDigest(text)] } });
  /** @param {string} text */
  async function forgetMemory(text) {
    const source = { kind: /** @type {const} */ ("mcp"), client: null, sessionId: null };
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id } = await write(tx => storage.memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
      embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
    }, [], 1200));
    equal((await service.forget(scope, id, source)).status, "forgotten", "Forgot the corresponding memory");
  }
  /** @param {string} q */
  const find = async q => (await service.find(scope, q, { kinds: ["raw"], limit: 10 })).raw;
  const count = async () => (await service.countRawCorrections(scope, { sessions: [session] }))[0].corrections;
  const exported = async () => (await service.exportRawCorrections(scope, { cursor: null, limit: 20 })).items;
  return { service, seed, fix, card, read, write, addFact, forget, forgetMemory, find, count, exported, deny, context, raw, documentCards };
}

/** @typedef {ReturnType<typeof rawCorrectionReadFixture>} Reader */

/** @param {Reader} f @param {Scope} scope @param {number} version @param {string} text @param {string} query */
async function checkVisible(f, scope, version, text, query) {
  const [row] = await f.service.readRawApplied(scope, { refs: [address] });
  check(row.status === "visible", "Visible message is returned");
  equal([row.version, row.text], [version, text], "Version and display text");
  equal((await f.find(query)).map(({ content }) => content), [text], "Find delivers the matched display text");
  if (f.context) equal(await f.context(query), [{ messageId: address.messageId, text }], "Context Read delivers the display text");
  return row;
}

/** @param {Reader} f @param {Scope} scope @param {string} query @param {string} [cardId] */
async function checkHidden(f, scope, query, cardId) {
  equal(await f.service.readRawApplied(scope, { refs: [address, "missing"] }), [notFound, notFound], "Raw hides the message");
  equal(await f.count(), 0, "Session count hides the corrections");
  equal(await f.exported(), [], "Export hides the correction history");
  equal(await f.find(query), [], "Find hides the message");
  const selection = { owner: scope.owner, namespaces: [scope.namespace] };
  equal((await f.read(tx => f.raw.raw(tx, selection, query, "search", { limit: 10 }))).segments, [], "Raw search hides the message");
  if (f.context) equal(await f.context(query), [], "Context Read hides the message");
  if (cardId) equal((await f.service.readCard(scope, cardId)).status, "not_found", "Router card source is hidden");
}

/** @type {ReadCase[]} */
export const RAW_CORRECTION_READ_CASES = [
  { title: "Raw reads use applied text, original coordinates and ordered history", async run(input) {
    const { scope, other } = input;
    const f = rawCorrectionReadFixture(input);
    const root = await f.seed(address, scope, original, null);
    const foreign = await f.seed({ ...address, messageId: "foreign" }, other);
    const uncorrected = await checkVisible(f, scope, 0, original, "alder");
    equal([uncorrected.occurredAtMs, uncorrected.corrections, uncorrected.correctable], [null, [], false], "Unknown time and no corrections");
    const first = await f.fix(root, "jasper", 0);
    const current = await f.fix(root, "cobalt", 1, first);
    const row = await checkVisible(f, scope, 2, corrected, "cobalt");
    equal(row.corrections, [{ id: current, start, end, original: "alder", after: "cobalt", atMs: 1199,
      history: [{ after: "jasper", atMs: 1200, state: "amended" }, { after: "cobalt", atMs: 1199, state: "active" }] }],
    "Correction coordinates and history follow versions");
    equal(await f.service.readRawApplied(scope, { refs: [foreign.rawId, root.rawId, "missing", address, foreign.address] }),
      [notFound, row, notFound, row, notFound], "Owner scope and ref order");
    equal(await f.count(), 1, "Only active corrections count");
    const page = await f.service.exportRawCorrections(scope, { cursor: null, limit: 1 });
    check(page.nextCursor, "Export continues after the first version");
    const tail = await f.service.exportRawCorrections(scope, { cursor: page.nextCursor, limit: 1 });
    equal([...page.items, ...tail.items].map(({ original, after, state }) => [original, after, state]),
      [["alder", "jasper", "amended"], ["alder", "cobalt", "active"]], "Export uses version order and original coordinates");
    equal(tail.nextCursor, null, "Export reaches the end");
    equal((await f.service.listRawMessages(scope, { cursor: null, limit: 10 })).items.map(({ content }) => content),
      [original], "Original Raw export keeps the stored text");
  } },
  { title: "Raw lexical retrieval replaces the original terms", async run(input) {
    const f = rawCorrectionReadFixture(input);
    await f.fix(await f.seed(), "cobalt", 0);
    equal(await f.find("alder"), [], "Find omits a hit matching only the original");
    if (f.context) equal(await f.context("alder"), [], "Context Read omits a hit matching only the original");
    const selection = { owner: input.scope.owner, namespaces: [input.scope.namespace] };
    equal((await f.read(tx => f.raw.raw(tx, selection, "alder", "search", { limit: 10 }))).segments, [], "Raw search omits the original hit");
    equal((await f.read(tx => f.raw.raw(tx, selection, "cobalt", "search", { limit: 10 }))).segments.map(({ content }) => content),
      [corrected], "Raw search matches and returns the corrected text");
    await checkVisible(f, input.scope, 1, corrected, "cobalt");
  } },
  { title: "Correctable requires a visible router card and an explicit-save session", async run(input) {
    const f = rawCorrectionReadFixture(input);
    await f.seed();
    const card = await f.card(address, true);
    const [before] = await f.service.readRawApplied(input.scope, { refs: [address] });
    check(before.status === "visible" && before.correctable, "Visible router card enables correction");
    await f.write(tx => f.documentCards.hide(tx, input.scope, card, "hidden"));
    equal(await f.service.readRawApplied(input.scope, { refs: [address] }), [{ ...before, correctable: false }],
      "Hidden card changes only correctability");
    const ordinary = { ...address, sessionId: "ordinary" };
    await f.seed(ordinary);
    await f.card(ordinary);
    const [row] = await f.service.readRawApplied(input.scope, { refs: [ordinary] });
    check(row.status === "visible" && !row.correctable, "Ordinary Raw is not correctable");
  } },
  { title: "Withdrawal preserves the version and protects the former applied text", async run(input) {
    const f = rawCorrectionReadFixture(input);
    const root = await f.seed();
    const first = await f.fix(root, "jasper", 0);
    await f.fix(root, "alder", 1, first);
    const row = await checkVisible(f, input.scope, 2, original, "alder");
    equal(row.corrections, [], "Withdrawal leaves no active corrections");
    equal(await f.count(), 0, "Withdrawal leaves no active count");
    equal((await f.exported()).map(({ state }) => state), ["amended", "withdrawn"], "Export includes the withdrawal");
    await f.forget(intermediate);
    await checkHidden(f, input.scope, "alder");
  } },
  ...[["original", original], ["applied", corrected], ["intermediate", intermediate.split(" The sensor")[0]]].map(([label, text]) =>
    /** @type {ReadCase} */ ({
      title: `Forgetting the ${label} text closes every Raw delivery path`,
      async run(input) {
        const f = rawCorrectionReadFixture(input);
        const root = await f.seed();
        const first = await f.fix(root, "jasper", 0);
        await f.fix(root, "cobalt", 1, first);
        const card = await f.card();
        const control = { ...address, sessionId: "control", messageId: "control" };
        await f.seed(control, input.scope, "The comparison specimen is oak.");
        await f.forget("A different specimen is maple.");
        await checkVisible(f, input.scope, 2, corrected, "cobalt");
        equal(await f.count(), 1, "Unrelated forget preserves the session count");
        equal((await f.exported()).length, 2, "Unrelated forget preserves correction history");
        equal((await f.service.readCard(input.scope, card)).status, "found", "Unrelated forget preserves the card");
        if (label === "intermediate") await f.forgetMemory(text);
        else await f.forget(text);
        await checkHidden(f, input.scope, "cobalt", card);
        const [row] = await f.service.readRawApplied(input.scope, { refs: [control] });
        check(row.status === "visible", "An unrelated Raw message stays visible");
      },
    })),
  ...["source denial", "alias denial", "session fence", "unknown-time fence"].map(kind => /** @type {ReadCase} */ ({
    title: `The ${kind} closes every Raw delivery path`,
    async run(input) {
      const f = rawCorrectionReadFixture(input);
      await f.fix(await f.seed(address, input.scope, original, kind === "unknown-time fence" ? null : 1200), "cobalt", 0);
      await checkVisible(f, input.scope, 1, corrected, "cobalt");
      if (kind === "session fence") await f.write(tx => f.raw.fenceSession(tx, input.scope, session));
      else if (kind === "unknown-time fence") await f.addFact({ ...input.scope, actionId: crypto.randomUUID(), origin: "forget",
        kind: "window", client: address.client, window: { startMs: 1, endMs: 2 }, unknownTime: true });
      else await f.deny(kind === "alias denial" ? { ...address, client: "desktop" } : address);
      await checkHidden(f, input.scope, "cobalt");
    },
  })),
  { title: "A forget span on the original coordinates also hides the corrected text", async run(input) {
    const f = rawCorrectionReadFixture(input);
    check(input.storage.capabilities.rawSpans, "Fixture supports Raw span facts");
    await f.fix(await f.seed(), "cobalt", 0);
    await checkVisible(f, input.scope, 1, corrected, "cobalt");
    await f.addFact({ ...input.scope, kind: "rawSpan", origin: "forget", actionId: crypto.randomUUID(),
      sessionKeyHash: input.spanSessionHash(address), messageKey: address.messageId,
      startUtf16: start + 1, endUtf16: end, contentDigest: (await coreDigest("lder")).value });
    await checkHidden(f, input.scope, "cobalt");
  } },
];
