import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { openSqliteAdapter } from "../src/index.mjs";
import { forgottenSharerReceiptDenial } from "../src/receipt-identity.mjs";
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
  // One memory id, or several in the same scope.
  const ids = [id].flat();
  const items = [];
  for (const memoryId of ids) items.push(await service.read(scope, { type: "memory", id: memoryId }));
  const inspected = [];
  for (const memoryId of ids) inspected.push(await service.inspect(scope, { memoryId, includeQualification: true }));
  const cards = storage.documentCards;
  const values = {
    text: [...items, await service.readCard(scope, card.id)], excerpts: await read(tx => storage.contextRead.evidence(tx, set,
      ids.map(memoryId => ({ type: "memory", id: memoryId, scope, revision: 1 })), "current")), inspect: inspected,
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

// An old non-MCP fence on a reserved session is opaque until a walk tries its
// client name. The cells below supply that name, or a late MCP turn in the
// fenced session, from outside this process after the scan left a pending
// checkpoint. Only recovery can then hide the MCP text.
const capabilities = { documentCards: true, contextRead: true, contextRawRead: true };
const current = new URL("../src/index.mjs", import.meta.url);
const late = sessionId + "-late";
const other = sessionId + "-other";
const witness = { client: "mcp", sessionId: sessionId + "-witness", messageId: "violet" };
const turnAt = (session, client = "mcp") => ({ client, sessionId: session, messageId: source.messageId });
const rawKey = ({ client, sessionId: session }) => ({ client, sessionId: session, scope,
  eventId: crypto.randomUUID(), payloadDigest: sha256(text) });
const message = (id, content) => ({ id, role: "user", content, occurredAtMs: receipt.occurredAtMs });
const citing = (address, excerpt) => ({ ...address, role: "user", occurredAtMs: receipt.occurredAtMs, excerpt });
// A forgotten Codex citation whose address only a later ordinary turn supplies.
const unrelated = forgottenSharerReceiptDenial({ client: "codex", sessionId: "ordinary", messageId: "turn",
  role: "user", occurredAtMs: receipt.occurredAtMs });

// Self-contained, so a child process running another engine can call it.
// Capture proves the memory's lineage, so the card citing the turn stays visible.
async function writeContent(storage, createMemoryService, scope, key, turns, record, note) {
  const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  const encode = value => typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
  const clock = { nowMs: Date.now, monotonicMs: () => performance.now(),
    async sha256Hex(value) { return hex(await crypto.subtle.digest("SHA-256", encode(value))); },
    async hmacHex(secret, value) {
      const signing = secret instanceof Uint8Array ? await crypto.subtle.importKey("raw", new Uint8Array(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) : secret;
      return hex(await crypto.subtle.sign("HMAC", signing, encode(value)));
    } };
  const service = createMemoryService({ storage, clock, config: {}, gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 }, model: { model: "fixture", contextWindow: 16384, countTokens: () => 1,
      async call() { return { items: [{ kind: "fact", content: "Plant bulbs.", confidence: 1, sourceIndices: [0] }] }; } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      return texts.map(() => Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0)));
    } } });
  const { status } = await service.enqueueCapture(scope, { ...key, messages: turns });
  if (status !== "accepted") throw new Error("capture " + status);
  await service.runCapture(scope, key);
  await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.documentCards.put(tx, scope, record));
  // A second citation of the captured turn keeps its excerpt for inspect.
  await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, note.row, [note.citation], Date.now()));
}
// The card cites a captured turn that no memory cites. A memory citing the
// card's own turn without capture lineage would withhold the card.
const contentAt = address => [scope, { client: address.client, sessionId: address.sessionId, eventId: crypto.randomUUID() },
  [message(address.messageId, text), message("leaf", text)],
  { ...card, sentences: [{ source: { ...address, messageId: "leaf" }, start: 0, end: text.length }] },
  { row: memory("Harvest schedule."), citation: citing(address, text) }];
function memoryAt(path, address) {
  const ids = edit(path, db => db.prepare("SELECT memory_id FROM cairn_receipts WHERE source_key = ? ORDER BY memory_id")
    .all(JSON.stringify([address.client, address.sessionId, address.messageId])).map(row => row.memory_id));
  assert.equal(ids.length, 2);
  return ids;
}

async function contentInProcess(path, args) {
  const storage = await openSqliteAdapter(path, { capabilities });
  try { await writeContent(storage, createMemoryService, ...args); } finally { await storage.close(); }
}

function contentProcess(module, path, args) {
  const service = new URL("../../core/src/service/index.mjs", module);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openSqliteAdapter } from "${module}";
    import { createMemoryService } from "${service}";
    const storage = await openSqliteAdapter(process.argv[1], ${JSON.stringify({ capabilities })});
    try { await (${writeContent})(storage, createMemoryService, ...JSON.parse(process.argv[2])); }
    finally { await storage.close(); }
  `, path, JSON.stringify(args)], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

/** A second current process that opened before the legacy rows existed. */
async function laterWriter(module, path) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { openSqliteAdapter } from "${module}";
    const storage = await openSqliteAdapter(process.argv[1]);
    process.stdout.write("open\\n");
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const { scope, row } = JSON.parse(input);
    try { await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, row, [], Date.now())); }
    finally { await storage.close(); }
  `, path], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const exited = once(child, "exit");
  const [ready] = await Promise.race([once(child.stdout, "data"), exited.then(([code]) => { throw new Error(code + stderr); })]);
  assert.equal(String(ready).trim(), "open");
  return {
    kill: () => child.kill(),
    async write(input) {
      child.stdin.end(JSON.stringify(input));
      const [code] = await exited;
      assert.equal(code, 0, stderr);
    },
  };
}

function edit(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}
const markers = path => edit(path, db => db.prepare(`SELECT fingerprint FROM cairn_legacy_denials
  WHERE fingerprint GLOB 'alias-scanned-*' OR fingerprint GLOB 'alias-settled-*' ORDER BY fingerprint`).all()
  .map(row => row.fingerprint));
function legacy(path, client, session, digest) {
  edit(path, db => {
    const hash = sessionHasher(db.prepare("SELECT session_hash_key FROM cairn_store").get().session_hash_key);
    db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(scope.owner, "null", hash(scope, client, session));
    if (digest) db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(scope.owner, "null", unrelated);
    // An older writer leaves no alias markers of its own.
    db.prepare("DELETE FROM cairn_legacy_denials WHERE fingerprint GLOB 'alias-*'").run();
  });
}
const removeStore = path => { for (const end of ["", "-wal", "-shm"]) rmSync(path + end, { force: true }); };
function copyStore(path, copy) {
  removeStore(copy);
  edit(path, db => db.prepare("VACUUM INTO ?").run(copy));
}
function tables(path) {
  const cell = value => value instanceof Uint8Array ? "x" + Buffer.from(value).toString("hex") : value;
  return edit(path, db => new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%'")
    .all().map(({ name }) => [name, new Map(db.prepare(`SELECT * FROM "${name}"`).all()
      .map(row => [JSON.stringify(Object.values(row).map(cell)), row]))])));
}

/** Plain SQL from outside the engine: replay, row by row, what an engine write
 * produced in a copy of the store. No engine code touches the store itself.
 * @param {string} path @param {(copy: string) => Promise<void>} write */
async function replay(path, write) {
  const donor = path + ".donor";
  copyStore(path, donor);
  // Without the fence the donor write does no alias work of its own.
  edit(donor, db => db.exec("DELETE FROM cairn_raw_fences"));
  const before = tables(donor);
  await write(donor);
  const after = tables(donor);
  // Triggers maintain the inspect epochs on the store itself.
  after.delete("cairn_inspect_epochs");
  removeStore(donor);
  const changes = [];
  for (const [name, rows] of after) {
    const prior = before.get(name) ?? new Map();
    for (const [key, row] of prior) if (!rows.has(key)) changes.push({ name, row, insert: false });
    for (const [key, row] of rows) if (!prior.has(key)) changes.push({ name, row, insert: true });
  }
  assert.ok(changes.some(change => change.name === "cairn_raw_messages"));
  assert.ok(!changes.some(change => ["cairn_raw_fences", "cairn_legacy_denials"].includes(change.name)),
    JSON.stringify(changes.map(change => change.name)));
  edit(path, db => {
    db.exec("BEGIN IMMEDIATE");
    for (const { name, row, insert } of [...changes.filter(c => !c.insert), ...changes.filter(c => c.insert)]) {
      const columns = Object.keys(row).map(column => `"${column}"`);
      const sql = insert ? `INSERT INTO "${name}" (${columns}) VALUES (${columns.map(() => "?")})`
        : `DELETE FROM "${name}" WHERE ${columns.map(column => column + " IS ?").join(" AND ")}`;
      assert.ok(db.prepare(sql).run(...Object.values(row)).changes >= 1, sql);
    }
    db.exec("COMMIT");
  });
}

/** A saved ref to the turn, taken from a copy without any removal input. */
async function rawRef(path) {
  const copy = path + ".ref";
  copyStore(path, copy);
  edit(copy, db => db.exec("DELETE FROM cairn_raw_fences; DELETE FROM cairn_legacy_denials"));
  const storage = await openSqliteAdapter(copy, { capabilities });
  try {
    const { segments } = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.raw.raw(tx, set, "saffron", "context", { limit: 10 }));
    assert.ok(segments.length > 0);
    return segments[0].ref.id;
  } finally { await storage.close(); removeStore(copy); }
}

async function cell(t, setup) {
  const { path, remove } = scratch();
  const open = () => openSqliteAdapter(path, { capabilities });
  const state = { storage: await open(), children: [] };
  t.after(async () => {
    for (const child of state.children) child.kill();
    try { await state.storage?.close(); } finally { remove(); }
  });
  const run = (options, fn) => state.storage.uow.run(scope.owner, options, fn);
  const helpers = {
    path,
    get storage() { return state.storage; },
    write: fn => run({ pauseLock: true }, fn),
    archive: (address, id, content) => run({ pauseLock: true }, tx => state.storage.raw.archive(tx, rawKey(address), [message(id, content)])),
    rawText: async () => JSON.stringify(await run({ readOnly: true }, tx => state.storage.raw.listRaw(tx,
      { owner: scope.owner, namespaces: [null] }, { limit: 20, cursor: null }))),
    async close() { await state.storage?.close(); state.storage = null; },
    async open() { await helpers.close(); state.storage = await open(); },
    adopt: child => state.children.push(child),
  };
  return setup(helpers);
}

function expectCounts(label, counts, visible) {
  for (const [name, n] of Object.entries(counts)) {
    assert.ok(visible ? n > 0 : n === 0, `${label} ${name} ${n}`);
  }
}

/** An outside writer supplies the only client name that resolves an old
 * non-MCP fence. "current" is a second process that opened before the
 * legacy fence existed, so its own write cannot walk the scope either.
 * @param {{writer:"sql"|"current"|"old", live?:boolean, digest?:boolean, fenced:boolean}} options */
export function lateClue(t, { writer, live = false, digest = true, fenced }, module = current) {
  return cell(t, async f => {
    const address = turnAt(sessionId);
    await writeContent(f.storage, createMemoryService, ...contentAt(address));
    const id = memoryAt(f.path, address);
    await f.archive(witness, witness.messageId, "Violet witness note.");
    await f.archive({ client: "desktop", sessionId: "ordinary" }, "prior", "Early note.");
    const holder = await f.write(tx => f.storage.memories.insert(tx, scope, memory("Clue holder."), [], Date.now()));
    const [{ ref }] = (await f.storage.uow.run(scope.owner, { readOnly: true }, tx =>
      f.storage.raw.raw(tx, set, "saffron", "context", { limit: 10 }))).segments;
    const peer = writer === "current" ? await laterWriter(module, f.path) : undefined;
    if (peer) f.adopt(peer);
    await f.close();
    legacy(f.path, "notebook", fenced ? sessionId : other, digest);
    await f.open();
    const before = markers(f.path);
    assert.ok(before.some(marker => marker.startsWith("alias-scanned-")), JSON.stringify(before));
    const clue = { ...address, client: "notebook" };
    if (writer === "sql") {
      if (!live) await f.close();
      external(f.path, { id: holder.id, citation: citing(clue, "Clue.") });
      if (!live) await f.open();
    } else if (writer === "current") {
      await peer.write({ scope, row: { ...memory("Clue note."),
        source: { kind: "mcp", client: "notebook", sessionId: "ordinary" } } });
    } else {
      await f.close();
      processWrite(module, f.path, { row: memory("Clue note."), citation: citing(clue) });
      await f.open();
    }
    assert.deepEqual(markers(f.path), before, "the clue leaves the checkpoint stamp unchanged");
    const immediate = await snapshot(f.storage, id, ref.id);
    // The next write comes from a client the store already knows.
    await f.archive({ client: "desktop", sessionId: "ordinary" }, "turn", "Visible ordinary note.");
    const written = await snapshot(f.storage, id, ref.id);
    const witnessed = [await f.rawText()];
    await f.open();
    const reopened = await snapshot(f.storage, id, ref.id);
    witnessed.push(await f.rawText());
    t.diagnostic(JSON.stringify({ writer, live, digest, fenced, immediate, written, reopened }));
    for (const raw of witnessed) {
      assert.match(raw, /Visible ordinary note/);
      // Unrelated MCP data returns once the old digest resolves.
      assert.match(raw, /Violet witness note/);
    }
    // While the unrelated digest is unresolved, all MCP text is hidden.
    if (digest) expectCounts("immediate", immediate, false);
    else if (!fenced) expectCounts("immediate", immediate, true);
    expectCounts("after write", written, !fenced);
    expectCounts("after reopen", reopened, !fenced);
  });
}

/** An outside writer adds an MCP turn, with its memory and card, to a
 * reserved session that an old fence of a known client already covers.
 * @param {{writer:"sql"|"old", live?:boolean, fenced:boolean}} options */
export function lateTurn(t, { writer, live = false, fenced }, module = current) {
  return cell(t, async f => {
    const known = { client: "notebook", sessionId: "ordinary" };
    await f.archive(known, "x", "Notebook note.");
    await f.archive(turnAt(sessionId), "t0", "Other save.");
    await f.close();
    legacy(f.path, "notebook", fenced ? late : other, false);
    await f.open();
    const before = markers(f.path);
    assert.ok(before.some(marker => marker.startsWith("alias-scanned-")), JSON.stringify(before));
    const args = contentAt(turnAt(late));
    if (writer === "sql") {
      if (!live) await f.close();
      await replay(f.path, donor => contentInProcess(donor, args));
      if (!live) await f.open();
    } else {
      await f.close();
      contentProcess(module, f.path, args);
      await f.open();
    }
    assert.deepEqual(markers(f.path), before, "the late turn leaves the checkpoint stamp unchanged");
    const id = memoryAt(f.path, turnAt(late));
    const ref = await rawRef(f.path);
    const immediate = await snapshot(f.storage, id, ref);
    await f.archive(known, "y", "Visible ordinary note.");
    const written = await snapshot(f.storage, id, ref);
    assert.match(await f.rawText(), /Visible ordinary note/);
    await f.open();
    const reopened = await snapshot(f.storage, id, ref);
    t.diagnostic(JSON.stringify({ writer, live, fenced, immediate, written, reopened }));
    if (!fenced) expectCounts("immediate", immediate, true);
    expectCounts("after write", written, !fenced);
    expectCounts("after reopen", reopened, !fenced);
  });
}
