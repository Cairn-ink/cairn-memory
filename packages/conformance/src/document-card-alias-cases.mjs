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
    title: legacy ? `Older erase with zero original Raw in scope, ${client}, ${legacy}` : `Alias ${topLevel ? "card" : "sentence"} ${client} to ${cited}, ${action}`,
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
      /** @param {boolean} visible */
      async function verify(visible) {
        const reads = new Map(/** @type {[string, unknown][]} */ ([["readCard", await service.readCard(scope, id)]]));
        const failures = [];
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
        const text = "New batteries arrived today.";
        const textHash = "sha256:" + (await coreDigest(text)).value;
        const memory = await write(tx => memories.insert(tx, scope, {
          text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
          embedding: { model: "fixture", vector: Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)) },
        }, [{ ...at, role: "user", occurredAtMs: 1200 }], 1200));
        if (action === "erase") check(await write(tx => memories.erase(tx, scope, memory.id)), "Erased memory");
        else equal((await service.forget(scope, memory.id, source)).status, "forgotten", "Forgot memory");
      }
      if (legacy) {
        check(olderStore, "Missing older store fixture");
        await olderStore(legacy, client);
        const unknown = legacy === "SQLite limitation, unknown client" || legacy === "other owner only";
        await verify(storage.name !== "postgres" && unknown);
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
