// Checks whether a receipt-only withdrawal in an ordinary session is reachable with ONE message per
// request, and whether it needs the send->commit race. Synthetic data, temp SQLite, fake model/embedder.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
const hash = value => createHash("sha256").update(value).digest("hex");
const clock = { nowMs: Date.now, monotonicMs: () => performance.now(),
  async sha256Hex(s) { return hash(s); }, async hmacHex() { throw Error("unexpected keyed mode"); } };
const scope = { owner: "wharf", namespace: null };
const source = { client: null, sessionId: null, kind: "mcp" };
const timestamp = 1700000000001;
const left = { role: "user", id: "report", content: "The petrel field log is inside the red cabin.", occurredAtMs: timestamp };
const dbAt = file => openSqliteAdapter(file, { capabilities: {
  contextRead: true, contextRawRead: true, documentCards: true, semanticRetrieval: false } });
const inferred = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT id, body FROM cairn_memories WHERE deleted=0 AND body IS NOT NULL").all()
      .map(({ id, body }) => ({ id, body: JSON.parse(body) })).filter(r => r.body.origin === "inferred");
  } finally { db.close(); }
};
for (const route of ["ordinary", "same-prefix"]) for (const archive of [false, true]) for (const cut of ["before-enqueue", "before-run", "reply", "none"]) {
  test(`${route} / ${archive ? "stored" : "receipt"} / ${cut} / one message`, async t => {
    const sessionId = route === "ordinary" ? "field" : "mcp-save:field";
    const event = { client: "desktop", sessionId, eventId: "single" };
    const dir = await mkdtemp(join(tmpdir(), "one-"));
    const file = join(dir, "scratch.sqlite");
    let db, service, prior, withdrawn = false;
    const calls = [], vectors = [];
    t.after(async () => { try { if (db) await db.close(); } finally { await rm(dir, { recursive: true, force: false }); } });
    const withdraw = async () => {
      assert.equal((await service.forget(scope, prior, source)).status, "forgotten");
      withdrawn = true;
    };
    const open = async () => {
      if (db) await db.close();
      db = await dbAt(file);
      service = createMemoryService({
        storage: db, clock, config: {}, tokens: { countTokens: () => 1 }, gate: { async assertOpen() {} },
        model: { model: "fixture", contextWindow: 16384, countTokens: () => 1, async call(stage, request) {
          calls.push({ json: JSON.stringify(request), withdrawn });
          if (cut === "reply" && !withdrawn) await withdraw();
          const hit = request.input.messages.find(m => m.content === left.content);
          return { items: hit ? [{ kind: "fact", confidence: 0.9, content: left.content, sourceIndices: [hit.index] }] : [] };
        } },
        embedder: { model: "fixture", dimensions: 1, async embed(batch) {
          vectors.push({ strings: [...batch], withdrawn });
          return batch.map(() => Float32Array.of(0.5));
        } },
      });
    };
    await open();
    // An explicit memory whose body is another sentence, with a receipt naming the report message.
    const receipt = { client: event.client, sessionId, messageId: left.id, role: "user", occurredAtMs: timestamp };
    const saved = await service.save(scope, "Spare batteries arrived at the station.", source, "fact", { receipt });
    assert.equal(saved.status, "saved");
    prior = saved.item.id;
    if (archive) {
      const key = { client: event.client, sessionId, eventId: "old", payloadDigest: hash(left.content), scope };
      await db.uow.run(scope.owner, { pauseLock: true }, tx => db.raw.archive(tx, key, [left]));
    }
    if (cut === "before-enqueue") await withdraw();
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [left] })).status, "accepted");
    if (cut === "before-run") await withdraw();
    const first = await service.runCapture(scope, event);
    await db.close(); db = undefined;
    const afterFirst = inferred(file);
    await open();
    const next = await service.runCapture(scope, event);
    await db.close(); db = undefined;
    const rows = inferred(file);
    await open();
    let oldRead = false;
    for (const { id } of rows) {
      const seen = await service.read(scope, { type: "memory", id });
      if (seen.status === "found" && seen.item.text === left.content) oldRead = true;
    }
    let rawVisible = false;
    for (let cursor = null, n = 0; n < 20; n++) {
      const page = await service.listRawMessages(scope, { cursor, limit: 50 });
      if (JSON.stringify(page.items).includes(left.content)) rawVisible = true;
      cursor = page.nextCursor; if (!cursor) break;
    }
    const report = { route, archive, cut, rawVisible, first: first.code ?? first.status, next: next.code ?? next.status,
      modelCalls: calls.length, lateRequest: calls.filter(c => c.withdrawn && c.json.includes(left.content)).length,
      lateVector: vectors.filter(v => v.withdrawn && v.strings.includes(left.content.toLowerCase())).length,
      committed: [...afterFirst, ...rows].some(r => r.body.text === left.content), oldRead };
    t.diagnostic(JSON.stringify(report));
    if (cut === "none") { assert.equal(report.committed, true, "control: without a forget the sentence is captured"); return; }
    assert.equal(report.lateRequest, 0, "no model request carries the report text after the forget");
    assert.equal(report.lateVector, 0, "no embedding carries it after the forget");
    assert.equal(report.committed, false, "it is not stored");
    assert.equal(report.oldRead, false, "it is not readable after reopen");
  });
}
