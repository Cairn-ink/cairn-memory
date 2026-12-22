import { CoreError, allDigests, factIncarnationBody } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { message, extract, firstDay, nextDay, plan, update } from "./capture-documents-support.mjs";
import { check, equal, caught } from "./support.mjs";

/** @import { CaptureMessage, DocumentCardSourceMessage, StorageAdapter, StoredDocumentCardRecord } from "@cairn-ink/core/ports" */
export const races = ["f1", "f2", "f3", "f3-forgotten", "f4", "f5", "f6", "f7", "f8", "f9-id", "f9-role", "f9-order", "f-doc",
  "receipt", "raw-tamper", "raw-tamper-id", "card-tamper", "card-rewritten", "zero-survivor", "empty-raw", "empty-card", "raw-direct",
  "amend-valid", "amend-tamper", "amend-foreign", "amend-direct", "amend-forget-before", "amend-forget-after", "amend-text-forget", "t1", "t2", "t3", "t3-false", "t4", "control"];
/** Cases that hand the adapter a Raw or card source Core withdrew. Every adapter refuses the batch. */
const tampered = ["receipt", "raw-tamper", "raw-tamper-id", "card-tamper", "card-rewritten", "empty-raw", "empty-card"];
/** A message of an earlier event in the race session: visible Raw, no denial, absent from the race outbox. */
const foreign = message("foreign", "The pump is serviced on Fridays.", nextDay);
const fact = "Every automobile must stop before entering tunnels.";
const second = message("target", fact);
/** Message 2 as a document the router would file as a card, carrying the forgotten sentence. */
const documentSecond = message(second.id, "Remember this tunnel plan. " + (fact + " ").repeat(7).trimEnd());
const clean = "The hatch opens every morning.";
const sibling = "The glasshouse uses a thermometer.";
const mixed = "The hatch and glasshouse share a key.";
const author = /** @type {const} */ ({ kind: "mcp", client: null, sessionId: null });
// The amendment sentence (detection's new value). Only amend-text-forget differs from the quote,
// so forgetting it writes a text fact that no captured address carries.
const rewritten = "The hatch opening moved to ten each morning.";
const page = { cursor: null, limit: 20 };

/** Run one race case. `leaseProofs` marks an adapter whose finish compares every slot with the lease
 * (Postgres). There a changed slot fails the whole batch unless it was cleared with a durable denial or fence.
 * The memory and SQLite finishes rely on Core withdrawing changed slots, so the clean messages still commit.
 * @param {string} name
 * @param {{storage: StorageAdapter<StoredDocumentCardRecord>, owner: string, leaseProofs: boolean,
 *   sessionKey?: (client: string, sessionId: string) => string, sql?: () => number,
 *   change: (edit: (messages: CaptureMessage[]) => void) => Promise<void>}} fixture */
export async function checkRace(name, { storage: base, owner, change, sessionKey, sql, leaseProofs }) {
  const scope = { owner, namespace: null };
  const event = { client: "capture", sessionId: name === "f5" ? "mcp-save:one" : "session", eventId: "race" };
  const { uow, capture, raw, documentCards } = base;
  const { load, deniedModelPositions, prepareSourceDenials } = capture;
  check(load && raw && documentCards && deniedModelPositions && prepareSourceDenials, "race ports");
  const timed = name.startsWith("t");
  const partial = ["f1", "f2", "f6", "f-doc", "receipt"].includes(name);
  const prior = name === "f1";
  const expectRetry = !leaseProofs && ["f1", "f2", "f3", "f3-forgotten", "f6", "f8", "f9-id"].includes(name);
  /** @type {unknown[]} */
  const requests = [];
  let active = false, changed = false, modelCalls = 0, preparations = 0, checks = 0, forgetAtAmend = 0;
  /** @type {string[]} */
  const reasons = [];
  /** @type {import("@cairn-ink/core/ports").CaptureKey | undefined} */
  let claimKey;
  /** @type {any} */
  let injectedCard;
  /** @type {any[] | undefined} */
  let firstAmend;
  /** @type {string[]} */
  const leases = [], writes = /** @type {string[]} */ ([]);
  /** @type {boolean[]} */
  const retries = [];
  /** @type {StorageAdapter<StoredDocumentCardRecord>} */
  const storage = {
    ...base,
    uow: { ...uow, run(id, options, work) {
      // amend-text-forget: after verification Core rechecks the texts in one pause-locked transaction, then writes the
      // amendment in the next. The forget lands between the two.
      if (!forgetAtAmend || !options?.pauseLock || --forgetAtAmend > 0) return uow.run(id, options, work);
      return allDigests(rewritten).then(digests => recordFact({ kind: "text", mode: "exact", text: { digests, keyId: null } }))
        .then(() => uow.run(id, options, work));
    } },
    capture: { ...capture,
      async claim(...args) {
        const result = await capture.claim(...args);
        if (active && result.status === "claimed") leases.push(result.token);
        if (active) claimKey = args[1];
        return result;
      },
      async prepareSourceDenials(...args) {
        if (active) preparations++;
        return prepareSourceDenials(...args);
      },
      async deniedModelPositions(...args) {
        if (active) checks++;
        return deniedModelPositions(...args);
      },
      async abandon(...args) {
        if (active) retries.push(args[2].retryable);
        return capture.abandon(...args);
      },
      async finish(tx, token, items, options) {
        if (active) writes.push(...items.flatMap(item => item.receipts.map(r => "receipt:" + r.messageId)));
        if (active && name === "receipt") {
          check(items.length === 1, "clean item reaches adapter");
          return capture.finish(tx, token, [{ ...items[0], receipts: items[0].receipts.map(r => ({ ...r, messageId: second.id })) }], options);
        }
        const finished = await capture.finish(tx, token, items, options);
        // Core finished with nothing selected. A later write in the same transaction cites the forgotten message.
        if (active && name === "empty-raw" && claimKey && raw) await raw.archive(tx, claimKey, [second]);
        if (active && name === "empty-card" && documentCards) await documentCards.put(tx, scope, injectedCard);
        return finished;
      },
    },
    raw: { ...raw, async archive(...args) {
      if (active) writes.push(...args[2].map(m => "raw:" + m.id));
      // Append the withdrawn message as it was admitted.
      if (active && name.startsWith("raw-tamper")) args[2] = [...args[2], second];
      return raw.archive(...args);
    } },
    documentCards: { ...documentCards, async put(...args) {
      if (active) writes.push("card:" + args[2].sourceMessage?.messageId);
      if (active && (name === "card-tamper" || name === "card-rewritten") && args[2].sourceMessage) {
        /** @param {DocumentCardSourceMessage} source */
        const withdrawn = source => ({ ...source, messageId: second.id });
        args[2] = { ...args[2], sourceMessage: withdrawn(args[2].sourceMessage),
          sentences: args[2].sentences.map(sentence => ({ ...sentence, source: withdrawn(sentence.source) })) };
      }
      return documentCards.put(...args);
    },
    async amend(...args) {
      // Point a verified amendment at the message Core withdrew.
      if (active && name === "amend-tamper") args[3] = { ...args[3], sourceMessage: { ...args[3].sourceMessage, messageId: second.id } };
      if (active && name === "amend-foreign") args[3] = { ...args[3], sourceMessage: { ...args[3].sourceMessage, messageId: foreign.id } };
      if (active) amendmentId = args[3].amendmentId;
      if (active) firstAmend ??= args;
      const outcome = await documentCards.amend(...args);
      if (active) amended.push(outcome.status);
      return outcome;
    } },
  };
  /** @type {string[]} */
  const amended = [];
  let parentCardId = "", amendmentId = "";
  let savedId = "";
  /** Save a copy of the text and forget it: a text fact, plus a durable denial on any captured address that carries it.
   * @param {string} text */
  async function forgetText(text) {
    const saved = await service.save(scope, text, author, "fact");
    check(saved.status === "saved", "amendment text seed");
    equal((await service.forget(scope, saved.item.id, author)).status, "forgotten", "forget the amendment text");
  }
  const forgetUpdate = () => forgetText(update);
  /** What the card read, search and context read return for the parent card, as text. */
  async function parentReads() {
    const store = documentCards;
    if (!store) throw new Error("document cards");
    const card = await uow.run(owner, { readOnly: true }, tx => store.get(tx, scope, parentCardId));
    const read = await service.readCard(scope, parentCardId);
    const found = await service.find(scope, "hatch", { kinds: ["card"], limit: 20 });
    // Some drivers declare Context Read without wiring its store; their reads say "unavailable".
    const context = await Promise.resolve(service.readContext?.({ owner, namespaces: [null], accessGenerations: [1] },
      { query: "hatch", types: ["card"], intent: "current", semantic: false }) ?? "unavailable")
      .catch((/** @type {unknown} */ error) => {
        if (error instanceof Error && error.message === "capability_unavailable") return "unavailable";
        throw error;
      });
    const text = (/** @type {unknown} */ value) => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v) ?? "";
    return { card, reads: { card: text(card), read: text(read), search: text(found), context: text(context) } };
  }
  /** Write one forget fact directly, outside the forget flow.
   * @param {Record<string, unknown>} fields */
  async function recordFact(fields) {
    const suppressions = base.suppressions;
    if (!suppressions) throw new Error("suppressions");
    const fact = /** @type {import("@cairn-ink/core").SuppressionFact} */ (
      /** @type {unknown} */ ({ ...scope, actionId: "race-" + name, origin: "forget", ...fields }));
    const incarnation = await assemblyClock().sha256Hex(factIncarnationBody(fact));
    await uow.run(owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, incarnation));
  }
  /** A port caller, not Core, selects only message 1, then archives both messages in the finish transaction.
   * Message 2 is unchanged since the lease but carries an already forgotten sentence. The batch commits, and the
   * adapter's own denial hides message 2 on every read. */
  async function directArchive() {
    const forgotten = "The spare brass key sits under the blue flowerpot.";
    const { admit, claim: leaseClaim, assertEligible, finish } = capture;
    const archive = raw, read = load, denied = deniedModelPositions;
    if (!admit || !leaseClaim || !assertEligible || !finish || !archive || !read || !denied) throw new Error("direct ports");
    await forgetText(forgotten);
    const carrier = message("carrier", "The shed is locked. " + forgotten, nextDay);
    const batch = [plan, carrier];
    const key = { scope, ...event, eventId: "direct", payloadDigest: await assemblyClock().sha256Hex("direct") };
    const token = await uow.run(owner, { pauseLock: true }, async tx => {
      equal((await admit(tx, key, batch)).status, "admitted", "direct admission");
      const claim = await leaseClaim(tx, key, batch, { leaseMs: 60_000 });
      if (claim.status !== "claimed") throw new Error("direct claim " + claim.status);
      return claim.token;
    });
    await uow.run(owner, { pauseLock: true }, async tx => {
      await assertEligible(tx, key, [0]);
      equal((await finish(tx, token, [])).memories, [], "direct finish");
      await archive.archive(tx, key, batch);
    });
    const rows = (await service.listRawMessages(scope, page)).items.map(row => row.messageId);
    check(rows.includes(plan.id) && !rows.includes(carrier.id), "Raw list " + JSON.stringify(rows));
    const admission = await uow.run(owner, { readOnly: true }, tx => read(tx, key));
    check(admission, "direct admission stored");
    if (admission) {
      equal(await uow.run(owner, { readOnly: true }, tx => denied(tx, admission.key,
        [message(carrier.id, "Innocent copy.")])), [0], "durable address denial");
    }
    const text = (/** @type {unknown} */ value) => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v) ?? "";
    const outputs = {
      find: await service.find(scope, "flowerpot", { kinds: ["memory", "raw", "card"], limit: 20 }),
      recall: await service.recall(scope, "flowerpot", { ...page, mode: "search" }),
      recent: await service.recent(scope, page),
      export: await service.exportMemories(scope, page),
      raw: await service.listRawMessages(scope, page),
      context: await Promise.resolve(service.readContext?.({ owner, namespaces: [null], accessGenerations: [1] },
        { query: "flowerpot", types: ["memory", "card"], intent: "current", semantic: false }) ?? "unavailable")
        .catch((/** @type {unknown} */ error) => {
          if (error instanceof Error && error.message === "capability_unavailable") return "unavailable";
          throw error;
        }),
    };
    for (const [surface, output] of Object.entries(outputs)) {
      check(!text(output).includes("flowerpot") && !text(output).includes(carrier.id), "forgotten text absent from " + surface);
    }
  }
  /** The adapter alone refuses evidence Core never sends: an unreadable outbox slot, and a capture from another scope. */
  async function directAmendments() {
    const store = documentCards;
    check(store && firstAmend && claimKey, "first amendment");
    if (!store || !firstAmend || !claimKey) return;
    const [, , , amendment, options] = firstAmend;
    const write = (/** @type {string} */ suffix, /** @type {any} */ capture) => uow.run(owner, { pauseLock: true }, tx =>
      store.amend(tx, scope, parentCardId, { ...amendment, amendmentId: amendment.amendmentId + suffix }, { capture }));
    // The amendment's own slot loses its text without a denial or fence.
    await change(messages => { messages[0] = { ...messages[0], content: /** @type {any} */ (null) }; });
    equal(await write("-null", options.capture), { status: "hidden_card" }, "unreadable slot refuses");
    // Another namespace holds a clean outbox with the same client, session and message ID.
    const elsewhere = { owner, namespace: "elsewhere" };
    const other = { ...event, eventId: "elsewhere" };
    const admitted = await service.enqueueCapture(elsewhere, { ...other, messages: [message("fresh", update, nextDay)] })
      .then(result => result.status, error => error?.message);
    // Postgres keeps captures in the personal namespace only. The local adapters must accept the second namespace.
    if (!leaseProofs || admitted === "accepted") {
      equal(admitted, "accepted", "second namespace admission");
      const read = load;
      if (!read) throw new Error("capture load");
      const stored = await uow.run(owner, { readOnly: true }, tx => read(tx, { scope: elsewhere, ...other }));
      check(stored?.key, "stored capture key");
      equal(await write("-scope", stored?.key), { status: "hidden_card" }, "another scope refuses");
    } else console.log("AMEND-DIRECT no second namespace:", admitted);
    const card = await uow.run(owner, { readOnly: true }, tx => store.get(tx, scope, parentCardId));
    const ids = card?.amendments.map(({ amendmentId: id }) => id) ?? [];
    check(!ids.some(id => id !== amendment.amendmentId), "no refused amendment on the card " + JSON.stringify(ids));
  }
  async function intervene() {
    changed = true;
    if (name === "f7") {
      const rawStore = raw;
      if (!rawStore) throw new Error("raw delete");
      await uow.run(owner, { pauseLock: true }, tx => rawStore.deleteConversation(tx, scope, event));
    } else if (["f3", "f8", "f4", "card-rewritten"].includes(name)) {
      // card-rewritten: message 2 keeps its ID, role and time but holds other text, and a card cites it.
      await change(messages => {
        messages[1].content = name === "f3" || name === "card-rewritten" ? "Different text." : "";
        if (name === "f4") messages[0].content = "";
      });
    } else {
      equal((await service.forget(scope, savedId, author)).status, "forgotten", "forget during embedding");
      // A durable denial exists, so only the non-empty change can refuse the batch.
      if (name === "f3-forgotten") await change(messages => { messages[1].content = "Different text."; });
      if (name.startsWith("f9") || name === "raw-tamper-id") await change(messages => {
        if (name === "f9-id" || name === "raw-tamper-id") messages[1].id = "replacement";
        if (name === "f9-role") messages[1].role = "assistant";
        if (name === "f9-order") messages.reverse();
      });
    }
  }
  const service = createMemoryService({
    storage, clock: assemblyClock(), config: { documentCards: { enabled: true, amendments: name.startsWith("amend") } },
    ...((name.startsWith("amend") || name === "raw-direct") && { contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly }),
    documentCardSessionKey: ({ client, sessionId }) => sessionKey?.(client, sessionId) ?? sessionId,
    diagnostics: event => { if (active) reasons.push(event.reason); },
    tokens: { countTokens: () => 1 }, gate: { async assertOpen() {} },
    model: { model: "fixture", countTokens: () => 1, contextWindow: 32768,
      async call(_stage, request) {
        if (!active) return { items: [extract(sibling)] };
        modelCalls++;
        requests.push(/** @type {{ messages: unknown[] }} */ (request.input).messages);
        if (changed && modelCalls > 1 && !timed) {
          const input = /** @type {{ messages: { content: string }[] }} */ (request.input);
          equal(input.messages.map(m => m.content), [name.startsWith("amend") ? update : plan.content],
            "only the intact message can be retried");
          return { items: [extract(clean)] };
        }
        if (timed && name !== "t2" && modelCalls === 1) throw new CoreError("model_timeout");
        if (name === "f5") return { items: [extract(sibling)] };
        if (name === "zero-survivor") {
          // The window already took message 1 out of the request, so message 2 is position 0 here.
          await intervene();
          return { items: [extract(clean)] };
        }
        return { items: [extract(expectRetry ? "The earlier hatch schedule." : clean), extract(name === "t2" ? fact : sibling, [1]), extract(mixed, [0, 1])] };
      },
      async detectChanges() {
        return { changes: [{ card_id: parentCardId, quote: update, new_value: name === "amend-text-forget" ? rewritten : update }] };
      },
      async verifyChange() {
        // After commit and before the amendment write.
        if (active && name === "amend-forget-before") await forgetUpdate();
        if (active && name === "amend-text-forget") forgetAtAmend = 2;
        return { applies: true, line: name === "amend-text-forget" ? rewritten : update };
      },
    },
    embedder: { dimensions: 1536, model: "fixture", async embed(texts) {
      if (active && name === "t2" && modelCalls === 1) throw new CoreError("model_timeout");
      if (active && !timed && !changed && name !== "control") await intervene();
      return texts.map(text => {
        const vector = new Float32Array(1536);
        vector[[clean, sibling, mixed, fact].indexOf(text) + 1] = 1;
        return vector;
      });
    } },
  });
  if (name.startsWith("amend") || name === "empty-card") {
    // An earlier session's card that the race capture amends after commit.
    const earlier = { client: "capture", sessionId: "cards", eventId: "earlier-card" };
    await service.enqueueCapture(scope, { ...earlier, messages: [plan] });
    equal((await service.runCapture(scope, earlier)).status, "done", "parent card capture");
    parentCardId = (await uow.run(owner, { readOnly: true }, tx => documentCards.list(tx, scope)))[0]?.id ?? "";
    check(parentCardId, "parent card");
    if (name === "empty-card") {
      // A copy of that card under a fresh ID, citing the race session's forgotten message.
      const { amendments: _, ...card } = /** @type {StoredDocumentCardRecord} */ (
        await uow.run(owner, { readOnly: true }, tx => documentCards.get(tx, scope, parentCardId)));
      const at = { client: event.client, sessionId: event.sessionId, messageId: second.id };
      injectedCard = { ...card, id: (parentCardId[0] === "0" ? "1" : "0") + parentCardId.slice(1), sourceMessage: at,
        sentences: card.sentences.map(sentence => ({ ...sentence, source: at })) };
    }
  }
  if (name === "amend-foreign") {
    await service.enqueueCapture(scope, { ...event, eventId: "foreign", messages: [foreign] });
    equal((await service.runCapture(scope, { ...event, eventId: "foreign" }, { archiveMessageIds: [foreign.id] })).status,
      "done", "foreign event");
  }
  if (prior) {
    const earlier = { ...event, eventId: "earlier" };
    await service.enqueueCapture(scope, { ...earlier, messages: [second] });
    equal((await service.runCapture(scope, earlier, { archiveMessageIds: [] })).status, "done", "prior");
  }
  if (name === "raw-direct") return directArchive();
  const recent = async () => (await service.recent(scope, page)).items;
  const original = (await recent())[0];
  if (prior) equal(original?.text, sibling, "sibling visible before forget");
  // card-rewritten forgets nothing, so it seeds no memory.
  if ((partial || tampered.includes(name) || ["f5", "f3-forgotten", "zero-survivor", "t2", "empty-raw", "empty-card"].includes(name) ||
      name.startsWith("f9") || name.startsWith("amend")) && name !== "card-rewritten") {
    // f-doc forgets message 2's whole text, so the forget clears that slot as in f1.
    const saved = await service.save(scope, name === "f-doc" ? documentSecond.content : fact, author, "fact");
    check(saved.status === "saved", "seed");
    savedId = saved.item.id;
    // t2 and the empty cases forget before the claim. In the empty cases message 2 is the only, now blank, slot.
    if (name === "t2" || name.startsWith("empty")) await service.forget(scope, savedId, author);
  }
  if (name === "f9-id") {
    // Even the substitute address has a denial, isolating the identity check.
    await service.enqueueCapture(scope, { ...event, eventId: "substitute", messages: [message("replacement", fact)] });
  }
  // An unrelated forget gives Core's source preparation a handle, so a retry that reused it would be seen.
  if (name === "t1") await forgetText("The pantry light stays on at night.");
  const start = performance.now(), before = sql?.() ?? 0;
  const messages = name === "f5" || name.startsWith("empty") ? [second] : name === "zero-survivor" ? [plan, message(second.id, fact, nextDay)] :
    name.startsWith("amend") ? [message("fresh", update, nextDay), message(second.id, fact, nextDay)] :
    [plan, name === "t2" ? message(second.id, "The lake is frozen.") : name === "f-doc" ? documentSecond : second];
  equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted", "race admission");
  if (name === "zero-survivor") {
    // After admission and before the claim, a window fact covers message 1's time only. Message 1 stays in the outbox.
    await recordFact({ kind: "window", client: event.client, window: { startMs: firstDay - 1, endMs: firstDay + 1 } });
  }
  active = true;
  if (name === "t4") {
    const error = await caught(() => service.runCapture(scope, event, { retryableTimeout: /** @type {any} */ ("yes") }));
    check(error instanceof Error && error.message === "invalid_input", "invalid option");
    equal(leases, [], "no lease");
    return;
  }
  const options = timed ? name === "t3" ? undefined : { retryableTimeout: name !== "t3-false" } :
    { archiveMessageIds: messages.map(m => m.id) };
  const result = await service.runCapture(scope, event, options);
  if (sql && ["control", "f2"].includes(name)) console.log("COST", name, sql() - before, performance.now() - start);
  if (timed) {
    equal(result, { status: "failed", code: "model_timeout" }, "timeout result " + JSON.stringify(result));
    equal(retries, [name === "t1"], "retry policy");
    const first = { preparations, checks };
    const next = await service.runCapture(scope, event, options);
    if (name === "t1") {
      equal(next.status, "done", "retry completes");
      check(leases.length === 2 && leases[0] !== leases[1] && modelCalls === 2, "fresh lease and model call");
      check(first.preparations > 0 && preparations === 2 * first.preparations && checks > first.checks, "fresh checks");
    } else equal([leases.length, modelCalls], [1, 1], "terminal timeout");
    return;
  }
  if (name === "control") return equal(result.status, "done", "ordinary capture");
  if (name.startsWith("empty")) {
    equal(result, { status: "failed", code: "suppressed" }, "refuse " + JSON.stringify(result));
    const rows = (await service.listRawMessages(scope, page)).items;
    const cards = await uow.run(owner, { readOnly: true }, tx => documentCards.list(tx, scope));
    check(!rows.some(row => row.messageId === second.id) &&
      !cards.some(card => card.sourceMessage?.messageId === second.id), "nothing cites the forgotten message");
    return;
  }
  check(changed, "intervention ran");
  if (expectRetry) {
    equal(requests, [messages.map(({ content, role }, index) => ({ index, role, content })),
      [{ index: 0, role: plan.role, content: plan.content }]], "retry the intact turn exactly once");
  }
  if (name.startsWith("amend")) {
    // A refused amendment leaves the committed capture done and writes nothing.
    equal(result.status, "done", "capture stays done " + JSON.stringify(result));
    if (name === "amend-valid" || name === "amend-forget-after" || name === "amend-direct") {
      equal(amended, ["inserted"], "amendment written");
      const { card, reads } = await parentReads();
      equal(card?.amendments.map(({ sentence, quote }) => [sentence, quote]), [[update, update]], "amendment stored");
      // Which read surfaces show a stored amendment at all (the positive control for the checks below).
      console.log("AMEND-SURFACES", name, JSON.stringify(Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, v.includes(update)]))));
      equal(reasons.filter(reason => reason.startsWith("amend")), [], "no amendment diagnostic");
      if (name === "amend-valid") return;
      if (name === "amend-direct") return directAmendments();
      await forgetUpdate();
    } else if (name === "amend-tamper" || name === "amend-foreign") {
      equal(amended, ["hidden_card"], "adapter refuses the amendment");
      check(reasons.includes("amendment_refused"), "refusal diagnostic " + JSON.stringify(reasons));
    } else if (name === "amend-text-forget") {
      equal(amended, [], "text recheck refuses before the adapter " + JSON.stringify([amended, reasons, forgetAtAmend]));
      check(reasons.includes("amendment_text_withheld"), "text diagnostic " + JSON.stringify(reasons));
    } else check(amended.every(status => status === "hidden_card"), "no amendment written " + JSON.stringify(amended));
    console.log("AMEND-DIAG", name, JSON.stringify(amended), JSON.stringify(reasons));
    const { card, reads } = await parentReads();
    check(card, "parent card stays");
    equal(card?.amendments.filter(({ sentence, quote }) => sentence || quote) ?? [], [], "no amendment text on the card");
    for (const [surface, text] of Object.entries(reads)) {
      check(!text.includes(update) && !text.includes(rewritten) &&
        !(amendmentId && text.includes(amendmentId) && (name === "amend-tamper" || name === "amend-foreign")),
        "amendment absent from " + surface);
    }
    return;
  }
  const rows = (await service.listRawMessages(scope, page)).items;
  const cards = await uow.run(owner, { readOnly: true }, tx => documentCards.list(tx, scope));
  if (tampered.includes(name) || (!partial && leaseProofs)) {
    equal(result, { status: "failed", code: "suppressed" }, "refuse " + JSON.stringify(result));
    equal([rows, await recent(), cards], [[], [], []], "no writes");
    return;
  }
  if (!partial) {
    // Core withdrew every changed slot. Only an unchanged message 1 commits.
    const kept = ["f4", "f5", "f7", "f9-order", "zero-survivor"].includes(name) ? [] : [plan.id];
    equal(result.status, "done", "withdrawn slot " + JSON.stringify(result));
    equal(writes.sort(), kept.flatMap(id => ["card:" + id, "raw:" + id, "receipt:" + id]), "only unchanged sources reach writes " + JSON.stringify(writes));
    equal(rows.map(row => row.messageId), kept, "raw survivor");
    equal(cards.map(card => card.sourceMessage?.messageId), kept, "card survivor");
    equal((await recent()).map(item => item.text), kept.length ? [clean] : [], "no memory from a withdrawn slot");
    return;
  }
  equal(result.status, "done", "surviving capture " + JSON.stringify(result));
  equal(writes.sort(), ["card:plan", "raw:plan", "receipt:plan"], "only clean sources reach writes " + JSON.stringify(writes));
  equal(rows.map(row => row.messageId), [plan.id], "raw survivor");
  equal(cards.map(card => card.sourceMessage?.messageId), [plan.id], "card survivor");
  equal((await recent()).map(item => item.text), [clean], "no mixed or sibling memory");
  const admission = await uow.run(owner, { readOnly: true }, tx => load(tx, { scope, ...event }));
  check(admission && admission.messages[1].content === "", "cleared slot");
  equal(await uow.run(owner, { readOnly: true }, tx => deniedModelPositions(tx, admission.key,
    [message(second.id, "Innocent copy.")])), [0], "durable address denial");
  if (prior) {
    equal((await service.read(scope, { type: "memory", id: original.id })).status, "not_found", "prior hidden");
    const results = await service.find(scope, "glasshouse", { kinds: ["memory", "raw"] });
    check(!JSON.stringify([results, cards], (_, v) => typeof v === "bigint" ? String(v) : v).includes(sibling), "search");
  }
}
