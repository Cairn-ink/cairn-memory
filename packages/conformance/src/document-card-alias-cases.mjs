import { buildDocumentCard } from "@cairn-ink/core/routing";
import { coreDigest } from "@cairn-ink/core";
import { contextReadTestService } from "./context-read-cases.mjs";
import { check, equal } from "./support.mjs";

/** @import { ReadContractStorage, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {ReadContractStorage<StoredDocumentCardRecord>} Storage */

const body = "The specimen is alder. Its case is sealed.";
const source = { kind: /** @type {const} */ ("mcp"), client: null, sessionId: null };

/** @param {string} client @param {string} cited @param {string} action */
function sentenceCase(client, cited, action, topLevel = false, legacy = "") {
  return {
    title: action === "re-forget" ? `Re-forget exact-only unknown client, ${topLevel ? "primary" : "sentence"}` :
      legacy ? `Older erase with zero original Raw in scope, ${client}, ${legacy}` : `Alias ${topLevel ? "card" : "sentence"} ${client} to ${cited}, ${action}`,
    /** @param {Storage} storage @param {string} owner @param {(client: string, sessionId: string) => string} sessionKey
     * @param {(id: string, contentHash: string, visible: boolean, failures: string[], reads: Map<string, unknown>) => Promise<void>} [extraReads]
     * @param {(kind: string, client: string) => Promise<void>} [olderStore] */
    async run(storage, owner, sessionKey, extraReads, olderStore) {
      const scope = { owner, namespace: null };
      const { raw, uow, memories, documentCards } = storage;
      check(raw && documentCards, "Expected Raw and card ports");
      const service = contextReadTestService(storage);
      /** @template T @param {(tx: Tx) => Promise<T>} fn */
      const write = fn => uow.run(owner, { pauseLock: true }, fn);
      const at = { client, sessionId: "mcp-save:report", messageId: "report" };
      const citation = { ...at, client: cited };
      // SQL readers require a physical Raw row at the cited address too.
      for (const { client, sessionId, messageId } of [at, citation]) {
        const key = { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) };
        equal((await write(tx => raw.archive(tx, key, [
          { id: messageId, role: "user", content: body, occurredAtMs: 1200 },
        ]))).archived, 1, "Archived explicit save");
      }
      let id = "specimen";
      if (topLevel) {
        const { card } = await buildDocumentCard({ id: citation.messageId, role: "user", content: body },
          { scope, client: cited, canonicalSessionKey: sessionKey(cited, citation.sessionId) });
        check(card, "Expected routed card");
        id = card.id;
      }
      const contentHash = "sha256:" + (await coreDigest(body)).value;
      const put = await write(tx => documentCards.put(tx, scope, {
        id, scope, title: "Field notes", body, contentHash, date: null,
        sourceMemories: [], stale: [],
        ...(topLevel ? { origin: "router", sourceMessage: citation } : { origin: "manual", sourceMessage: null }),
        sentences: topLevel ? [] : [{ start: 0, end: body.length, source: citation }],
      }));
      equal(put.status, "inserted", "Stored card");

      const cards = documentCards;
      /** @param {boolean} visible @param {string[]} [failures] */
      async function verify(visible, failures = []) {
        const reads = new Map(/** @type {[string, unknown][]} */ ([["readCard", await service.readCard(scope, id)]]));
        if (storage.capabilities.contextRead) {
          const context = storage.contextRead;
          check(context, "Missing Context Read port");
          reads.set("get", await write(tx => cards.get(tx, scope, id)));
          const list = await write(tx => cards.list(tx, scope));
          reads.set("list", list);
          if (list.length !== Number(visible)) failures.push("list count=" + list.length);
          const set = { owner, namespaces: [null], accessGenerations: [1] };
          const ref = { type: /** @type {const} */ ("card"), id, scope, revision: 1, bodyRevision: 1 };
          reads.set("evidence", await write(tx => context.evidence(tx, set, [ref], "current")));
          if (action === "re-forget") {
            reads.set("history", await write(tx => context.evidence(tx, set, [ref], "history")));
            const project = context.documentCardAmendmentSource;
            check(project, "Expected amendment source reader");
            const amendment = await write(tx => project(tx, set, scope, { sourceMessage: citation, quote: body }));
            if (Boolean(amendment) !== visible) failures.push("amendment source");
          }
          const found = await service.findCandidates(set, { query: "alder", types: ["card"], intent: "current" });
          const coverage = found.coverage.byType.card;
          if (found.items.length !== Number(visible) || coverage?.eligible !== Number(visible) ||
              coverage?.indexed !== Number(visible) || (visible && found.items[0]?.ref.id !== id) ||
              (!visible && JSON.stringify(found).includes("alder"))) {
            failures.push("search=" + found.items.length + " eligible=" + coverage?.eligible + " indexed=" + coverage?.indexed);
          }
          try {
            reads.set("fetchEvidence", await service.fetchEvidence(set, { refs: [ref], intent: "current" }));
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "evidence_unavailable")) throw error;
            reads.set("fetchEvidence", error.code);
          }
        }
        if (storage.capabilities.documentCardSearch) {
          reads.set("excerpt", (await service.find(scope, "alder", { kinds: ["card"], limit: 10 })).cards);
        }
        await extraReads?.(id, contentHash, visible, failures, reads);
        for (const [name, result] of reads) {
          const json = JSON.stringify(result);
          const count = json.split("alder").length - 1;
          if (visible ? !json.includes(body) : count !== 0) failures.push(name + "=" + count);
        }
        check(!failures.length, `Expected ${visible ? "visible body" : "zero occurrences"}, got ${failures.join(", ")}`);
      }

      await verify(true);
      if (action === "text forget") {
        const incarnation = "a".repeat(64);
        /** @type {import("@cairn-ink/core").TextFact} */
        const fact = { ...scope, kind: "text", origin: "forget", actionId: crypto.randomUUID(),
          mode: "exact", text: { digests: [await coreDigest(body)] } };
        const stored = await write(tx => storage.suppressions.writeFact(tx, fact, incarnation));
        const { rawDeleted, deletedSources } = await write(tx => raw.purgeWithheld(tx, scope,
          [{ ...stored, incarnation, fact }], { includeDeletedSources: true }));
        check(rawDeleted > 0 && (!deletedSources || deletedSources.some(row => row.client === client &&
          row.sessionId === at.sessionId && row.messageId === at.messageId)), "Purged explicit save");
      } else if (action !== "live") {
        const text = action === "re-forget" ? body : "New batteries arrived today.";
        const textHash = "sha256:" + (await coreDigest(text)).value;
        const memory = await write(tx => memories.insert(tx, scope, {
          text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
          embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
        }, [{ ...at, role: "user", occurredAtMs: 1200 }], 1200));
        if (action === "erase" || action === "re-forget") check(await write(tx => memories.erase(tx, scope, memory.id)), "Erased memory");
        else equal((await service.forget(scope, memory.id, source)).status, "forgotten", "Forgot memory");
      }
      if (legacy) {
        check(olderStore, "Missing older store fixture");
        await olderStore(legacy, client);
        const unknown = legacy === "SQLite limitation, unknown client" || legacy === "other owner only";
        await verify(storage.name !== "postgres" && storage.name !== "sqlite" && unknown);
        if (action === "re-forget") {
          const initial = await observeRaw(storage, scope);
          const refs = initial.listed.map(row => row.ref);
          const protectedAlias = storage.name === "sqlite";
          for (const [name, rows] of Object.entries(initial)) {
            check(protectedAlias ? !rows.length : rows.length === 1 && rows[0].client === cited && rows[0].content === body, `Unexpected Raw via ${name}`);
          }
          // The erased memory has no live ID. Re-save exactly its text, then
          // forget the new ID without reconstructing the old receipt.
          const saved = await service.save(scope, body, source, "fact", {
            receipt: { client: "cairn-local-mcp", sessionId: "explicit-tool", role: "user",
              eventId: crypto.randomUUID(), occurredAtMs: null },
          });
          check(saved.status === "saved", `Re-save failed: ${saved.status}`);
          await verify(!protectedAlias);
          const before = await observeRaw(storage, scope, refs);
          for (const [name, rows] of Object.entries(before)) {
            check(protectedAlias ? !rows.length : rows.some(row => row.client === cited && row.content === body), `Unexpected Raw after re-save via ${name}`);
          }
          const result = await service.forget(scope, saved.item.id, source, { expectedRevision: saved.item.revision });
          equal(result.status, "forgotten", "Re-forgot the identical text");
          const after = await observeRaw(storage, scope, refs);
          const failures = Object.entries(after).filter(([, rows]) => rows.length).map(([key]) => "Raw " + key);
          await verify(false, failures);
        }
        return;
      }
      await verify(action === "live" || (client !== "mcp" && cited !== "mcp"));
    },
  };
}

export const DOCUMENT_CARD_ALIAS_CASES = [
  ...["Raw elsewhere", "withdrawn receipt", "memory source", "withdrawn span", "capture claim", "lineage",
    "migrated privacy", "consent", "rawControls", "session", "window", "card source", "amendment",
    "SQLite limitation, unknown client", "other owner only"].map(kind =>
    sentenceCase("custom-client", "mcp", "erase", false, kind)),
  ...["claude-code", "codex", "cairn-local-mcp"].map(client => sentenceCase(client, "mcp", "erase", false, "built-in only")),
  ...[["mcp", "desktop"], ["desktop", "mcp"], ["mcp", "mobile"]].flatMap(([client, cited]) =>
    ["live", "forget", "erase", "text forget"].map(action => sentenceCase(client, cited, action))),
  sentenceCase("desktop", "mobile", "forget"),
  sentenceCase("desktop", "mobile", "erase"),
  sentenceCase("mcp", "desktop", "erase", true),
];

export const SQLITE_REFORGET_CASES = [false, true].map(primary =>
  sentenceCase("custom-client", "mcp", "re-forget", primary, "SQLite limitation, unknown client"));

/** @param {Storage} storage @param {import("@cairn-ink/core/ports").Scope} target
 * @param {import("@cairn-ink/core/ports").ItemRef[]} [refs] */
async function observeRaw(storage, target, refs) {
  const { raw, uow, fence } = storage;
  check(raw && fence.readVisibleRaw, "Expected Raw delivery and fence");
  const revalidate = fence.readVisibleRaw;
  const service = contextReadTestService(storage);
  const page = { cursor: null, limit: 10 };
  const selection = { owner: target.owner, namespaces: [target.namespace] };
  const exported = await service.listRawMessages(target, page);
  return uow.run(target.owner, { readOnly: true }, async tx => ({
    exported: exported.items,
    listed: (await raw.listRaw(tx, selection, page)).items,
    search: (await raw.raw(tx, selection, "alder", "search", { limit: 10 })).segments,
    context: (await raw.raw(tx, selection, "alder", "context", { limit: 10 })).segments,
    fence: await revalidate(tx, selection, refs ?? exported.items.map(row => row.ref), () => true),
  }));
}

// Capture refs before withdrawal so a delivery filter cannot mask a stale fence.
export const RAW_ALIAS_CASES = [["mcp", "desktop"], ["desktop", "mcp"], ["mcp", "mobile"]]
  .flatMap(([client, alias]) => ["forget", "erase"].map(action => ({
    title: `Raw explicit save ${client} to ${alias}, ${action}`,
    /** @param {Storage} storage @param {string} owner @param {string} other */
    async run(storage, owner, other) {
      const { raw, uow, memories } = storage;
      check(raw, "Expected Raw archive");
      const service = contextReadTestService(storage);
      const scope = { owner, namespace: null };
      const at = { client, sessionId: "mcp-save:report", messageId: "report" };
      const controls = [{ owner: other, namespace: null }];
      // Hosted Raw is personal-only.
      const scopes = storage.name === "postgres" ? controls : [...controls, { owner, namespace: "project" }];
      const failures = /** @type {string[]} */ ([]);
      for (const target of [scope, ...scopes]) {
        for (const name of [client, alias]) {
          const key = { scope: target, client: name, sessionId: at.sessionId, eventId: at.messageId, payloadDigest: "a".repeat(64) };
          await uow.run(target.owner, { pauseLock: true }, tx => raw.archive(tx, key, [
            { id: at.messageId, role: "user", content: body, occurredAtMs: 1200 },
          ]));
        }
      }
      /** @type {import("@cairn-ink/core/ports").ItemRef[] | undefined} */
      let refs;
      /** @param {Awaited<ReturnType<typeof observeRaw>>} reads @param {boolean} live */
      function verify(reads, live) {
        for (const [name, rows] of Object.entries(reads)) {
          const clients = rows.map(row => row.client).sort();
          if (JSON.stringify(clients) !== JSON.stringify(live ? [client, alias].sort() : [])) {
            failures.push(`${name} expected ${live ? "live" : "withheld"}, saw ${clients}`);
          }
        }
      }
      const initial = await observeRaw(storage, scope, refs);
      verify(initial, true);
      refs = initial.listed.map(row => row.ref);
      const text = "specimen is alder";
      const textHash = "sha256:" + (await coreDigest(text)).value;
      const memory = await uow.run(owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
        text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
        embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
      }, [{ ...at, role: "user", occurredAtMs: 1200 }], 1200));
      if (action === "erase") check(await uow.run(owner, { pauseLock: true }, tx => memories.erase(tx, scope, memory.id)), "erase");
      else equal((await service.forget(scope, memory.id, source)).status, "forgotten", "forget");
      verify(await observeRaw(storage, scope, refs), false);
      refs = undefined;
      for (const target of scopes) verify(await observeRaw(storage, target, refs), true);
      check(!failures.length, failures.join(", "));
    },
  })));
