import { coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { contextReadTestService } from "./context-read-cases.mjs";
import { check, equal, rejects } from "./support.mjs";

/** @import { SuppressionFact } from "@cairn-ink/core" */
/** @import { RawCorrectionAddress, RawCorrectionMember, Scope, StorageAdapter, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {StorageAdapter<StoredDocumentCardRecord> & { contextRead?: import("@cairn-ink/core/ports").ContextReadStore }} Adapter */
/** @typedef {{
 * storage: Adapter & Required<Pick<Adapter, "raw" | "rawCorrections" | "documentCards">>, scope: Scope, other: Scope,
 * sessionHash(address: RawCorrectionAddress): string, checkPurgedCard(id: string): Promise<void>,
 * eraseSession(tx: Tx, address: RawCorrectionAddress): Promise<{rawDeleted: number}>,
 * observeCleanup(erase: () => Promise<void>): Promise<string[][]>, historyQueries?(): number,
 * context?(query: string): Promise<string[]>
 * }} Fixture */
/** @typedef {{title: string, adapter?: "postgres" | "memory", run(input: Fixture): Promise<void>}} ForgetCase */

const address = { client: "mcp", sessionId: "mcp-save:report", messageId: "report" };
const original = "The specimen is alder. Its case is sealed.";
const corrected = original.replace("alder", "cobalt");
const intermediate = original.replace("alder", "jasper");
const source = { kind: /** @type {const} */ ("mcp"), client: null, sessionId: null };
const page = { cursor: null, limit: 20 };

/** @param {string} sessionId */
function copy(sessionId) {
  return { ...address, sessionId };
}

/** @param {RawCorrectionAddress} at */
function saveIdFor(at) {
  return JSON.stringify([at.client, at.sessionId, at.messageId]);
}

/** @param {Fixture} input @param {Scope} [scope] */
function fixture(input, scope = input.scope) {
  const { storage } = input;
  const { rawCorrections: store, raw, uow, memories, documentCards } = storage;
  const service = contextReadTestService(storage);
  const selection = { owner: scope.owner, namespaces: [scope.namespace] };
  /** @template T @param {(tx: Tx) => Promise<T>} body */
  const write = body => uow.run(scope.owner, { pauseLock: true }, body);
  /** @template T @param {(tx: Tx) => Promise<T>} body */
  const read = body => uow.run(scope.owner, { readOnly: true }, body);
  /** @param {RawCorrectionAddress} at @param {string} content */
  function capture({ client, sessionId, messageId }, content) {
    return { key: { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) },
      message: { id: messageId, role: /** @type {const} */ ("user"), content, occurredAtMs: 1200 } };
  }
  /** @param {RawCorrectionAddress} at @param {string} content */
  async function archive(at, content) {
    const { key, message } = capture(at, content);
    return (await write(tx => raw.archive(tx, key, [message]))).archived;
  }
  /** @param {RawCorrectionAddress} at */
  async function anchor(at) {
    const { key, message } = capture(at, original);
    await write(tx => raw.recordLineage(tx, key, [message]));
  }
  /** @param {RawCorrectionAddress} at */
  async function component(at) {
    const result = await read(tx => store.component(tx, scope, at));
    check(result, "Archived message has a correction component");
    return result;
  }
  /** @param {RawCorrectionMember} member @param {string} after @param {string} [before]
   * @param {string | null} [amends] @param {string} [groupId] */
  async function correct(member, after, before = "alder", amends = null, groupId = crypto.randomUUID()) {
    const correctionId = crypto.randomUUID();
    const start = original.indexOf("alder");
    const expectedVersion = amends ? (await row(member.address))?.version ?? 0 : 0;
    const saveId = saveIdFor(member.address);
    await write(async tx => {
      const result = await store.write(tx, scope, { groupId, members: [{ ...member, expectedVersion,
        step: { correctionId, start, end: start + before.length, after, createdAtMs: 2000 - expectedVersion, amends, state: after === before ? "withdrawn" : "active" } }] });
      equal(result.status, "written", "Correction was stored");
      if (!amends) await store.recordReceipt(tx, scope, { correctionId, saveId, receipt: { correctionId } });
    });
    return correctionId;
  }
  /** @param {RawCorrectionAddress} [at] @param {string} [after] @param {string} [content] */
  async function seed(at = address, after = "cobalt", content = original) {
    equal(await archive(at, content), 1, "Archived original message");
    const { root } = await component(at);
    const first = await correct(root, after);
    return { ...root, first };
  }
  /** @param {RawCorrectionAddress} at */
  async function row(at) {
    return (await read(tx => store.forAddresses(tx, scope, [at])))[0];
  }
  /** @param {RawCorrectionAddress} at */
  const display = async at => (await service.readRawApplied(scope, { refs: [at] }))[0];
  /** @param {RawCorrectionAddress} at @param {string} [text] */
  async function visible(at, text = corrected) {
    const item = await display(at);
    check(item.status === "visible", "Message is visible");
    equal(item.text, text, "Read delivers this message's corrected text");
  }
  /** @param {RawCorrectionMember} member @param {boolean} [retained] */
  async function gone({ address: at, rawId }, retained = false) {
    const current = await row(at);
    if (retained) {
      check(current, "Raw is still stored");
      equal([current.version, current.steps, current.applied], [0, [], null], "No earlier step or projection remains");
    } else equal(current, null, "Removed the physical Raw");
    await read(async tx => {
      const ids = current && current.rawId !== rawId ? [rawId, current.rawId] : [rawId];
      equal((await store.applied(tx, scope, ids)).size, 0, "No applied text for the deleted or replacement Raw");
      equal(await store.bySaveId(tx, scope, saveIdFor(at)), null, "Removed the save receipt");
      const { items, cursor } = await store.exportPage(tx, scope, null, 500);
      equal(cursor, null, "Checked the complete export");
      check(!items.some(item => ids.includes(item.rawId)), "No deleted history in export");
      equal(await store.countBySessions(tx, scope, [at]), [0], "No active correction in the erased session");
    });
  }
  /** @param {RawCorrectionMember} member @param {boolean} fenced */
  async function rearchive(member, fenced) {
    await gone(member);
    const at = member.address;
    equal(await archive(at, original), fenced ? 0 : 1, "Archive respects the address fence");
    await gone(member, !fenced);
    const item = await display(at);
    if (item.status === "visible") {
      equal([item.version, item.text, item.corrections], [0, original, []], "A new Raw has no inherited correction");
    } else equal(item, { status: "not_found" }, "Denied address stays hidden");
    equal((await service.find(scope, "cobalt", { kinds: ["raw"], limit: 10 })).raw
      .filter(hit => hit.sessionId === at.sessionId), [], "Lexical search cannot recover the old correction");
  }
  /** @param {SuppressionFact} fact */
  async function suppress(fact) {
    const incarnation = "a".repeat(64);
    const stored = await write(tx => storage.suppressions.writeFact(tx, fact, incarnation));
    return () => write(tx => raw.purgeWithheld(tx, scope, [{ ...stored, incarnation, fact }], { includeDeletedSources: true }));
  }
  /** @param {string} text @param {RawCorrectionAddress[]} [receipts] */
  async function insert(text, receipts = []) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const data = receipts.map(at => ({ ...at, role: /** @type {const} */ ("user"), occurredAtMs: 1200 }));
    const { id } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit",
      confidence: 1, source, embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
    }, data, 1200));
    return id;
  }
  /** @param {string} id */
  async function forget(id) {
    equal((await service.forget(scope, id, source)).status, "forgotten", "Memory was forgotten");
  }
  /** @param {RawCorrectionAddress} at */
  async function card(at) {
    const { card } = await buildDocumentCard({ id: at.messageId, role: "user", content: corrected },
      { scope, client: at.client, canonicalSessionKey: input.sessionHash(at) });
    check(card, "Built a card");
    const { id, title, body } = card;
    const result = await write(tx => documentCards.put(tx, scope, { id, scope, title, body, date: null,
      contentHash: "sha256:" + "a".repeat(64), origin: "router", sourceMessage: at, sourceMemories: [], sentences: [], stale: [] }));
    equal(result.status, "inserted", "Stored a card");
    equal((await service.readCard(scope, id)).status, "found", "Card is initially visible");
    return id;
  }
  /** @param {RawCorrectionMember} member */
  async function hidden({ address: at, rawId }) {
    equal(await service.readRawApplied(scope, { refs: [at, rawId] }), [{ status: "not_found" }, { status: "not_found" }],
      "Both address and ID withhold the message");
    const listed = (await service.listRawMessages(scope, page)).items;
    check(!listed.some(item => item.ref.id === rawId), "Original Raw listing withholds the message");
    equal((await service.countRawCorrections(scope, { sessions: [{ client: at.client, sessionId: at.sessionId }] }))[0].corrections,
      0, "Public count is empty");
    check(!(await service.exportRawCorrections(scope, page)).items.some(item => item.raw.sessionId === at.sessionId),
      "Public export hides every version");
    for (const term of ["alder", "cobalt"]) {
      const result = await service.find(scope, term, { kinds: ["raw"], limit: 10 });
      check(!result.raw.some(item => item.ref.id === rawId), "Find withholds the message");
      for (const intent of /** @type {const} */ (["search", "context"])) {
        const { segments } = await read(tx => raw.raw(tx, selection, term, intent, { limit: 10 }));
        check(!segments.some(item => item.ref.id === rawId), "Raw candidates withhold the message");
      }
      if (input.context) check(!(await input.context(term)).includes(at.sessionId), "Context Read withholds the message");
    }
  }
  return { write, read, archive, anchor, component, capture, seed, correct, row, visible, hidden, gone, rearchive,
    insert, forget, suppress, card, service };
}

// The Postgres forget driver supplies the card store but omits the native Find port.
// Resolve the adapter from the running test, including when conformance is a file: copy.
/** @param {Fixture} input */
async function sentenceStorage(input) {
  const { storage, sessionHash } = input;
  if (storage.name !== "postgres" || storage.documentCardCandidates) return storage;
  const node = /** @type {{process?: {argv: string[]}}} */ (globalThis).process;
  check(node?.argv[1], "Postgres driver path required");
  const urlModule = "node:url";
  const { pathToFileURL } = await import(urlModule);
  const pg = await import(new URL("../src/index.mjs", pathToFileURL(node.argv[1])).href);
  /** @param {string} client @param {string} sessionId */
  const hashSessionKey = (client, sessionId) => sessionHash({ client, sessionId, messageId: address.messageId });
  // Raw and the search reader must share a lineage secret for source visibility.
  const options = { hashSessionKey, sessionKey: hashSessionKey, lineageSecret: crypto.randomUUID() };
  const documentCards = pg.createPostgresDocumentCardStore(options);
  const writes = { ...options, purgeCards: documentCards.purgeCards };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(writes);
  return { ...storage, documentCards, sessionLineage,
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    rawCorrections: pg.createPostgresRawCorrectionStore(options),
    memories: pg.createPostgresMemoryStore(writes), suppressions: pg.createPostgresSuppressionStore(options),
    capabilities: { ...storage.capabilities, documentCardSearch: true },
    documentCardCandidates: pg.createPostgresDocumentCardCandidates(options),
  };
}

/** @param {string} client @param {string} cited @param {string} action @param {string} body
 * @param {string} rows @param {boolean} corrections */
function sentenceCase(client, cited, action, body, rows, corrections) {
  const word = body === original ? "alder" : "cobalt";
  const title = `Alias sentence ${client} to ${cited}, ${action}, show ${word}, ${rows}, ${corrections ? "corrected" : "plain"}`;
  return /** @type {ForgetCase & { corrections: boolean }} */ ({
    title, corrections,
    async run(input) {
      const { scope } = input;
      const storage = await sentenceStorage(input);
      check(!corrections || storage.capabilities.rawCorrections, "Driver must skip cases requiring Raw corrections");
      const f = fixture({ ...input, storage });
      const at = { ...address, client };
      const citation = { ...address, client: cited };
      const archived = rows === "citation only" ? citation : at;
      if (corrections) {
        const member = await f.seed(archived, "jasper");
        await f.correct(member, "cobalt", "alder", member.first);
        await f.visible(archived);
      } else equal(await f.archive(archived, original), 1, "Archived explicit save");
      if (rows === "both") equal(await f.archive(citation, body), 1, "Archived citation");
      const retained = corrections && rows === "citation only" && await f.row(citation);
      const id = "specimen";
      const contentHash = "sha256:" + (await coreDigest(body)).value;
      const put = await f.write(tx => storage.documentCards.put(tx, scope, {
        id, scope, title: "Field notes", body, contentHash, date: null, origin: "manual",
        sourceMessage: null, sourceMemories: [], stale: [],
        sentences: [{ start: 0, end: body.length, source: citation }],
      }));
      equal(put.status, "inserted", "Stored sentence-only card");
      const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
      const ref = { type: /** @type {const} */ ("card"), id, scope, revision: 1, bodyRevision: 1 };
      const evidence = storage.capabilities.contextRead;
      const search = storage.capabilities.documentCardSearch;
      /** @param {boolean} visible */
      async function verify(visible) {
        /** @type {Record<string, unknown>} */
        const reads = { readCard: await f.service.readCard(scope, id) };
        if (evidence) {
          try {
            reads.fetchEvidence = await f.service.fetchEvidence(set, { refs: [ref], intent: "current" });
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "evidence_unavailable")) throw error;
            reads.fetchEvidence = error.code;
          }
        }
        if (search) reads.excerpt = (await f.service.find(scope, word, { kinds: ["card"], limit: 10 })).cards;
        const failures = [];
        for (const [name, result] of Object.entries(reads)) {
          const json = JSON.stringify(result);
          const count = json.split(word).length - 1;
          if (visible ? !json.includes(body) : count !== 0) failures.push(name + "=" + count);
        }
        check(!failures.length, `${word} expected ${visible ? "visible body" : "0 occurrences"}, got ${failures.join(", ")}`);
      }
      // SQL readers require a physical citation even before withdrawal.
      await verify(rows !== "receipt only" || storage.name === "memory");
      if (action.startsWith("text ")) {
        const text = action === "text jasper" ? intermediate : action === "text cobalt" ? corrected : original;
        const purge = await f.suppress({ ...scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
          mode: "exact", text: { digests: [await coreDigest(text)] } });
        const { rawDeleted, deletedSources } = await purge();
        check(rawDeleted > 0 && (!deletedSources || deletedSources.some(row => row.client === client && row.sessionId === at.sessionId &&
          row.messageId === at.messageId)), "Purged the turn by whole text");
      } else if (action !== "live") {
        const memory = await f.insert("New batteries arrived today.", [at]);
        if (action === "erase") check(await f.write(tx => storage.memories.erase(tx, scope, memory)), "Erased directly");
        else await f.forget(memory);
      }
      if (retained) equal(await f.row(citation), retained, "Alias withdrawal keeps the cited correction");
      const independent = client === "desktop" && cited === "mobile";
      await verify(action === "live" || independent);
      if (action === "forget" || action === "erase") {
        const listed = await f.service.listRawMessages(scope, page);
        equal(listed.items.map(row => row.client), independent ? [cited] : [],
          "Raw listing withholds the same addresses as the sentence read");
      }
    },
  });
}

export const ALIAS_SENTENCE_CASES = [
  ...[["mcp", "desktop"], ["desktop", "mcp"], ["mcp", "mobile"]].flatMap(([client, cited]) =>
    [
      sentenceCase(client, cited, "live", original, "both", false),
      sentenceCase(client, cited, "text alder", original, "both", false),
      ...["forget", "erase"].flatMap(action => [
        sentenceCase(client, cited, action, original, "both", false),
        ...["receipt only", "both", "citation only"].flatMap(rows =>
          [original, corrected].map(body => sentenceCase(client, cited, action, body, rows, true))),
      ]),
      ...["jasper", "alder", "cobalt"].map(version =>
        sentenceCase(client, cited, "text " + version, version === "cobalt" ? original : corrected, "both", true)),
    ]),
  ...["forget", "erase"].flatMap(action => [false, true].flatMap(corrections => [
    sentenceCase("mcp", "mcp", action, corrections ? corrected : original, "exact", corrections),
    sentenceCase("desktop", "mobile", action, corrections ? corrected : original, "both", corrections),
  ])),
];

/** @type {ForgetCase[]} */
export const RAW_CORRECTION_FORGET_CASES = [
  ...ALIAS_SENTENCE_CASES,
  ...[
    ["mcp", "desktop"], ["desktop", "mcp"], ["mcp", "mcp"], ["desktop", "mobile"],
  ].flatMap(([client, survivor]) => (client === survivor ? [false] : [false, true]).flatMap(both =>
    [original, corrected].map(excerpt => /** @type {ForgetCase} */ ({
      title: `Live receipt ${client} to ${survivor}, ${both ? "two rows" : "one row"}, excerpt ${excerpt === original ? "A" : "B"}`,
      async run(input) {
        const f = fixture(input);
        const { scope, storage } = input;
        const at = { ...address, client };
        const other = { ...address, client: survivor };
        await f.seed(at);
        if (both) await f.seed(other);
        const before = both && await f.row(other);
        const forgotten = await f.insert("New batteries arrived today.", [at]);
        const receipt = { ...other, excerpt };
        const id = await f.insert("The display is portable.", [receipt]);
        const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
        const refs = [{ type: /** @type {const} */ ("memory"), namespace: scope.namespace, id }];
        const hydrate = () => f.read(tx => storage.hydrate.hydrate(tx, set, refs, "read"));
        equal((await hydrate())[0]?.receipts?.length, 1, "Live receipt starts attached");
        await f.forget(forgotten);
        if (both) equal(await f.row(other), before, "Withdrawal leaves the other physical correction intact");
        const independent = survivor === "mobile";
        const [item] = await hydrate();
        check(item?.memory && storage.receiptRoles, "Surviving memory and role port exist");
        const roles = storage.receiptRoles;
        const { revision } = item.memory;
        const actual = await f.read(tx => roles.roles(tx, set, refs));
        const { contextRead } = storage;
        if (storage.capabilities.inspect && contextRead) {
          const detail = await f.service.inspect(scope, { memoryId: id });
          check(detail.mode === "item", "Inspect returns the live sibling");
          const [row] = await f.read(tx => contextRead.evidence(tx, set,
            [{ type: "memory", scope, id, revision }], "current"));
          check(row?.type === "memory", "Context Read returns the live sibling");
          const expected = independent ? [excerpt] : [];
          equal([detail.receipts.map(r => r.excerpt), detail.memory.receiptCount, row.receipts.map(r => r.excerpt)],
            [expected, expected.length, expected], "Inspect, count and evidence respect withdrawal");
        }
        equal([item.receipts?.length, actual.get(0)], independent ? [1, ["user"]] : [0, []],
          "Hydration and roles respect withdrawal");
      },
    })))),
  ...["sentence", "top-level", "hidden"].map(kind => /** @type {ForgetCase} */ ({
    title: "Receipt cleanup and card generation for " + kind + " citation",
    async run(input) {
      const f = fixture(input);
      const { scope, storage } = input;
      const { documentCards, contextRead } = storage;
      const turn = { client: "desktop", sessionId: "field", messageId: "report" };
      await f.seed(turn);
      /** @param {string} key @param {string} body @param {boolean} [cite] */
      async function manual(key, body, cite = false) {
        const contentHash = "sha256:" + (await coreDigest(body)).value;
        const result = await f.write(tx => documentCards.put(tx, scope, { id: key, scope, title: key, body,
          contentHash, date: null, origin: "manual", sourceMessage: null, sourceMemories: [], stale: [],
          sentences: cite ? [{ start: 0, end: body.length, source: turn }] : [] }));
        equal(result.status, "inserted", "Stored manual card");
        return key;
      }
      const card = kind === "sentence" ? await manual("specimen", corrected, true) : await f.card(turn);
      equal((await f.service.readCard(scope, card)).status, "found", "Cited card starts visible");
      const content = "New batteries arrived today.";
      // The memory card reader requires a finished capture for top-level receipt lineage.
      async function capturedMemory() {
        const { key, message } = f.capture(turn, original);
        const { capture } = storage;
        const { admit } = capture;
        check(admit, "Capture admission available");
        await f.write(tx => admit.call(capture, tx, key, [message]));
        const claim = await f.write(tx => capture.claim(tx, key, [message], { leaseMs: 60000 }));
        check(claim.status === "claimed", "Claimed the cited turn");
        const textHash = "sha256:" + (await coreDigest(content)).value;
        const result = await f.write(async tx => {
          await capture.assertEligible(tx, key, [0]);
          return capture.finish(tx, claim.token, [{ content, textHash, kind: "fact",
            confidence: 1, embedding: null, receipts: [{ ...turn, role: "user", occurredAtMs: 1200 }] }]);
        });
        return result.memories[0].id;
      }
      const id = contextRead && kind !== "sentence" ? await capturedMemory() : await f.insert(content, [turn]);
      if (kind === "hidden") {
        await f.write(tx => documentCards.hideWhere(tx, scope, { sourceMessage: turn }, "forget", { retainText: true }));
        equal((await f.service.readCard(scope, card)).status, "not_found", "Card already hidden");
      }
      const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
      const generation = async () => contextRead && (await f.read(tx => contextRead.snapshotState(tx, set, ["card"])))[0].card;
      const find = (/** @type {string} */ cursor = "") => f.service.find(scope, "cedar",
        { kinds: ["card"], limit: 1, cursors: cursor ? { card: cursor } : {} });
      let cursor;
      if (storage.documentCardCandidates && kind !== "hidden") {
        for (const key of ["first", "second", "third"]) await manual(key, "Cedar grove " + key);
        cursor = (await find()).layers.card?.nextCursor;
        check(cursor, "Unrelated cards provide a continuation");
      }
      if (kind !== "hidden") equal((await f.service.readCard(scope, card)).status, "found", "Visible before erase");
      const before = await generation();
      if (kind === "sentence") await f.forget(id);
      else check(await f.write(tx => storage.memories.erase(tx, scope, id)), "Erased directly");
      equal((await f.service.readCard(scope, card)).status, "not_found", "Citation removed");
      await input.checkPurgedCard(card);
      if (contextRead) {
        const after = await generation();
        const layer = cursor && (await find(cursor)).layers.card;
        if (cursor) equal(layer && layer.status === "unavailable" && layer.code, "cursor_stale", "Prior card cursor is stale");
        check(typeof before === "number" && typeof after === "number" &&
          (kind === "hidden" ? after === before : after > before), "Only visible removal advances generation");
      }
    },
  })),
  ...[false, true].flatMap(masked => [false, true].map(withdraw => /** @type {ForgetCase} */ ({
    title: (masked ? "Hide a masked match on " : "Purge a match on ") + (withdraw ? "withdrawn history" : "the second historical prefix"),
    async run(input) {
      const f = fixture(input);
      const word = masked ? "fixture@example.net" : withdraw ? "jasper" : "quartz";
      const member = await f.seed(address, withdraw ? word : "jasper");
      if (withdraw) await f.correct(member, "alder", "alder", member.first);
      else {
        const second = await f.correct(member, word, "alder", member.first);
        await f.correct(member, "cobalt", "alder", second);
      }
      const stored = await f.row(address);
      equal(stored?.applied?.text ?? null, withdraw ? null : corrected, "Expected final projection");
      const text = original.replace("alder", masked ? "[REDACTED]" : word);
      const purge = await f.suppress({ ...input.scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
        mode: "exact", text: { digests: [await coreDigest(text)], ...(masked && { maskedSpans: 1 }) } });
      equal((await purge()).rawDeleted, masked ? 0 : 1, "Only unmasked matches delete");
      if (masked) equal(await f.row(address), stored, "History remains intact");
      else await f.gone(member);
      await f.hidden(member);
    },
  }))),
  ...[false, true].flatMap(prior => /** @type {ForgetCase[]} */ ([
    { title: "A matching " + (prior ? "prior version" : "projection") + " blanks the admitted original", async run(input) {
      const f = fixture(input);
      const { capture } = input.storage;
      const { admit, load } = capture;
      check(admit && load, "Capture ledger is available");
      const { key, message } = f.capture(address, original);
      const other = { ...message, id: "other" };
      const conflict = { ...key, eventId: "conflict" };
      const different = { ...message, content: "A different specimen." };
      await f.write(async tx => {
        equal((await admit.call(capture, tx, key, [message, other])).status, "admitted", "Admitted original");
        equal((await admit.call(capture, tx, conflict, [different])).status, "admitted", "Admitted conflict");
      });
      const member = await f.seed(address, "jasper");
      if (prior) await f.correct(member, "cobalt", "alder", member.first);
      await f.forget(await f.insert(intermediate));
      await f.gone(member);
      equal((await f.read(tx => load.call(capture, tx, key)))?.messages, [{ ...message, content: "" }, other],
        "Only the corresponding admitted copy is blank");
      equal((await f.read(tx => load.call(capture, tx, conflict)))?.messages, [different], "Conflicting text survives");
    } },
    { title: "An edit fact alone fences " + (prior ? "history" : "B") + " in the original listing", async run(input) {
      const f = fixture(input);
      const member = await f.seed(address, "jasper");
      if (prior) await f.correct(member, "cobalt", "alder", member.first);
      await f.suppress({ ...input.scope, kind: "text", origin: "edit", actionId: crypto.randomUUID(),
        mode: "exact", text: { digests: [await coreDigest(intermediate)] } });
      equal((await f.service.listRawMessages(input.scope, page)).items, [], "Listing withholds A without a forget denial");
    } },
  ])),
  { title: "Oversized rebuilt Raw is invalid before storage", async run(input) {
    const f = fixture(input);
    await f.archive(address, original.padEnd(19_990, "x"));
    const { root } = await f.component(address);
    await rejects(() => f.correct(root, "x".repeat(20)), "invalid_input");
    await f.gone(root, true);
  } },
  { title: "Receipt cleanup preserves a corrected neighbor in the same session", async run(input) {
    const f = fixture(input);
    await f.seed();
    const neighbor = { ...address, messageId: "uncited" };
    await f.seed(neighbor, "walnut");
    const before = await f.row(neighbor);
    await f.forget(await f.insert("New batteries arrived today.", [address]));
    equal(await f.row(neighbor), before, "Uncited history survives");
    await f.visible(neighbor, original.replace("alder", "walnut"));
    equal(await f.read(tx => input.storage.rawCorrections.countBySessions(tx, input.scope, [address])), [1],
      "One active correction remains");
  } },
  { title: "Paged search checks one history batch at either page size", adapter: "postgres", async run(input) {
    const f = fixture(input);
    const { scope, storage, historyQueries } = input;
    check(historyQueries, "History counter available");
    for (let i = 0; i < 12; i++) await f.archive({ ...address, messageId: "hit-" + i }, original);
    await f.suppress({ ...scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
      mode: "exact", text: { digests: [await coreDigest("New batteries arrived today.")] } });
    const counts = [];
    for (const limit of [1, 12]) {
      const start = historyQueries();
      const result = await f.read(tx => storage.raw.raw(tx, { owner: scope.owner, namespaces: [scope.namespace] },
        "alder", "search", { limit, offset: 0 }));
      equal(result.segments.length, limit, "Returned requested page");
      counts.push(historyQueries() - start);
    }
    equal(counts, [1, 1], "Each page checks all twelve candidates once");
  } },
  ...[
    ["mcp", "desktop", false], ["desktop", "mcp", false], ["mcp", "desktop", true], ["desktop", "mobile", false],
  ].map(([client, target, both]) => /** @type {ForgetCase} */ ({
    title: "Receipt visibility from " + target + " to " + client + (both ? " with both rows" : ""),
    async run(input) {
      const f = fixture(input);
      const at = { ...address, client: String(client) };
      const receipt = { ...address, client: String(target) };
      await f.seed(at);
      if (both) await f.seed(receipt);
      const before = await f.row(at);
      await f.forget(await f.insert("New batteries arrived today.", [receipt]));
      equal(await f.row(at), before, "Other physical client retains B and history");
      if (both) equal((await f.row(receipt))?.steps ?? [], [], "Exact receipt loses corrections");
      if (client === "mcp" || target === "mcp") {
        equal(await f.service.readRawApplied(input.scope, { refs: [at] }), [{ status: "not_found" }], "Alias is hidden");
        equal((await f.service.listRawMessages(input.scope, page)).items, [], "Listing hides aliases");
      } else await f.visible(at);
    },
  })),
  { title: "Deleting over 500 messages cleans up the first and last corrections", async run(input) {
    const f = fixture(input);
    const first = await f.seed();
    const { key, message } = f.capture(address, original);
    const middle = Array.from({ length: 499 }, (_, index) => ({ ...message, id: "turn-" + index }));
    const { raw } = input.storage;
    equal((await f.write(tx => raw.archive(tx, key, middle))).archived, middle.length, "Archived the middle of the batch");
    const last = await f.seed({ ...address, messageId: "last" });
    const ids = [first.rawId, last.rawId];
    for (let i = 0; i < middle.length; i += 200) {
      const batch = middle.slice(i, i + 200).map(({ id }) => ({ ...address, messageId: id }));
      const rows = await f.read(tx => input.storage.rawCorrections.forAddresses(tx, input.scope, batch));
      for (const row of rows) {
        check(row, "Archived middle row");
        ids.push(row.rawId);
      }
    }
    const batches = await input.observeCleanup(async () => {
      equal((await f.write(tx => raw.deleteConversation(tx, input.scope, address))).rawDeleted, 501, "Deleted the entire batch");
    });
    equal(batches.map(batch => batch.length), [500, 1], "Cleanup respects the batch ceiling");
    equal(batches.flat().sort(), ids.sort(), "Each deleted ID appears exactly once");
    await f.gone(first);
    await f.gone(last);
  } },
  ...["deleteConversation", "eraseSessions"].map(method => /** @type {ForgetCase} */ ({
    title: method + " clears the history and honors the session's archive policy",
    async run(input) {
      const f = fixture(input);
      const member = await f.seed();
      const result = await f.write(tx => method === "deleteConversation" ?
        input.storage.raw.deleteConversation(tx, input.scope, address) : input.eraseSession(tx, address));
      equal(result.rawDeleted, 1, "Removed one message");
      await f.rearchive(member, method === "deleteConversation" || !!input.storage.sessionLineage);
    },
  })),
  ...[["original", original], ["current", corrected], ["earlier", intermediate]].map(([label, text]) => /** @type {ForgetCase} */ ({
    title: "A forget matching only the " + label + " whole text withholds and purges the message",
    async run(input) {
      const { scope } = input;
      const f = fixture(input);
      const foreign = fixture(input, input.other);
      const member = await f.seed(address, "jasper");
      await f.correct(member, "cobalt", "alder", member.first);
      const card = await f.card(address);
      const control = copy("control");
      const controlText = original.replace("sealed", "open");
      await f.seed(control, "walnut", controlText);
      await foreign.seed();
      await f.visible(address);
      const purge = await f.suppress({ ...scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
        mode: "exact", text: { digests: [await coreDigest(text)] } });
      await f.hidden(member);
      const result = await purge();
      equal([result.rawDeleted, result.deletedSources], [1, [{ ...address, role: "user", occurredAtMs: 1200 }]],
        "Only the matched source is returned, without internal IDs");
      await input.checkPurgedCard(card);
      await f.rearchive(member, false);
      await f.visible(control, controlText.replace("alder", "walnut"));
      await foreign.visible(address);
      equal((await foreign.row(address))?.steps.length, 1, "The other owner keeps the correction");
    },
  })),
  { title: "Masked-only matches on the original, applied and earlier text hide without deleting", async run(input) {
    const f = fixture(input);
    const contact = "fixture@example.net";
    const masked = original.replace("alder", "[REDACTED]");
    const first = copy("before");
    equal(await f.archive(first, original.replace("alder", contact)), 1, "Archived original contact");
    const { root: before } = await f.component(first);
    await f.correct(before, "cobalt", contact);
    const now = await f.seed(copy("current"), contact);
    const prior = await f.seed(copy("prior"), contact);
    await f.correct(prior, "cobalt", "alder", prior.first);
    const members = [before, now, prior];
    const snapshot = () => Promise.all(members.map(member => f.row(member.address)));
    const stored = await snapshot();
    const purge = await f.suppress({ ...input.scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
      mode: "exact", text: { digests: [await coreDigest(masked)], maskedSpans: 1 } });
    equal((await purge()).rawDeleted, 0, "Masked spellings never authorize deletion");
    equal(await snapshot(), stored, "Raw and all correction versions survive");
    for (const member of members) await f.hidden(member);
  } },
  { title: "Forgetting a memory removes both receipt corrections even with a live sibling", async run(input) {
    const { storage, scope } = input;
    const f = fixture(input);
    const shared = await f.seed();
    const card = await f.card(address);
    if (input.context) check((await input.context("cobalt")).includes(address.sessionId), "Context Read finds B before erasure");
    const second = await f.seed(copy("secondary"));
    const neighbor = copy("neighbor");
    await f.seed(neighbor, "walnut");
    const id = await f.insert("The scanner needs new batteries.", [address, second.address]);
    const sibling = await f.insert("The display is portable.", [address]);
    await f.visible(address);
    equal((await f.service.find(scope, "cobalt", { kinds: ["raw"], limit: 10 })).raw.length, 2, "Both receipts match B");
    await f.forget(id);
    await input.checkPurgedCard(card);
    check(await f.read(tx => storage.memories.get(tx, scope, sibling)), "Sibling memory remains live");
    for (const member of [shared, second]) {
      await f.hidden(member);
      if (storage.sessionLineage) await f.rearchive(member, true);
      else await f.gone(member, true);
    }
    await f.visible(neighbor, original.replace("alder", "walnut"));
    equal((await f.service.find(scope, "cobalt", { kinds: ["raw"], limit: 10 })).raw, [], "No indexed hit remains for B");
  } },
  { title: "Receipt denial and correction deletion roll back together", async run(input) {
    const { storage, scope } = input;
    const f = fixture(input);
    const member = await f.seed();
    const id = await f.insert("The log is signed.", [address]);
    const before = await f.row(address);
    let deletedInWrite = false;
    const rolledBack = await f.write(async tx => {
      check(await storage.memories.erase(tx, scope, id), "Erased receipt memory");
      deletedInWrite = (await storage.rawCorrections.applied(tx, scope, [member.rawId])).size === 0;
      throw new Error("rollback");
    }).catch(() => true);
    check(rolledBack && deletedInWrite, "Erase removes applied text before the write ends");
    equal(await f.row(address), before, "Rollback restores the complete correction");
    await f.visible(address);
    check(await f.read(tx => storage.memories.get(tx, scope, id)), "Rollback restores the memory");
    await f.forget(id);
    await f.gone(member, !storage.sessionLineage);
  } },
  { title: "Forget deletes copies that have a lineage record, and checks others against their own corrected text", async run(input) {
    const f = fixture(input);
    const match = copy("matching");
    const keep = copy("other");
    for (const at of [address, match, keep]) {
      equal(await f.archive(at, original), 1, "Archived a lineage member");
      await f.anchor(at);
    }
    const { root, members } = await f.component(address);
    equal(members.length, 3, "Both copies are proven members");
    const matched = members.find(row => row.address.sessionId === match.sessionId);
    const other = members.find(row => row.address.sessionId === keep.sessionId);
    check(matched && other, "Found both copies");
    const group = crypto.randomUUID();
    for (const member of members) await f.correct(member,
      member.rawId === matched.rawId ? "cobalt" : "walnut", "alder", null, group);
    await f.visible(match);
    const kept = await f.row(keep);
    await f.forget(await f.insert(corrected, [address]));
    await f.gone(root, !input.storage.sessionLineage);
    await f.hidden(matched);
    await f.gone(matched);
    // The memory cites the message that both are copies of. With proof of that, both go.
    if (input.storage.sessionLineage) return f.gone(other);
    equal(await f.row(keep), kept, "The unrelated copy retains its own rows");
    await f.visible(keep, original.replace("alder", "walnut"));
  } },
  ...[false, true].map(anchored => /** @type {ForgetCase} */ ({
    title: "Erasing a root keeps the " + (anchored ? "linked" : "independently visible") + " copy's rows",
    async run(input) {
      const { storage, scope } = input;
      const f = fixture(input);
      const other = copy("copy");
      const root = await f.seed();
      if (anchored) await f.anchor(address);
      equal(await f.archive(other, original), 1, "Archived a copy");
      await f.anchor(other);
      const { members } = await f.component(address);
      equal(members.length, 2, "Proven member in another session");
      const [step] = (await f.row(address))?.steps ?? [];
      await f.correct(members[1], "cobalt", "alder", null, step.groupId);
      const kept = await f.row(other);
      const card = await f.card(other);
      await f.visible(other);
      await f.write(tx => storage.raw.deleteConversation(tx, scope, address));
      await f.gone(root);
      equal(await f.row(other), kept, "Session deletion preserves the other member's applied text and steps");
      const listed = (await f.service.listRawMessages(scope, page)).items;
      const rawVisible = listed.some(row => row.ref.id === members[1].rawId);
      equal(rawVisible, !anchored || !storage.sessionLineage, "The original retains the adapter's lineage visibility");
      if (rawVisible) await f.visible(other);
      else await f.hidden(members[1]);
      equal((await f.service.readCard(scope, card)).status, anchored ? "not_found" : "found",
        "A card hidden by its denied root cannot surface B");
    },
  })),
  { title: "An overlapping span purge removes the correction with the original", adapter: "memory", async run(input) {
    const f = fixture(input);
    const member = await f.seed();
    const start = original.indexOf("alder");
    const purge = await f.suppress({ ...input.scope, kind: "rawSpan", origin: "forget", actionId: crypto.randomUUID(),
      sessionKeyHash: input.sessionHash(address), messageKey: address.messageId, startUtf16: start + 1, endUtf16: start + 5,
      contentDigest: (await coreDigest("lder")).value });
    equal((await purge()).rawDeleted, 1, "Span removed the message");
    await f.rearchive(member, true);
  } },
  { title: "Undoing an import permits a clean archive at the same address", adapter: "postgres", async run(input) {
    const { storage, scope } = input;
    const { imports } = storage;
    const { admit } = storage.capture;
    check(imports && admit, "Import and capture stores are present");
    const f = fixture(input);
    const at = { client: "provider", sessionId: "batch:document", messageId: "document" };
    const { key, message } = f.capture(at, original);
    equal((await f.write(tx => admit(tx, key, [message]))).status, "admitted", "Admitted import");
    const member = await f.seed(at);
    const result = await f.write(tx => imports.undo(tx, scope, { client: at.client, importId: "batch" }, null));
    equal(result.rawDeleted, 1, "Undo removed a Raw message");
    await f.rearchive(member, false);
  } },
];
