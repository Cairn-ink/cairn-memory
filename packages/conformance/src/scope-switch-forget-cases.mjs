// @ts-nocheck -- Node test harness.
// packages/core/src/ports/privacy.d.ts:57-58 scopes text facts by owner and namespace.
// packages/conformance/src/privacy-match-cases.mjs:304-314 (K-SNAP-F1) excludes other namespaces.
// packages/conformance/src/fence-intent-cases.mjs:90-94 excludes foreign owners and namespaces.
// Both withholding the victim and preserving the other copy are required.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { coreDigest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { assemblyClock, fixtureCount, formatAssembly } from "./context-assembly-cases.mjs";
import { referenceVector } from "./support.mjs";

export const flags = { contextRead: true, contextRawRead: true, documentCards: true, rawArchive: true,
  rawWindowHide: true, semanticRetrieval: true, inspect: true };
const passage = "Quartzfinch observers recorded seven ivory feathers beside the eastern orchard.";
const query = "Quartzfinch";
const client = "fixture";
const time = 1730000000000;
const page = { cursor: null, limit: 20 };
const clock = assemblyClock();
const vector = distance => referenceVector({ embeddingDimensions: 1536 }, distance);
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const sequences = {
  "1AB": ["AX", "BX"], "1BA": ["BX", "AX"], "2XY": ["AX", "AY"], "2YX": ["AY", "AX"],
  "3AB": ["BX", "AX"], "4BA": ["BX", "AX"], "5AB": ["AX", "BX"], "5XY": ["AX", "AY"],
};
const paths = ["get", "list", "findLexical", "findSemantic", "findRaw", "rawList", "rawSearch", "contextRaw",
  "context", "snapshot", "inspect", "receipts", "identical", ...["router", "manual"].flatMap(role =>
    ["get", "list", "readCard", "explicit", "page", "continuation"].map(path => role + "." + path))];
const refusal = { snapshot: "snapshot_stale", page: "evidence_unavailable", continuation: "evidence_unavailable",
  explicit: "evidence_unavailable", inspect: "memory_not_found" };

// Hosted project memories share the pool. Personal paths still run as controls in namespace cases.
function projectLimit(seq, path) {
  if (!seq.includes("Y")) return;
  if (["context", "snapshot"].includes(path)) return "adapter-postgres/src/context-read.mjs:30";
  if (path.includes(".")) return "adapter-postgres/src/document-card-rows.mjs:18";
}

function unsupported(name, seq, path) {
  if (name === "memory" && seq.startsWith("5")) return "adapter-memory/src/unit-of-work.mjs:191";
  if (name !== "postgres") return;
  if (path === "inspect") return "core/src/service/inspect.mjs:81";
  if (path === "contextRaw") return "core/src/capabilities.mjs:98";
  if (/\.(explicit|page|continuation)$/.test(path)) return "adapter-postgres/src/context-read.mjs:30";
  if (seq.includes("Y") && path === "identical") return "adapter-postgres/src/memory-store.mjs:80";
}

async function seed(db, scope, label, sessionId, kind) {
  const hosted = db.name === "postgres";
  const personal = !hosted || scope.namespace === null;
  const text = hosted && !personal ? passage.replace("seven", "eight") : passage;
  const set = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const source = kind === "session" ? { kind: "capture", client, sessionId } : { kind: "web", client: null, sessionId: null };
  const item = { scope, label, set, text, personal, source, cards: [], tokens: {}, unique: [], memories: [], turns: [], sessionId, kind };
  await db.uow.run(scope.owner, { pauseLock: true }, async tx => {
    async function insert(body, distance, receipts = []) {
      const row = { kind: "fact", origin: "explicit", text: body, textHash: "sha256:" + (await coreDigest(body)).value,
        source: body === text ? source : { kind: "web", client: null, sessionId: null }, confidence: 1, embedding: { model: "test", vector: vector(distance) } };
      const result = await db.memories.insert(tx, scope, row, receipts, time);
      item.memories.push({ id: result.id, text: body });
      item.unique.push(result.id);
      return { id: result.id, revision: result.revision };
    }
    async function archive(content, session = sessionId) {
      const id = randomUUID();
      const message = { id, role: "user", content, occurredAtMs: time };
      const key = { scope, client, sessionId: session, eventId: id, payloadDigest: await clock.sha256Hex(content) };
      if (hosted) assert.equal((await db.capture.admit(tx, key, [message])).status, "admitted");
      await db.raw.recordLineage(tx, key, [message]);
      assert.equal((await db.raw.archive(tx, key, [message])).archived, 1);
      // Only the two exact copies and the router body contain the text fact.
      const fenced = content.includes(text) || kind === "window" || (kind === "session" && session === sessionId);
      item.turns.push({ id, content, session, fenced });
      item.unique.push(id);
      if (!content.includes(text)) item.unique.push(content);
      return message;
    }
    const near = text.replace("ivory", "silver") + " " + label;
    item.unique.push(near);
    await insert(near, 1);
    if (label === "AX") {
      const marker = "Quartzfinch solitary amber sundial";
      await insert(marker, 1);
      item.unique.push(marker);
      await archive(marker + " turn", randomUUID());
    }
    if (!personal) {
      item.receiptId = randomUUID();
      item.unique.push(item.receiptId);
      item.memory = await insert(text, 0, [{ client, sessionId, messageId: item.receiptId, role: "user", occurredAtMs: time }]);
      return;
    }
    // This separate turn can only be fenced by the session or time window.
    await archive(query + " violet harbour " + label);
    await archive(near + " turn");
    const message = await archive(text);
    const receipt = await archive(text);
    const address = { client, sessionId, messageId: message.id };
    item.messageId = message.id;
    item.receiptId = receipt.id;
    item.memory = await insert(text, 0, [{ ...address, messageId: receipt.id, role: "user", excerpt: text, occurredAtMs: time }]);

    for (const origin of ["router", "manual"]) {
      const title = query + " " + label + " " + origin;
      const body = title + " register\n" + " ".repeat(8200) + text + "\n" + title + " closing";
      const start = body.indexOf(text);
      const router = origin === "router";
      const primary = router && await archive(body);
      if (primary) item.primaryId = primary.id;
      const built = router && await buildDocumentCard(primary, { scope, client,
        canonicalSessionKey: db.hashSessionKey?.(scope, client, sessionId) ?? sessionId });
      const card = { scope, id: router ? built.card.id : randomUUID(), title, body, date: router ? time : null,
        origin, sourceMessage: router ? { ...address, messageId: primary.id } : null, sourceMemories: [item.memory], stale: [],
        contentHash: await clock.sha256Hex(body), sentences: [{ source: address, start, end: start + text.length }] };
      assert.equal((await db.documentCards.put(tx, scope, card)).status, "inserted");
      item.unique.push(card.id, title, title + " register", title + " closing");
      item.cards.push(card);
    }
  });
  if (db.maintainContextRaw) assert.equal(await db.maintainContextRaw(set), true);
  return item;
}

function services(storage, kind, wrap = api => api) {
  const deps = { storage, clock, config: { readReceipts: true, explicitWindowFence: { enabled: kind === "window" } },
    model: null, embedder: null, gate: { async assertOpen() {} }, tokens: { countTokens: fixtureCount },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly };
  let calls = 0;
  const semantic = createMemoryService({ ...deps, embedQuery: { async embedQuery() {
    calls++;
    return { model: "test", vector: new Float32Array(vector(0)) };
  } } });
  return { db: storage, api: wrap(createMemoryService(deps)), async semantic(scope) {
    const before = calls;
    const result = await semantic.find(scope, "unrelatedtoken", { kinds: ["memory"] });
    assert.ok(calls > before, "semantic query was not embedded");
    return result;
  } };
}

function forbidden(x) {
  return [x.memory.id, x.text, x.receiptId, x.receiptKey, ...Object.values(x.tokens),
    ...x.turns.filter(t => t.fenced).flatMap(t => [t.id, t.content, t.ref]),
    ...x.cards.flatMap(c => [c.id, c.title])];
}

function receipt(x, row) {
  return row?.messageId === x.receiptId && row.client === client && row.sessionId === x.sessionId &&
    row.role === "user" && row.occurredAtMs === time;
}

function observe(cells, items, reader, phase, target = null) {
  const foreign = items.filter(x => x !== reader);
  return async (path, work, positive, denied = false) => {
    const cell = cells[path];
    if (cell.reason) return;
    const label = phase + "/" + reader.label;
    cell.attempts.add(label);
    const code = refusal[path.split(".").at(-1)];
    let value, error;
    try {
      value = await work();
      assert.notEqual(value, undefined);
    } catch (e) {
      error = e;
      value = { ...e, message: e.message };
    }
    const body = json(value);
    const needles = foreign.flatMap(x => [...x.unique, ...Object.values(x.tokens),
      ...(x.scope.owner === reader.scope.owner ? [] : [x.scope.owner]), ...(x.text === reader.text ? [] : [x.text])]);
    if (denied) needles.push(...forbidden(target));
    const hit = needles.find(n => n && body.includes(json(n).slice(1, -1)));
    if (hit) cell.fails.push(label + " returned " + hit);
    else if (!denied && code && error?.code === code) cell.fails.push(label + " refused " + code);
    else if (error && !(denied && code && error.code === code)) cell.invalid.push(label + " " + (error.code ?? error.message));
    else if (path.startsWith("find") && value.layers?.[path === "findRaw" ? "raw" : "memory"]?.status !== "ok")
      cell.invalid.push(label + " layer unavailable");
    else if (denied && code && !error) cell.invalid.push(label + " expected " + code);
    else if ((!denied || !code) && !positive(value)) cell.fails.push(label + " incomplete or unexpected result");
    else cell.runs++;
    return error ? null : value;
  };
}

async function redeem(s, target, reader, check, denied) {
  const { tokens } = target;
  const fetch = args => s.api.fetchEvidence(reader.set, args);
  await check("snapshot", () => fetch({ snapshot: tokens.snapshot }),
    v => target.memories.every(m => v.items.some(i => i.ref.id === m.id && i.text === m.text &&
      (m.id !== target.memory.id || !target.receiptKey ||
        i.provenance.sources.some(r => r.receiptId === target.receiptKey && r.memoryId === m.id)))) &&
      (s.db.name === "postgres" || target.cards.every(c => v.items.some(x => x.ref.id === c.id && x.title === c.title && x.body === c.body))), denied);
  for (const c of target.cards) {
    const ref = tokens[c.origin];
    const first = await check(c.origin + ".page", () => fetch({ ref }),
      v => v.title === c.title && v.page.text === c.body.slice(0, 8192) && !!v.page.nextCursor, denied);
    const slot = c.origin + "Cursor";
    if (!denied && first?.page && !tokens[slot]) tokens[slot] = first.page.nextCursor;
    await check(c.origin + ".continuation", () => fetch({ ref, cursor: tokens[slot] }),
      v => v.title === c.title && v.page.text === c.body.slice(8192), denied);
  }
}

async function reads(s, cells, items, x, phase, hidden = false) {
  const { api, db } = s;
  const { scope, set, memory: { id }, text, personal, cards } = x;
  const check = observe(cells, items, x, phase, x);
  const run = (path, work, positive) => check(path, work, positive, hidden);
  const read = work => db.uow.run(scope.owner, { readOnly: true }, work);
  const memory = row => row?.id === id && row.text === text;
  const memories = x.memories.filter(m => !hidden || m.id !== id);
  const turns = x.turns.filter(t => !hidden || !t.fenced);
  const complete = rows => memories.every(m => rows.some(r => r.id === m.id && r.text === m.text));
  const raw = rows => rows.length === turns.length && turns.every(t => rows.some(r =>
    r.messageId === t.id && r.content === t.content && r.sessionId === t.session && r.client === client &&
    r.role === "user" && r.ref?.type === "raw" && r.ref.namespace === scope.namespace && r.ref.id &&
    (!t.ref || r.ref.id === t.ref)));
  await run("get", () => read(tx => db.memories.get(tx, scope, id)), row => hidden ? row == null : memory(row));
  await run("list", () => api.exportMemories(scope, page), v => complete(v.items));
  await run("findLexical", () => api.find(scope, query, { kinds: ["memory"] }), v => complete(v.memories));
  await run("findSemantic", () => s.semantic(scope), v => complete(v.memories));
  await run("receipts", () => api.read(scope, { type: "memory", id }),
    v => hidden ? v.status === "not_found" : memory(v.item) && v.receipts.some(r => receipt(x, r)));
  const listed = await run("rawList", () => api.listRawMessages(scope, page), v => raw(v.items));
  if (phase === "warm") for (const turn of turns) {
    turn.ref = listed?.items.find(r => r.messageId === turn.id)?.ref?.id;
    if (turn.ref) x.unique.push(turn.ref);
  }
  await run("rawSearch", () => read(tx => db.raw.raw(tx, set, query, "search", { limit: 20 })), v => raw(v.segments));
  await run("findRaw", () => api.find(scope, query, { kinds: ["raw"] }), v => raw(v.raw));
  if (!personal) return;
  const inspected = await run("inspect", () => api.inspect(scope, { memoryId: id }),
    v => memory(v.memory) && v.receipts.some(r => receipt(x, r) && r.excerpt === text && r.id &&
      (!x.receiptKey || r.id === x.receiptKey)));
  if (phase === "warm" && inspected?.receipts.length) {
    x.receiptKey = inspected.receipts[0].id;
    x.unique.push(x.receiptKey);
  }
  const args = { query, deadlineMs: 5000, types: ["memory"], intent: "current", semantic: false };
  await run("contextRaw", () => api.readContext(set, { ...args, raw: true }), v =>
    memories.every(m => v.diagnostics.items.some(i => i.ref.id === m.id) &&
      v.assembly.items.some(i => i.ref?.id === m.id && i.body === m.text &&
        (m.id !== id || i.sources.some(r => r.sameAsBody)))) &&
    turns.every(t => t.id === x.receiptId || v.assembly.items.some(i => i.ref?.type === "raw" &&
      i.ref.messageId === t.id && i.body === (t.id === x.primaryId
        ? t.content.slice(t.content.indexOf(text) - 160) : t.content))));
  for (const c of cards) {
    const matches = row => row?.id === c.id && row.title === c.title && row.body === c.body;
    const prefix = c.origin + ".";
    await run(prefix + "get", () => read(tx => db.documentCards.get(tx, scope, c.id)), row => hidden ? row == null : matches(row));
    await run(prefix + "list", () => read(tx => db.documentCards.list(tx, scope)), v => hidden ? v.length === 0 : v.some(matches));
    await run(prefix + "readCard", () => api.readCard(scope, c.id), v => hidden ? v.status === "not_found" : matches(v.card));
    await run(prefix + "explicit", () => api.fetchEvidence(set, { intent: "current",
      refs: [{ type: "card", scope, id: c.id, revision: 1, bodyRevision: 1 }] }),
    v => v.items.some(i => i.ref.id === c.id && i.title === c.title && i.body === c.body));
  }
  const hosted = db.name === "postgres";
  const context = await run("context", () => api.readContext(set, { ...args, raw: false, ...(!hosted && {
    types: ["memory", "card"], representation: "context-compact-v2", includeCardFetchRefs: true }) }),
  v => !!v.snapshot && memories.every(m => {
    const index = v.diagnostics.items.findIndex(i => i.ref.id === m.id);
    return index >= 0 && (hosted ? v.assembly.items.some(i => i.ref.id === m.id && i.body === m.text)
      : v.assembly.items[index]?.body === m.text);
  }) && (hosted || hidden || cards.every(c => {
    const index = v.diagnostics.items.findIndex(i => i.ref.id === c.id);
    const entry = v.assembly.items[index];
    return entry?.excerpt === "Card excerpt." && entry.body === c.title + "\n" + c.title + " register" &&
      !!entry.ref;
  })));
  // Hosted snapshotState uses the owner revision, including writes to a sibling namespace.
  if (!hidden && context && (!x.tokens.snapshot || (hosted && phase === "after"))) {
    x.tokens.snapshot = context.snapshot;
    if (!hosted) for (const c of cards) {
      const index = context.diagnostics.items.findIndex(i => i.ref.id === c.id);
      x.tokens[c.origin] = context.assembly.items[index]?.ref;
    }
  }
  await redeem(s, x, x, check, hidden);
  if (!hidden && !hosted && phase === "after" && context) {
    for (const c of cards) {
      const index = context.diagnostics.items.findIndex(i => i.ref.id === c.id);
      const ref = context.assembly.items[index]?.ref;
      if (ref && ref !== x.tokens[c.origin]) {
        await run(c.origin + ".page", () => api.fetchEvidence(set, { ref }),
          v => v.title === c.title && v.page.text === c.body.slice(0, 8192) && !!v.page.nextCursor);
      }
    }
  }
}

async function sequence(env, seq, kind, cells) {
  const [keep, drop] = sequences[seq];
  const owners = { A: randomUUID(), B: randomUUID() };
  const fixture = await env.open(owners);
  try {
    let s = services(fixture.storage, kind, fixture.wrap);
    const session = randomUUID();
    const items = [];
    for (const label of ["AX", "AY", "BX", "BY"]) {
      const scope = { owner: owners[label[0]], namespace: label[1] === "X" ? null : env.name === "postgres" ? "orchard" : "project\0orchard" };
      items.push(await seed(s.db, scope, label, session, kind));
    }
    await fixture.verify?.(items);
    const a = items.find(x => x.label === keep), b = items.find(x => x.label === drop);
    const order = [...items.filter(x => x !== a && x !== b), ...(seq.startsWith("1") ? [a, b] : [b, a])];
    for (const x of order) await reads(s, cells, items, x, "warm");
    if (seq === "3AB") {
      const cross = observe(cells, items, a, "cross", b);
      await redeem(s, b, a, cross, true);
      for (const { origin } of b.cards) {
        await cross(origin + ".continuation", () => s.api.fetchEvidence(a.set, {
          ref: a.tokens[origin], cursor: b.tokens[origin + "Cursor"],
        }), null, true);
      }
      for (const x of items) await reads(s, cells, items, x, "after-cross");
    }
    if (seq.startsWith("5")) {
      await reads(s, cells, items, a, "before-close");
      const initial = s.db;
      try {
        await fixture.checkIndex?.(initial, a, true);
        const reopened = await fixture.reopen();
        assert.notEqual(reopened, initial, "adapter reused");
        assert.notEqual(reopened.uow, initial.uow, "unit of work reused");
        await assert.rejects(initial.uow.run(a.scope.owner, { readOnly: true }, async () => true));
        s = services(reopened, kind);
      } catch (error) {
        for (const cell of Object.values(cells)) if (!cell.reason) cell.fails.push("reopen " + error.message);
        return;
      }
      if (fixture.checkIndex) {
        try { await fixture.checkIndex(s.db, a, false); }
        catch (error) { cells.context.fails.push("reopened card index " + error.message); }
      }
    }
    const forget = async () => {
      const api = b.personal ? s.api : services(fixture.project(), kind).api;
      const result = await api.forget(b.scope, b.memory.id, b.source);
      assert.equal(result.status, "forgotten");
    };
    if (seq === "4BA") {
      const started = Promise.withResolvers(), committed = Promise.withResolvers();
      const pending = s.db.uow.run(a.scope.owner, { readOnly: true }, async tx => {
        for (const phase of ["open", "committed"]) {
          await observe(cells, items, a, phase)("get", () => s.db.memories.get(tx, a.scope, a.memory.id),
            row => row?.id === a.memory.id && row.text === a.text);
          started.resolve();
          await committed.promise;
        }
      });
      pending.catch(started.reject);
      await started.promise;
      try { await forget(); } finally { committed.resolve(); await pending; }
    } else await forget();
    for (const x of [b, ...items.filter(x => x !== b)]) await reads(s, cells, items, x, "after", x === b);
    for (const [path, cell] of Object.entries(cells)) {
      if (cell.reason || path === "identical") continue;
      for (const x of items) {
        if (!x.personal && !["get", "list", "findLexical", "findSemantic", "receipts", "rawList", "rawSearch", "findRaw"].includes(path)) continue;
        for (const phase of seq === "3AB" ? ["warm", "after-cross", "after"] : ["warm", "after"]) {
          if (!cell.attempts.has(phase + "/" + x.label)) cell.invalid.push(phase + "/" + x.label + " did not run");
        }
      }
      if (seq === "3AB" && (path === "snapshot" || /\.(page|continuation)$/.test(path)) &&
          !cell.attempts.has("cross/" + a.label)) cell.invalid.push("missing cross-owner redemption");
    }
    if (!cells.identical.reason) {
      assert.equal(a.text, b.text);
      await observe(cells, items, a, "same-sha")("identical", () => s.api.read(a.scope, { type: "memory", id: a.memory.id }),
        v => v.item?.id === a.memory.id && v.item.text === passage && v.receipts.some(r => receipt(a, r)));
    }
  } finally { await fixture.close(); }
}

export async function runScopes(env, specs = Object.keys(sequences).flatMap(seq =>
  ["text", "session", "window"].map(kind => [seq, kind]))) {
  const rows = [];
  for (const [seq, kind] of specs) {
    const cells = Object.fromEntries(paths.map(path => [path, { reason: unsupported(env.name, seq, path),
      runs: 0, attempts: new Set(), fails: [], invalid: [] }]));
    if (Object.values(cells).some(c => !c.reason)) {
      try { await sequence(env, seq, kind, cells); }
      catch (error) { throw new Error(seq + " " + kind + " " + error.message, { cause: error }); }
    }
    for (const [path, cell] of Object.entries(cells)) {
      const reason = cell.reason ?? (env.name === "postgres" ? projectLimit(seq, path) : undefined);
      const status = cell.fails.length ? "fails" : cell.invalid.length || (!cell.reason && !cell.runs) ? "invalid" :
        reason ? "not-applicable" : "holds";
      rows.push({ seq, kind, path, status, reason, issues: [...cell.fails, ...cell.invalid] });
    }
  }
  return rows;
}

export async function verifyScopes(t, env) {
  const rows = await runScopes(env);
  for (const reason of new Set(rows.map(r => r.reason).filter(Boolean))) {
    const na = rows.filter(r => r.reason === reason);
    for (const kind of new Set(na.map(r => r.kind))) {
      const byKind = na.filter(r => r.kind === kind);
      const groups = new Map();
      for (const seq of new Set(byKind.map(r => r.seq))) {
        const names = byKind.filter(r => r.seq === seq).map(r => r.path).join(",");
        groups.set(names, [...(groups.get(names) ?? []), seq]);
      }
      for (const [names, seqs] of groups) t.diagnostic("not-applicable " + reason + " " + seqs + " " + kind + " " + names);
    }
  }
  const problems = rows.filter(r => ["invalid", "fails"].includes(r.status));
  const reasons = [...new Set(rows.map(r => r.reason).filter(Boolean))];
  t.diagnostic("matrix " + json({ mode: env.mode, sequences: Object.keys(sequences), paths,
    rows: rows.map(r => r.status[0]).join(""), reasons, codes: rows.map(r => reasons.indexOf(r.reason) + 1).join(""), problems }));
  assert.deepEqual(problems, []);
}
