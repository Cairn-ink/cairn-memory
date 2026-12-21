import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { openSqliteAdapter } from "../src/index.mjs";
import { sessionHasher } from "../src/suppressions.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "orchard", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const text = "Saffron harvest record.";
const sessionId = "mcp-save:orchard";
const source = { client: "desktop", sessionId, messageId: "fruit" };
const receipt = { ...source, role: "user", occurredAtMs: 1735787090000, excerpt: text };
const target = { ...receipt, client: explicitSaveAlias(source) };
const memory = body => ({ text: body, textHash: "sha256:" + sha256(body), kind: "fact", origin: "explicit",
  confidence: 1, source: { kind: "mcp", client: null, sessionId: null }, embedding: null });
const card = { id: "record", scope, origin: "manual", title: text, body: text, date: null,
  contentHash: "sha256:" + sha256(text), sourceMessage: null, sourceMemories: [], stale: [],
  sentences: [{ source, start: 0, end: text.length }] };

function external(path, operation) {
  const db = new DatabaseSync(path);
  try {
    const { id, digest, citation } = operation;
    db.exec("BEGIN IMMEDIATE");
    if (digest) {
      db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(scope.owner, "null", digest);
    } else {
      const { client, sessionId, messageId, role, excerpt, occurredAtMs } = citation;
      const receiptKey = sha256(JSON.stringify({ client, sessionId, eventId: messageId, role, excerpt }));
      db.prepare(`INSERT INTO cairn_receipts (owner_id, namespace_key, memory_id, ordinal, source_key, body)
        VALUES (?, 'null', ?, 1, ?, ?)`).run(scope.owner, id, JSON.stringify([client, sessionId, messageId]),
          JSON.stringify({ client, sessionId, messageId, role, occurredAtMs, receiptKey }));
      db.prepare(`INSERT INTO cairn_inspect_receipts
        (owner_id, namespace_key, memory_id, ordinal, id, excerpt, created_at_us)
        VALUES (?, 'null', ?, 1, ?, ?, ?)`).run(scope.owner, id, crypto.randomUUID(), excerpt, Date.now() * 1000);
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

function processWrite(module, path, operation) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openSqliteAdapter } from "${module}";
    const storage = await openSqliteAdapter(process.argv[1]);
    const { scope, erase, row, citation } = JSON.parse(process.argv[2]);
    try {
      await storage.uow.run(scope.owner, { pauseLock: true }, tx => erase
        ? storage.memories.erase(tx, scope, erase)
        : storage.memories.insert(tx, scope, row, [citation], Date.now()));
    } finally { await storage.close(); }
  `, path, JSON.stringify({ scope, ...operation })], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

async function snapshot(storage, id, ref) {
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  const api = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const query = { query: "saffron", types: ["card"], intent: "current" };
  const service = createMemoryService({ storage, clock: assemblyClock(), config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 }, model: null, embedder: null });
  const item = await service.read(scope, { type: "memory", id });
  const cards = storage.documentCards;
  const values = {
    text: [item, await service.readCard(scope, card.id)], excerpts: await read(tx => storage.contextRead.evidence(tx, set,
      [{ type: "memory", id, scope, revision: 1 }], "current")), inspect: await service.inspect(scope, { memoryId: id, includeQualification: true }),
    card: await read(tx => cards.get(tx, scope, card.id)), cards: await read(tx => cards.list(tx, scope)),

    evidence: await read(tx => storage.contextRead.evidence(tx, set,
      [{ type: "card", id: card.id, scope, revision: 1, bodyRevision: 1 }], "current")),
    raw: await read(tx => storage.raw.listRaw(tx, set, { limit: 10, cursor: null })),
    search: (await read(tx => storage.raw.raw(tx, set, query.query, "context", { limit: 10 }))).segments,
    ref: await read(tx => storage.fence.readVisibleRawApplied(tx, set, [ref])),
    find: (await service.find(scope, query.query, { kinds: ["raw"] })).raw,
    context: (await api.readContext(set, query)).assembly.items,
    contextRaw: (await read(tx => storage.contextRead.raw.search(tx, set, query.query,
      { limit: 10, lexicalOnly: true }))).turns,
  };
  const candidates = (await api.findCandidates(set, query)).items.filter(row => row.ref.id === card.id).length;
  const counts = Object.fromEntries(Object.entries(values).map(([key, value]) => [key,
    (JSON.stringify(value, (_, v) => v instanceof Map ? [...v] : typeof v === "bigint" ? String(v) : v)
      ?? "").split(text).length - 1]));
  return { ...counts, candidates };
}

export async function checkpoint(t, writer, order, forget, module = new URL("../src/index.mjs", import.meta.url)) {
  const { path, remove } = scratch();
  const open = () => openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true, contextRawRead: true } });
  let storage = await open();
  t.after(async () => { try { await storage?.close(); } finally { remove(); } });
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  const insert = (body, receipts) => write(tx => storage.memories.insert(tx, scope, memory(body), receipts, Date.now()));
  const key = { client: source.client, sessionId, eventId: crypto.randomUUID() };
  const capture = createMemoryService({ storage, clock: assemblyClock(), config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 }, model: { model: "fixture", contextWindow: 16384, countTokens: () => 1,
      async call() { return { items: [{ kind: "fact", content: "Plant bulbs.", confidence: 1, sourceIndices: [0] }] }; } },
    embedder: { model: "fixture", dimensions: 1536, async embed(xs) {
      return xs.map(() => Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)));
    } } });
  assert.equal((await capture.enqueueCapture(scope, { ...key, messages: [{ id: source.messageId,
    role: "user", content: text, occurredAtMs: receipt.occurredAtMs }] })).status, "accepted");
  await capture.runCapture(scope, key);
  await write(tx => storage.documentCards.put(tx, scope, card));
  const [{ ref }] = (await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.raw.raw(tx, set, "saffron", "context", { limit: 10 }))).segments;
  const late = order !== "forget last";
  const row = memory("Harvest schedule.");
  const citation = order === "new client" ? { ...receipt, client: "new-device" } : { ...receipt, client: "codex" };
  const holder = !late || writer === "sql" ? await insert(row.text, late ? [] : [citation]) : null;
  const victim = await insert("Garden inventory.", [forget ? target : { ...target, messageId: "other" }]);
  if (late) await write(tx => storage.memories.erase(tx, scope, victim.id));
  await insert("Seed record.", [{ ...receipt, sessionId: sessionId + "-seed", excerpt: "Seed." }]);
  // A separate, fully resolvable fence forces a real settlement on open.
  await storage.close();
  const db = new DatabaseSync(path);
  try {
    const hash = sessionHasher(db.prepare("SELECT session_hash_key FROM cairn_store").get().session_hash_key);
    const seed = sessionId + "-seed";
    db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(scope.owner, "null", hash(scope, "codex", seed));
  } finally { db.close(); }

  storage = await open();
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.ok(check.prepare("SELECT 1 FROM cairn_legacy_denials WHERE fingerprint GLOB 'alias-settled-*'").get());
  } finally { check.close(); }
  if (writer === "old") { await storage.close(); storage = null; }
  const address = [target.client, sessionId, forget ? target.messageId : "other"];
  const digest = "forgotten-memory:read-receipt-address-v1:" + sha256(JSON.stringify(address));
  if (writer === "sql") external(path, late ? { citation, id: holder.id } : { digest });
  else processWrite(module, path, late ? { row, citation } : { erase: victim.id });
  storage ??= await open();
  const probe = new DatabaseSync(path, { readOnly: true });
  let id;
  try {
    id = probe.prepare("SELECT memory_id FROM cairn_receipts WHERE source_key=?")
      .get(JSON.stringify([citation.client, sessionId, citation.messageId])).memory_id;
    assert.ok(probe.prepare("SELECT 1 FROM cairn_legacy_denials WHERE fingerprint=?").get(digest));
  } finally { probe.close(); }
  const immediate = await snapshot(storage, id, ref.id);
  await storage.close();
  storage = await open();
  const reopened = await snapshot(storage, id, ref.id);
  t.diagnostic(JSON.stringify({ writer, order, forget, immediate, reopened }));
  for (const counts of [immediate, reopened]) {
    for (const [name, n] of Object.entries(counts)) assert.equal(n === 0, forget, name + " " + n);
  }
}
