// @ts-nocheck -- Node-only test helper shared by the adapter suites; the conformance typecheck has no Node types.
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { allDigests, factIncarnationBody, hostedV1Digest } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";

const sentence = "The archive documents are kept in a wooden cabinet.";
const line = "Inventory includes spare workshop supplies";
const minute = 60_000;
const anchor = Date.UTC(2025, 0, 1);
const messages = [
  { id: "target", role: "user", occurredAtMs: anchor + 10 * minute, content: sentence + "\n" + line },
  { id: "control", role: "user", occurredAtMs: anchor + 40 * minute, content: "A red lantern hangs above the cellar stairs." },
];
const singleSourceItems = [
  { content: "Archive records sit in a timber cupboard.", sourceIndices: [0] },
  { content: "Archive inventory tracks workshop stock.", sourceIndices: [0] },
  { content: "Archive stairway lighting comes from a crimson lantern.", sourceIndices: [1] },
];
const mixedSourceItem = { content: "Archive storage and cellar lighting were recorded together.", sourceIndices: [0, 1] };
const savedText = "A violet scarf hangs beside the service entrance.";
const explicitSource = { kind: "mcp", client: null, sessionId: null };
const event = { client: "capture", sessionId: "session", eventId: "event" };
const page = { cursor: null, limit: 20 };
const clock = {
  nowMs: () => anchor,
  monotonicMs: () => performance.now(),
  sha256Hex: text => createHash("sha256").update(text).digest("hex"),
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex"),
};
const tokens = { countTokens: text => Math.ceil(text.length / 4) };

export async function forgottenSourceFixture(open, t, {
  mixed = false, verbatim = false, overflow = false, windowFence = false, forgottenBefore, omittedArchiveIds = [],
  monotonicMs = clock.monotonicMs,
} = {}) {
  const turns = overflow ? [
    { ...messages[0], content: sentence + " " + "Go. ".repeat(2001).trimEnd() },
    messages[1],
  ] : messages;
  const items = singleSourceItems.map((item, index) => verbatim && index === 0 ? { ...item, content: sentence } : item);
  if (mixed) items.push(mixedSourceItem);
  const scope = { owner: randomUUID(), namespace: null };
  const opened = await open(t, scope.owner);
  const { storage, dimensions = 4 } = opened && Object.hasOwn(opened, "storage") ? opened : { storage: opened };
  const readSet = { owner: scope.owner, namespaces: [null] };
  const contextSet = { ...readSet, accessGenerations: [0] };
  const query = "archive";
  const search = { query, types: ["memory"], intent: "current" };
  const direction = new Float32Array(dimensions);
  direction[0] = 1;
  let extractions = 0;
  const service = createMemoryService({
    storage: omittedArchiveIds.length ? { ...storage, raw: { ...storage.raw,
      archive: (tx, key, batch) => storage.raw.archive(tx, key, batch.filter(({ id }) => !omittedArchiveIds.includes(id))),
    } } : storage,
    clock: { ...clock, monotonicMs }, tokens, config: { explicitWindowFence: { enabled: windowFence } }, gate: { async assertOpen() {} },
    contextReadCounter: { count: tokens.countTokens },
    contextReadFormat: value => JSON.stringify(value),
    model: {
      model: "fixture", contextWindow: 32_768, ...tokens,
      async call(method, { input }) {
        assert.equal(method, "extract");
        if (forgottenBefore !== undefined) {
          const json = JSON.stringify(input);
          assert.ok(!json.includes(turns[0].id), "forgotten message ID reached extraction");
          assert.ok(!json.includes(forgottenBefore) && !json.includes(sentence) && !json.includes(JSON.stringify(turns[0].content).slice(1, -1)),
            "forgotten text reached extraction");
          assert.ok(input.messages.some(message => message.content === turns[1].content), "missing safe turn");
        }
        const visible = forgottenBefore === undefined ? turns : turns.slice(1);
        assert.deepEqual(input.messages.map(({ content }) => content), visible.map(({ content }) => content));
        extractions++;
        const outputs = forgottenBefore === undefined ? items : [{ ...items[2], sourceIndices: [0] }];
        return { items: outputs.map(item => ({ ...item, kind: "fact", confidence: 0.9 })) };
      },
    },
    embedder: {
      model: "fixture", dimensions,
      async embed(texts) {
        return texts.map(text => {
          if (text !== savedText) return direction.slice();
          const vector = new Float32Array(dimensions);
          vector[1] = 1;
          return vector;
        });
      },
    },
  });
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const exported = async () => (await service.exportMemories(scope, page)).items;
  const rawRows = async () => (await read(tx => storage.raw.listRaw(tx, readSet, page))).items;
  const rawIds = async () => (await rawRows()).map(row => row.messageId);
  const pendingIds = async () => (await read(tx => storage.placement.pending(tx, scope, { limit: 5 })))
    .map(({ memoryId }) => memoryId).sort();
  const removeRaw = () => write(tx => storage.raw.deleteConversation(tx, scope, event));
  const importTurns = (turns, options) => write(tx => storage.raw.importArchive(tx, scope, event, turns, options));

  async function record(fact, purge = false) {
    fact = { ...scope, actionId: "fixture-forget", ...fact };
    const incarnation = clock.sha256Hex(factIncarnationBody(fact));
    return write(async tx => {
      const stored = await storage.suppressions.writeFact(tx, fact, incarnation);
      if (purge) return storage.raw.purgeWithheld(tx, scope, [{ fact, incarnation, ...stored }]);
    });
  }

  const recordText = async (content, origin, purge) => record({
    kind: "text", origin, mode: "exact", text: { digests: await allDigests(content), keyId: null },
  }, purge);

  if (forgottenBefore !== undefined) await recordText(forgottenBefore, "forget");
  assert.equal((await service.enqueueCapture(scope, { ...event, messages: turns })).status, "accepted");
  const captured = await service.runCapture(scope, event);
  assert.equal(captured.status, "done");
  assert.equal(extractions, 1);
  let ids;
  if (forgottenBefore !== undefined) {
    assert.equal(captured.result.memories.length, 1);
    ids = captured.result.memories.map(({ id }) => id);
  } else {
    assert.deepEqual((await rawIds()).sort(), turns.map(({ id }) => id).filter(id => !omittedArchiveIds.includes(id)).sort());
    const rows = await exported();
    assert.equal(rows.length, items.length);
    ids = await Promise.all(items.map(async ({ content, sourceIndices }) => {
      const id = rows.find(({ text }) => text === content)?.id;
      assert.ok(id, "missing memory from extraction");
      const result = await service.read(scope, { type: "memory", id });
      assert.equal(result.status, "found");
      assert.deepEqual(result.receipts.map(({ client, sessionId, messageId }) => [client, sessionId, messageId]).sort(),
        sourceIndices.map(index => [event.client, event.sessionId, turns[index].id]).sort());
      return id;
    }));
  }

  async function visibility(expected) {
    const assertIds = (actual, path) => assert.deepEqual(actual.sort(), [...expected].sort(), path);
    assertIds((await exported()).map(({ id }) => id), "export");
    assertIds((await service.recall(scope, query, { ...page, mode: "search" })).items.map(({ id }) => id), "recall");
    assertIds((await service.find(scope, query, { kinds: ["memory"], limit: page.limit })).memories.map(({ id }) => id), "find");
    for (const id of ids) {
      assert.equal((await service.read(scope, { type: "memory", id })).status,
        expected.includes(id) ? "found" : "not_found", "read by ID");
    }
    const candidates = await read(tx => storage.lexical.lexical(tx, readSet, query, page.limit, {}));
    assertIds(candidates.rows.map(({ ref }) => ref.id), "lexical candidates");
    if (storage.capabilities.semanticRetrieval) {
      const result = await read(tx => storage.vector.vector(tx, readSet, direction, "fixture", page.limit));
      assertIds(result.rows.map(({ ref }) => ref.id), "vector candidates");
    }
    if (storage.capabilities.contextRead) {
      const result = await service.readContext(contextSet, search);
      assertIds(result.assembly.items.map(({ ref }) => ref.id), "Context Read");
    }
    if (storage.capabilities.inspect) {
      const result = await service.inspect(scope, {});
      assertIds(result.memories.map(({ id }) => id), "Inspect list");
      for (const id of ids.filter(id => !expected.includes(id))) {
        await assert.rejects(service.inspect(scope, { memoryId: id }), { code: "memory_not_found" });
      }
    }
  }

  async function enqueueCopy(content) {
    assert.equal((await service.enqueueCapture(scope, { ...event, eventId: "queued-copy",
      messages: [{ ...turns[0], content }],
    })).status, "accepted");
  }

  async function finishCopy(content) {
    const copy = [{ ...turns[0], content }];
    const key = { ...event, scope, eventId: "finished-copy", payloadDigest: clock.sha256Hex(JSON.stringify(copy)) };
    await write(async tx => {
      const claim = await storage.capture.claim(tx, key, copy, { leaseMs: minute });
      assert.equal(claim.status, "claimed");
      const finished = await storage.capture.finish(tx, claim.token, []);
      assert.deepEqual(finished.memories, []);
      assert.deepEqual(await storage.raw.archive(tx, key, copy), { archived: 1 });
    });
  }

  if (forgottenBefore === undefined) await visibility(ids);
  return { ids, control: forgottenBefore === undefined ? [ids[2]] : ids, scope, service, visibility, rawRows, rawIds, pendingIds, removeRaw, record, recordText,
    enqueueCopy, finishCopy, importTurns,
    forget: async id => assert.equal((await service.forget(scope, id, explicitSource)).status, "forgotten") };
}

export function forgottenSourceTests(test, open) {
  const capture = (t, config) => forgottenSourceFixture(open, t, config);
  test("an exact Raw purge hides every memory citing the purged message", async t => {
    const f = await capture(t);
    const counts = await f.recordText(messages[0].content, "forget", true);
    assert.equal(counts.rawDeleted, 1);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  test("forgetting one memory withholds its Raw source and keeps the sibling visible", async t => {
    const f = await capture(t);
    const [forgotten, sibling, control] = f.ids;
    await f.forget(forgotten);
    assert.ok(!(await f.rawIds()).includes("target"));
    await f.visibility([sibling, control]);
  });

  test("Raw-only deletion keeps both single-source and mixed-source memories visible", async t => {
    const f = await capture(t, { mixed: true });
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    assert.deepEqual(await f.rawIds(), []);
    await f.visibility(f.ids);
  });

  test("forgetting one memory after Raw-only deletion keeps the sibling visible", async t => {
    const f = await capture(t);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
    const [forgotten, sibling, control] = f.ids;
    await f.forget(forgotten);
    await f.visibility([sibling, control]);
  });

  test("an edit-origin text fact leaves cited memories visible", async t => {
    const f = await capture(t, { mixed: true });
    assert.equal((await f.recordText(messages[0].content, "edit", true)).rawDeleted, 1);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.ids);
  });

  for (const [label, text] of [["sentence", sentence], ["line", line]]) {
    test(`forgetting a ${label} withholds the cited turn and memories while retaining the turn`, async t => {
      const f = await capture(t);
      const counts = await f.recordText(text, "forget", true);
      assert.equal(counts.rawDeleted, 0);
      assert.equal(counts.ledgerBlanked, 0);
      assert.deepEqual(await f.rawIds(), ["control"]);
      await f.visibility(f.control);
      assert.equal((await f.removeRaw()).rawDeleted, 2);
      await f.visibility(f.control);
    });
  }

  test("a standalone text fact withholds a matching Raw sentence and hides the citing memories", async t => {
    const f = await capture(t, { mixed: true });
    await f.recordText(sentence, "forget");
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
  });

  test("pending placement excludes memories with a denied source", async t => {
    const f = await capture(t, { mixed: true });
    assert.deepEqual(await f.pendingIds(), [...f.ids].sort());
    await f.recordText(sentence, "forget");
    assert.deepEqual(await f.pendingIds(), f.control);
  });

  test("the Raw sentence limit hides the citing memories without purging the message", async t => {
    const f = await capture(t, { overflow: true });
    const counts = await f.recordText(sentence, "forget", true);
    assert.equal(counts.rawDeleted, 0);
    assert.equal(counts.ledgerBlanked, 0);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
    assert.equal((await f.removeRaw()).rawDeleted, 2);
  });

  test("forgetting a saved memory with a window keeps memories citing turns in that window visible", async t => {
    const f = await capture(t, { windowFence: true });
    const saved = await f.service.save(f.scope, savedText, explicitSource, "fact");
    assert.equal(saved.status, "saved");
    await f.forget(saved.item.id);
    assert.equal((await f.service.read(f.scope, { type: "memory", id: saved.item.id })).status, "not_found");
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.ids);
  });

  test("a denied source hides a memory that also cites a retained source", async t => {
    const f = await capture(t, { mixed: true });
    assert.equal((await f.recordText(messages[0].content, "forget", true)).rawDeleted, 1);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  test("forgetting a memory that quotes a source sentence also hides the sibling", async t => {
    const f = await capture(t, { verbatim: true });
    await f.forget(f.ids[0]);
    await f.visibility(f.control);
  });

  for (const [label, options] of [
    ["a forgotten sentence", { forgottenBefore: sentence }],
    ["a fail-closed Raw verdict", { forgottenBefore: "The schedule stays on the notice board.", overflow: true }],
  ]) {
    test(`capture archives and withholds a turn with ${label} and hides its memories`, async t => {
      const f = await capture(t, { ...options, mixed: true });
      assert.deepEqual(await f.rawIds(), ["control"]);
      await f.visibility(f.control);
      assert.deepEqual(await f.pendingIds(), f.control);
      assert.equal((await f.removeRaw()).rawDeleted, 2);
    });
  }

  const queued = "The workshop opens early on Saturday.";
  test("a forgotten outbox copy leaves the archived turn and its memories visible", async t => {
    const f = await capture(t);
    await f.enqueueCopy(queued);
    await f.recordText(queued, "forget");
    await f.visibility(f.ids);
    const counts = await f.recordText(queued, "forget", true);
    assert.equal(counts.rawDeleted, 0);
    assert.equal(counts.ledgerBlanked, 1);
    assert.deepEqual((await f.rawIds()).sort(), ["control", "target"]);
    await f.visibility(f.ids);
  });

  test("a forgotten outbox copy hides citing memories when no archived turn exists", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    await f.enqueueCopy(queued);
    await f.recordText(queued, "forget");
    await f.visibility(f.control);
  });

  test("a warm Context Read hides cited memories after a denying capture finish", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    await f.recordText(queued, "forget");
    await f.visibility(f.ids);
    await f.finishCopy(queued);
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  const importText = "Keep the door shut!";
  for (const origin of ["forget", "edit"]) {
    test(`Raw import of a sentence matched by ${origin}-origin text`, async t => {
      const f = await capture(t, { omittedArchiveIds: ["target", "control"] });
      await f.recordText(importText, origin);
      const counts = await f.importTurns([{ ...messages[0], content: `Before. ${importText} After.` }, messages[1]]);
      if (origin === "forget") {
        assert.deepEqual(counts, { archived: 2, existing: 0, withheld: 0 });
        assert.deepEqual(await f.rawIds(), ["control"]);
      }
      await f.visibility(origin === "forget" ? f.control : f.ids);
    });
  }

  test("a text-withheld Raw import hides citing memories without archiving a turn", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    await f.recordText(importText, "forget");
    assert.deepEqual(await f.importTurns([{ ...messages[0], content: importText }]),
      { archived: 0, existing: 0, withheld: 1 });
    await f.visibility(f.control);
  });

  for (const forgottenFirst of [true, false]) {
    test(`same-ID Raw import keeps the archived copy and its memories visible with the forgotten copy ${forgottenFirst ? "first" : "last"}`, async t => {
      const f = await capture(t, { omittedArchiveIds: ["target"] });
      await f.recordText(importText, "forget");
      const forgotten = { ...messages[0], content: importText };
      const unrelated = { ...messages[0], content: "Copper conducts electricity." };
      const batch = forgottenFirst ? [forgotten, unrelated] : [unrelated, forgotten];
      assert.deepEqual(await f.importTurns(batch), { archived: 1, existing: 0, withheld: 1 });
      assert.equal((await f.rawRows()).find(({ messageId }) => messageId === unrelated.id)?.content, unrelated.content);
      await f.visibility(f.ids);
    });
  }

  test("service Raw import of a forgotten sentence hides citing memories without archiving the turn", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target", "control"] });
    // Full historical text facts let the service withhold a sentence inside a turn.
    await f.record({ kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(importText)], keyId: null } });
    const target = { ...messages[0], content: `Before. ${importText} After.` };
    const { client, sessionId } = event;
    assert.deepEqual(await f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target, messages[1]] }]),
      { imported: 1, duplicate: 0, suppressed: 1, invalid: 0 });
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  for (const warm of [false, true]) {
    test(`service Raw import keeps the forget verdict when redaction removes a sentence boundary${warm ? " with a warm Context Read" : ""}`, async t => {
      const f = await capture(t, { omittedArchiveIds: ["target"] });
      await f.record({ kind: "text", origin: "forget", mode: "full",
        text: { digests: [await hostedV1Digest(importText)], keyId: null } });
      if (warm) await f.visibility(f.ids);
      const target = { ...messages[0], content: `Before, password=sampleonly123. ${importText} After.` };
      const { client, sessionId } = event;
      assert.deepEqual(await f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target] }]),
        { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });
      assert.deepEqual(await f.rawIds(), ["control"]);
      await f.visibility(f.control);
    });
  }

  test("service Raw import keeps citing memories visible when an edit withholds an over-limit turn", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    const target = { ...messages[0], content: "Go. ".repeat(2001).trimEnd() };
    await f.recordText(target.content, "edit");
    await f.recordText(importText, "forget");
    const { client, sessionId } = event;
    assert.deepEqual(await f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target] }]),
      { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.ids);
  });

  test("direct Raw import validates and applies caller-forgotten positions", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    await assert.rejects(f.importTurns(messages, { withheld: [0], forgotten: [1] }), { code: "invalid_input" });
    assert.deepEqual(await f.importTurns([messages[0]], { withheld: [0], forgotten: [0] }),
      { archived: 0, existing: 0, withheld: 1 });
    assert.deepEqual(await f.rawIds(), ["control"]);
    await f.visibility(f.control);
  });

  for (const entry of ["service", "direct"]) {
    for (const blocker of ["window", "session fence", "rawSpan"]) {
      for (const origin of ["forget", "none", ...(blocker === "window" ? ["edit"] : [])]) {
        test(`${entry} Raw import under a ${blocker} ${origin === "none" ? "without" : `with ${origin}`} text`, async t => {
          let storage;
          let textOnlySnapshot = false;
          const f = await forgottenSourceFixture(async t => {
            storage = await open(t);
            return { ...storage, suppressions: { ...storage.suppressions,
              snapshot(tx, scope, candidates) {
                if (!textOnlySnapshot) return storage.suppressions.snapshot(tx, scope, candidates);
                const { occurredAtMs, ...textCandidates } = candidates;
                return storage.suppressions.snapshot(tx, scope, textCandidates);
              },
            } };
          }, t, { omittedArchiveIds: ["target"] });
          const { client, sessionId } = event;
          const target = { ...messages[0], content: origin === "forget" && entry === "service"
            ? `The checklist was opened. ${importText} The checklist was filed.` : importText };
          if (blocker === "window") {
            await f.record({ kind: "window", origin: "forget", client,
              window: { startMs: target.occurredAtMs - 1, endMs: target.occurredAtMs + 1 } });
          } else if (blocker === "session fence") {
            await storage.uow.run(f.scope.owner, { pauseLock: true }, tx => storage.raw.fenceSession(tx, f.scope, event));
          } else {
            const sessionKeyHash = storage.hashSessionKey?.(f.scope, client, sessionId) ??
              clock.sha256Hex(JSON.stringify([client, sessionId]));
            // A span paired with a memory forget fences the Raw turn without hiding its other citing memories.
            await f.record({ kind: "identity", origin: "forget", memoryId: "unrelated-memory" });
            await f.record({ kind: "rawSpan", origin: "forget", sessionKeyHash, messageKey: target.id,
              startUtf16: 0, endUtf16: target.content.length, contentDigest: clock.sha256Hex(target.content) });
          }
          if (origin === "forget" && entry === "service") {
            await f.record({ kind: "text", origin, mode: "full",
              text: { digests: [await hostedV1Digest(importText)], keyId: null } });
          } else if (origin !== "none") {
            await f.recordText(importText, origin);
          }
          await f.visibility(f.ids);
          if (entry === "service") {
            // SQLite rejects time-bearing snapshots for a span-fenced session. Ask the real
            // snapshot for text so the service can reach the real, span-aware import port.
            textOnlySnapshot = blocker === "rawSpan" && storage.hashSessionKey !== undefined;
            assert.deepEqual(await f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target] }]),
              { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });
            textOnlySnapshot = false;
          } else {
            assert.deepEqual(await f.importTurns([target]), { archived: 0, existing: 0, withheld: 1 });
          }
          await f.visibility(origin === "forget" ? f.control : f.ids);
        });
      }
    }
  }

  test("direct Raw import checks forget text even when the caller withheld the copy", async t => {
    const f = await capture(t, { omittedArchiveIds: ["target"] });
    await f.recordText(importText, "forget");
    await f.visibility(f.ids);
    assert.deepEqual(await f.importTurns([{ ...messages[0], content: importText }], { withheld: [0] }),
      { archived: 0, existing: 0, withheld: 1 });
    await f.visibility(f.control);
  });
}

import { CoreError } from "@cairn-ink/core";

export function forgottenImportRefusalTests(test, open, { captureControl = false, spanSnapshotRefuses = true } = {}) {
  const importText = "Keep the door shut!";
  const cases = [
    { title: "a Raw span with forget text", code: "ineligible", origin: "forget" },
    { title: "a Raw span without text", code: "ineligible" },
    { title: "a Raw span with edit text", code: "ineligible", origin: "edit" },
    { title: "a denial write failure", code: "ineligible", origin: "forget", failRecording: true },
    ...(captureControl ? [{ title: "disabled namespace capture", code: "capture_disabled", origin: "forget" }] : []),
  ];
  for (const { title, code, origin, failRecording } of cases) {
    test(`refused service Raw import preserves the public error after ${title}`, async t => {
      const { storage, state, disableCapture } = await open(t);
      let importing = false;
      let active = storage;
      const attempts = [];
      const f = await forgottenSourceFixture(() => ({
        ...storage,
        uow: { run: (...args) => active.uow.run(...args) },
        suppressions: { ...storage.suppressions,
          async snapshot(tx, scope, candidates) {
            if (importing && candidates.occurredAtMs !== undefined) {
              if (code === "capture_disabled") {
                // Exercise the actual namespace capture gate on the initial snapshot.
                return active.suppressions.snapshot(tx, scope, { client: candidates.client, sessionId: candidates.sessionId });
              }
              if (!spanSnapshotRefuses) throw new CoreError("ineligible");
            }
            return active.suppressions.snapshot(tx, scope, candidates);
          },
        },
        raw: { ...storage.raw,
          ...(storage.raw.recordForgottenImportSources && {
            async recordForgottenImportSources(tx, scope, session, batch, options) {
              const result = await active.raw.recordForgottenImportSources(tx, scope, session, batch, options);
              attempts.push({ ...result, ...options });
              if (failRecording) throw new CoreError("storage_error");
              return result;
            },
          }),
        },
      }), t, { omittedArchiveIds: ["target"] });
      const { client, sessionId } = event;
      // The original has a sentence boundary that redaction removes.
      const target = { ...messages[0], content: `Before, password=sampleonly123. ${importText} After.` };
      await f.enqueueCopy("The workshop lights are on.");
      if (code === "ineligible") {
        const sessionKeyHash = storage.hashSessionKey?.(f.scope, client, sessionId) ??
          clock.sha256Hex(JSON.stringify([client, sessionId]));
        await f.record({ kind: "identity", origin: "forget", memoryId: "unrelated-memory" });
        await f.record({ kind: "rawSpan", origin: "forget", sessionKeyHash, messageKey: target.id,
          startUtf16: 0, endUtf16: target.content.length, contentDigest: clock.sha256Hex(target.content) });
      }
      if (origin) await f.record({ kind: "text", origin, mode: "full",
        text: { digests: [await hostedV1Digest(importText)], keyId: null } });
      await f.visibility(f.ids);
      const denied = origin === "forget" && !failRecording ? 1 : 0;
      const before = await state(f.scope);

      async function importBatch() {
        active = code === "capture_disabled" ? disableCapture(f.scope) : storage;
        importing = true;
        try {
          await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [target] }]),
            { name: "CoreError", code, message: code });
        } finally {
          importing = false;
          active = storage;
        }
      }

      await importBatch();
      await f.visibility(denied ? f.control : f.ids);
      const after = await state(f.scope);
      assert.deepEqual(after.archive, before.archive);
      assert.equal(after.epoch, before.epoch + denied);
      assert.equal(after.revision, before.revision + denied);
      assert.deepEqual(attempts, [{ denied: origin === "forget" ? 1 : 0, forgotten: origin === "forget" ? [0] : [] }]);

      if (denied) {
        await importBatch();
        await f.visibility(f.control);
        assert.deepEqual(await state(f.scope), after);
        assert.deepEqual(attempts[1], { denied: 0, forgotten: [0] });
      }
    });
  }

  test("deny-only Raw import validates the entire batch and forgotten positions", async t => {
    const { storage, state } = await open(t);
    const f = await forgottenSourceFixture(() => storage, t, { omittedArchiveIds: ["target"] });
    const before = await state(f.scope);
    const denials = (batch, options) => storage.uow.run(f.scope.owner, { pauseLock: true },
      tx => storage.raw.recordForgottenImportSources(tx, f.scope, event, batch, options));
    for (const options of [undefined, null, {}, { forgotten: null }, { forgotten: [0, 0] },
      { forgotten: [2] }, { forgotten: [-1] }, { forgotten: [0.5] }, { forgotten: ["0"] },
      { forgotten: Array(1) }, { forgotten: [0], withheld: [0] }]) {
      await assert.rejects(denials(messages, options), { code: "invalid_input" });
    }
    for (const batch of [null, Array(1), [messages[0], { ...messages[1], id: "" }],
      [messages[0], { ...messages[1], role: "system" }]]) {
      await assert.rejects(denials(batch, { forgotten: [0] }), { code: "invalid_input" });
    }
    assert.deepEqual(await denials([], { forgotten: [] }), { denied: 0 });
    assert.deepEqual(await state(f.scope), before);
    await f.visibility(f.ids);
  });

  test("deny-only Raw import prefers an archived row and counts each matching address once", async t => {
    const { storage, state } = await open(t);
    const f = await forgottenSourceFixture(() => storage, t, { omittedArchiveIds: ["target"] });
    await f.recordText(importText, "forget");
    const before = await state(f.scope);
    const denials = (batch, forgotten) => storage.uow.run(f.scope.owner, { pauseLock: true },
      tx => storage.raw.recordForgottenImportSources(tx, f.scope, event, batch, { forgotten }));
    const batch = [
      { ...messages[1], content: importText }, messages[0], { ...messages[0], content: importText }, messages[0],
      { ...messages[0], id: "additional" }, { ...messages[0], id: "additional" },
    ];
    assert.deepEqual(await denials(batch, [0, 3, 4, 5]), { denied: 2 });
    const after = await state(f.scope);
    assert.deepEqual(after.archive, before.archive);
    assert.equal(after.epoch, before.epoch + 2);
    assert.equal(after.revision, before.revision + 2);
    await f.visibility(f.control);
    assert.deepEqual(await denials(batch, [0, 3, 4, 5]), { denied: 0 });
    assert.deepEqual(await state(f.scope), after);
  });
}
