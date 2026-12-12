import { coreDigest } from "@cairn-ink/core";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { contextReadTestService } from "./context-read-cases.mjs";
import { check, equal } from "./support.mjs";

/** @import { SuppressionFact } from "@cairn-ink/core" */
/** @import { RawCorrectionAddress, RawCorrectionMember, Scope, StorageAdapter, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {StorageAdapter<StoredDocumentCardRecord>} Adapter */
/** @typedef {{
 * storage: Adapter & Required<Pick<Adapter, "raw" | "rawCorrections" | "documentCards">>, scope: Scope, other: Scope,
 * sessionHash(address: RawCorrectionAddress): string, checkPurgedCard(id: string): Promise<void>,
 * eraseSession(tx: Tx, address: RawCorrectionAddress): Promise<{rawDeleted: number}>,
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
    const expectedVersion = amends ? 1 : 0;
    const saveId = saveIdFor(member.address);
    await write(async tx => {
      const result = await store.write(tx, scope, { groupId, members: [{ ...member, expectedVersion,
        step: { correctionId, start, end: start + before.length, after, createdAtMs: 2000 - expectedVersion, amends, state: "active" } }] });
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

/** @type {ForgetCase[]} */
export const RAW_CORRECTION_FORGET_CASES = [
  { title: "Deleting over 500 messages cleans up the first and last corrections", async run(input) {
    const f = fixture(input);
    const first = await f.seed();
    const { key, message } = f.capture(address, original);
    const middle = Array.from({ length: 499 }, (_, index) => ({ ...message, id: "turn-" + index }));
    const { raw } = input.storage;
    equal((await f.write(tx => raw.archive(tx, key, middle))).archived, middle.length, "Archived the middle of the batch");
    const last = await f.seed({ ...address, messageId: "last" });
    equal((await f.write(tx => raw.deleteConversation(tx, input.scope, address))).rawDeleted, 501, "Deleted the entire batch");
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
    if (input.context) check((await input.context("cobalt")).includes(address.sessionId), "Context Read finds B before erasure");
    const second = await f.seed(copy("secondary"));
    const neighbor = copy("neighbor");
    await f.seed(neighbor, "walnut");
    const id = await f.insert("The scanner needs new batteries.", [address, second.address]);
    const sibling = await f.insert("The display is portable.", [address]);
    await f.visible(address);
    equal((await f.service.find(scope, "cobalt", { kinds: ["raw"], limit: 10 })).raw.length, 2, "Both receipts match B");
    await f.forget(id);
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
  { title: "Forget checks surviving lineage copies against their own corrected text", async run(input) {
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
    check(matched, "Found matching copy");
    const group = crypto.randomUUID();
    for (const member of members) await f.correct(member,
      member.rawId === matched.rawId ? "cobalt" : "walnut", "alder", null, group);
    await f.visible(match);
    const kept = await f.row(keep);
    await f.forget(await f.insert(corrected, [address]));
    await f.gone(root, !input.storage.sessionLineage);
    await f.hidden(matched);
    await f.gone(matched);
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
