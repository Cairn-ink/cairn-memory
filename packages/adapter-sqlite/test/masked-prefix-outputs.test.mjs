import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest } from "../../core/src/index.mjs";
import { absent, clock, features, openService } from "../../core/test/helpers/masked-dependents.mjs";
import { prefix } from "../../core/test/helpers/masked-prefix.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

async function setup(t) {
  const file = scratch();
  t.after(() => file.remove());
  const storage = createSqliteAdapter(await openStorage(file.path), { now: clock.nowMs,
    capabilities: { ...features, documentCardSearch: true } });
  t.after(() => storage.close());
  return { storage, scope: { owner: "prefix", namespace: null } };
}

test("recent excludes hidden rows ahead of the oldest clean memory", async t => {
  const { storage, scope } = await setup(t);
  const { ids, read, selection } = await prefix({ storage, scope }, 32);
  const markers = ids.slice(1).flatMap((id, i) => [id, "Notebook inventory " + (i + 1), "turn" + (i + 1),
    "deck" + (i + 1) + "@example.org", "Ferry terminal contact"]);
  const page = { cursor: null, limit: 1 };
  const service = openService(storage);
  assert.equal((await service.read(scope, { type: "memory", id: ids[0] })).status, "found");
  absent(await read(tx => storage.recent.recent(tx, selection, page)), markers, "recent port");
  absent(await service.recent(scope, page), markers, "recent");
});

test("a masked last citation withholds its memory and every linked card", async t => {
  const { storage, scope } = await setup(t);
  const { owner } = scope;
  const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  const selection = { owner, namespaces: [null], accessGenerations: [1] };
  const session = { client: "desk", sessionId: "port" };
  const text = "Notebook shelf labels";
  const messages = Array.from({ length: 12 }, (_, i) => ({ id: "source-" + i, role: "user", occurredAtMs: i + 1,
    content: i === 11 ? "Ferry terminal contact: deck@example.org." : "Tray position " + i }));
  const markers = [text, "deck@example.org", ...messages.flatMap(m => [m.id, m.content])];
  await write(async tx => {
    const archived = await storage.raw.archive(tx, { scope, ...session, eventId: "trip",
      payloadDigest: clock.sha256Hex(JSON.stringify(messages)) }, messages);
    assert.equal(archived.archived, messages.length);
    const { id, revision } = await storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + clock.sha256Hex(text.toLowerCase()), kind: "fact", origin: "explicit",
      source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: null,
    }, messages.map(m => ({ ...session, messageId: m.id, role: m.role, occurredAtMs: m.occurredAtMs, excerpt: m.content })), 20);
    markers.push(id);
    for (let i = 0; i < 12; i++) {
      const cardId = "dock-" + i, body = "Copper tray " + i, title = "Station guide " + i;
      markers.push(cardId, body, title);
      const result = await storage.documentCards.put(tx, scope, {
        id: cardId, scope, origin: "manual", title, body, contentHash: clock.sha256Hex(body), date: null,
        sourceMessage: null, sourceMemories: [{ id, revision }], sentences: [], stale: [],
      });
      assert.equal(result.status, "inserted");
    }
  });
  const context = storage.contextRead;
  const cards = { types: ["card"], intent: "current" };
  const observe = () => read(tx => context.observeIndex(tx, selection, cards));
  const search = query => read(tx => context.lexical(tx, selection, cards, query, 1, {}));
  for (let i = 0; i < 12; i++) {
    await context.prepareLexical(selection, cards, {});
    const state = await observe();
    if (state.ready && !state.cardPending) break;
  }
  assert.ok((await search("guide")).rows.length, "the published index includes the linked cards");
  await seedFact(storage, { ...scope, actionId: "trip", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest("Ferry terminal contact: [REDACTED].")], maskedSpans: 1 } });
  const page = { cursor: null, limit: 1 };
  absent(await read(tx => storage.recent.recent(tx, selection, page)), markers, "recent port");
  absent(await openService(storage).recent(scope, page), markers, "recent");
  absent(await observe(), markers, "observeIndex");
  absent(await search("guide"), markers, "card match");
  absent(await search("unrelated"), markers, "card miss");
  absent(await observe(), markers, "repeat observation");
});
