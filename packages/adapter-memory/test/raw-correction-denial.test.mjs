import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";

import { correctionCases, replayVisits, vectorVisits } from "./raw-correction-prefix.mjs";

export const now = Date.UTC(2026, 0, 1);
export const sha = value => createHash("sha256").update(value).digest("hex");
export const f1 = "Harbor pilots register the incoming vessels at sunrise.";
const f2 = "An acrobat practices somersaults each afternoon.";
const original = "Harbor pilots register the weather on wooden tablets.";
const unrelated = "Meadow saffron blossoms during autumn.";
const note = "Orchard keepers collect windfall pears.";
const title = "Apricot symposium";
const linked = "linked-folio", direct = "direct-journal";
const author = { kind: "mcp", client: null, sessionId: null };
const session = { client: "capture", sessionId: "harbor-session" };
const address = { ...session, messageId: "wharf-turn" };
const page = { limit: 30, cursor: null };
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v).toLowerCase();

export function serviceFor(storage, requests = []) {
  const clock = { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha,
    hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") };
  return createMemoryService({ storage, clock, config: {}, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    documentCardSessionKey: ({ client, sessionId }) => sha(JSON.stringify([client, sessionId])),
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call(stage, request) {
      requests.push(request);
      assert.equal(stage, "extract");
      return { items: [{ content: note, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      requests.push(texts);
      return texts.map(text => {
        const vector = new Float32Array(1536);
        vector[text.toLowerCase().includes("orchard") ? 2 : text.toLowerCase().includes("acrobat") ? 1 : 0] = 1;
        return vector;
      });
    } },
  });
}

export async function remember(service, scope, text = f1) {
  const saved = await service.save(scope, text, author, "fact");
  assert.equal(saved.status, "saved");
  return async () => assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
}

export function member(root, before, after, expectedVersion = 0, amends = null, start = 0) {
  return { ...root, expectedVersion, step: { correctionId: randomUUID(), start, end: before.length,
    after, createdAtMs: now + expectedVersion, amends, state: after === before.slice(start) ? "withdrawn" : "active" } };
}

async function fixture(open, mode, withDependents = true, forgetFirst = false) {
  const scope = { owner: randomUUID(), namespace: null };
  const { storage, denied, outage, corrupt, clearDenial } = await open(scope, mode);
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  const inFact = [], inWrite = [], requests = [];
  const { suppressions, rawCorrections } = storage;
  const service = serviceFor({ ...storage, suppressions: { ...suppressions,
    ...(mode === "forward" && { acceptsForgetText: true }),
    async writeFact(tx, fact, ...args) {
      const result = await suppressions.writeFact(tx, fact, ...args);
      if (fact.kind === "text" && fact.origin === "forget") {
        inFact.push({ count: await denied(tx, address), mode: fact.mode, text: args[1]?.forgetText });
      }
      return result;
    },
  } }, requests);
  const forget = await remember(service, scope);
  const forgetOther = await remember(service, scope, f2);
  const component = at => read(async tx => (await rawCorrections.component(tx, scope, at)).root);
  async function seed(at, content = original) {
    const key = { scope, ...at, eventId: randomUUID(), payloadDigest: sha(content) };
    const message = { id: at.messageId, role: "user", content, occurredAtMs: now };
    assert.equal((await write(tx => storage.raw.archive(tx, key, [message]))).archived, 1);
    return component(at);
  }
  const history = at => read(async tx => (await rawCorrections.forAddresses(tx, scope, [at]))[0]);
  async function correct(tx, members, target = scope) {
    const result = await rawCorrections.write(tx, target, { groupId: randomUUID(), members });
    assert.equal(result.status, "written");
    inWrite.push(await Promise.all(members.map(m => denied(tx, m.address))));
    return result;
  }
  const api = { scope, storage, denied, outage, corrupt, clearDenial, write, read, service, forget, forgetOther,
    seed, correct, inFact, inWrite, history, requests };
  if (!withDependents) return api;
  if (forgetFirst) await forget();
  const event = { ...session, eventId: "event" };
  const messages = [{ id: address.messageId, role: "user", content: original, occurredAtMs: now }];
  assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
  const done = await service.runCapture(scope, event);
  assert.equal(done.status, "done");
  const [{ id, revision }] = done.result.memories;
  const root = await component(address);
  const { placement, documentCards } = storage;
  const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
  const { createdTopics } = await write(tx => placement.applyPlacement(tx, scope, {
    indexRevision, memoryRevisions: [{ memoryId: id, revision }],
  }, { items: [{ memoryId: id, parentIds: [], newL1: { title, parentL2Ids: [] } }] }));
  const topicId = createdTopics[0].id;
  const cards = [[linked, "Copper binding"], [direct, "Velvet binding"]];
  for (const [card, body] of cards) {
    const result = await write(tx => documentCards.put(tx, scope, {
      id: card, scope, origin: card === direct ? "router" : "manual", title, body,
      contentHash: sha(body), date: null, sentences: [], stale: [],
      sourceMessage: card === direct ? address : null, sourceMemories: card === direct ? [] : [{ id, revision }],
    }));
    assert.equal(result.status, "inserted");
  }
  const markers = [id, "Orchard", topicId, title, ...cards.flat(), root.rawId, address.messageId,
    "tablets", "vessels", "saffron", f1, note];
  async function inspect(visible, applied = original, ids = []) {
    requests.length = 0;
    const responses = [
      ["list", await service.recent(scope, page), id, note],
      ["find", await service.find(scope, "Orchard", { kinds: ["memory"], limit: 20 }), id, note],
      ["read", await service.read(scope, { type: "memory", id }), id, note, address.messageId],
      ["title", await read(tx => placement.catalog(tx, scope, page)), topicId, title],
      ...await Promise.all(cards.map(async ([card, body]) =>
        [card, await read(tx => documentCards.get(tx, scope, card)), card, body])),
      ["Raw list", await service.listRawMessages(scope, page), address.messageId],
      ["Raw applied", await service.readRawApplied(scope, { refs: [address] }), address.messageId, applied, ...ids],
      ["Raw find", await service.find(scope, applied.split(" ")[0], { kinds: ["raw"], limit: 20 }), address.messageId],
      ["Raw export", await service.exportRawCorrections(scope, page), ...(ids.length ? [address.messageId] : [])],
      ["model", requests],
    ];
    const failures = [];
    for (const [name, response, ...positive] of responses) {
      const payload = json(response);
      for (const marker of visible ? positive : [...markers, ...ids]) {
        if (payload.includes(marker.toLowerCase()) !== visible) failures.push([name, marker]);
      }
    }
    assert.deepEqual(failures, []);
  }
  await inspect(true);
  return { ...api, root, inspect, linkedCard: tx => documentCards.get(tx, scope, linked) };
}

export async function matrix(t, open, modes, postgres = false) {
  for (const mode of modes) {
    await correctionCases(t, mode, () => fixture(open, mode), member, original, f1, unrelated, postgres);
    for (const order of ["before", "after"]) {
      for (const shape of ["one", "partial", "intermediate", "unrelated", "twin", "race"]) {
        await t.test([order, mode, shape].join(" "), async () => {
          const forgetFirst = order === "after" && shape === "one";
          const f = await fixture(open, mode, true, forgetFirst);
          const hidden = !["unrelated", "twin"].includes(shape);
          const before = order === "before";
          const split = original.indexOf("weather");
          const first = shape === "partial" ? member(f.root, original, f1.slice(split), 0, null, split) :
            member(f.root, original, shape === "unrelated" ? unrelated : f1);
          const ids = [first.step.correctionId];
          let sameTx;
          const apply = () => f.write(async tx => {
            const prior = json(await f.linkedCard(tx));
            for (const marker of [linked, "copper binding"]) assert.ok(prior.includes(marker));
            await f.correct(tx, [first]);
            sameTx = json(await f.linkedCard(tx));
          });
          if (shape === "race") {
            // Launch the contender while the winner holds both locks, then let it commit.
            const run = f.storage.uow.run.bind(f.storage.uow);
            let contender;
            f.storage.uow.run = (owner, options, fn) => run(owner, options, async tx => {
              if (!options.readOnly && options.pauseLock && !contender) {
                contender = Promise.resolve().then(before ? f.forget : apply);
              }
              return fn(tx);
            });
            await (before ? apply() : f.forget());
            assert.ok(contender);
            await contender;
          } else {
            if (!before && !forgetFirst && shape !== "twin") await f.forget();
            await apply();
          }
          if (shape === "intermediate") {
            const next = member(f.root, original, unrelated, 1, ids[0]);
            await f.write(tx => f.correct(tx, [next]));
            ids.push(next.step.correctionId);
          }
          if (before && !["twin", "race"].includes(shape)) await f.forget();
          const observed = { inFact: [...f.inFact], inWrite: [...f.inWrite] };
          const applied = ["unrelated", "intermediate"].includes(shape) ? unrelated : f1;
          await f.inspect(!hidden, applied, ids);
          if (hidden && !before) assert.equal(sameTx, "null");
          else for (const marker of [linked, "copper binding"]) assert.ok(sameTx.includes(marker));
          assert.deepEqual(observed.inWrite, ids.map(() => [Number(hidden && !before)]));
          assert.deepEqual(observed.inFact, shape === "twin" ? [] : [{
            count: Number(before && hidden), mode: mode === "exact" ? "exact" : "full",
            text: mode === "forward" || (mode === "full" && f.storage.name === "postgres") ? f1 : undefined,
          }]);
          if (shape !== "twin") {
            await f.forgetOther();
            await f.inspect(!hidden, applied, ids);
          }
        });
      }
    }
    for (const scenario of ["group", "stale", "rollback", "repeat", "incomplete", "budget",
      ...(mode === "exact" ? [] : ["outage"])]) {
      await t.test("atomic " + mode + " " + scenario, async () => {
        const f = await fixture(open, mode, false);
        const a = await f.seed({ ...address, messageId: "sibling" });
        const b = await f.seed(address);
        const pair = [member(a, original, unrelated), member(b, original, f1)];
        await f.forget();
        const snapshot = () => f.read(async tx => {
          const refs = pair.map(m => m.address);
          return json([await f.storage.rawCorrections.forAddresses(tx, f.scope, refs),
            await Promise.all(refs.map(at => f.denied(tx, at)))]);
        });
        if (scenario === "incomplete") {
          await f.write(tx => f.correct(tx, [pair[0]]));
          await f.corrupt(a);
          pair[0] = member(a, original, f1, 1, pair[0].step.correctionId);
        }
        if (scenario === "budget") {
          const long = "x. ".repeat(1700) + "tail";
          const c = await f.seed({ ...address, messageId: "long" }, long);
          pair.push(member(c, long, "y. ".repeat(302), 0, null, long.length - 4));
        }
        const initial = await snapshot();
        if (scenario === "stale") {
          pair[1].expectedVersion++;
          const result = await f.write(tx => f.storage.rawCorrections.write(tx, f.scope, { groupId: randomUUID(), members: pair }));
          assert.deepEqual(result, { status: "stale", index: 1 });
        } else if (scenario === "rollback") {
          const rollback = new Error("roll back staged correction");
          await assert.rejects(f.write(async tx => {
            await f.correct(tx, pair);
            throw rollback;
          }), error => error === rollback || ["internal_error", "storage_error"].includes(error.code));
          assert.deepEqual(f.inWrite, [[0, 1]]);
        } else if (["outage", "budget", "incomplete"].includes(scenario)) {
          const restore = scenario === "outage" ? await f.outage() : undefined;
          try {
            await assert.rejects(f.write(tx => f.correct(tx, pair)), error => {
              assert.equal(error.code, "ineligible");
              assert.equal(json(error).includes(f1.toLowerCase()), false);
              assert.equal(error.message, "ineligible");
              assert.equal("index" in error || "positions" in error || "cause" in error, false);
              return true;
            });
          } finally { restore?.(); }
        } else {
          const first = await f.write(tx => f.correct(tx, pair));
          assert.deepEqual(first.members.map(m => m.applied.text), [unrelated, f1]);
          assert.deepEqual(f.inWrite, [[0, 1]]);
          if (scenario === "repeat") {
            const undo = member(b, original, original, 1, pair[1].step.correctionId);
            await f.write(tx => f.correct(tx, [undo]));
            assert.deepEqual(f.inWrite[1], [1]);
            assert.equal((await f.history(address)).applied, null);
          }
          return;
        }
        assert.equal(await snapshot(), initial);
      });
    }
  }
}

if (!import.meta.url.includes("?shared")) {
  // Inspect the transaction's private working copy without adding a production test port.
  const file = new URL("../src/unit-of-work.mjs", import.meta.url);
  const hooks = registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (url !== file.href) return result;
    return { ...result, source: "export const working = new WeakMap();\n" + result.source.toString()
      .replace("issued.set(tx, issuedRun);", "issued.set(tx, issuedRun); working.set(tx, issuedRun);") };
  } });
  const { createMemoryAdapter } = await import("../src/index.mjs");
  const { working } = await import(file);
  const { receiptAddressKey } = await import("../src/receipt-read-safety.mjs");
  hooks.deregister();
  test("one pass over correction history", t => replayVisits(t, sha));
  async function open(scope, mode, search = false) {
    const keyed = mode !== "exact";
    const storage = createMemoryAdapter({ now: () => now, capabilities: { rawArchive: true, rawCorrections: true,
      placement: true, documentCards: true, documentCardSearch: search, inspect: true, fingerprintKey: keyed, shingleSuppression: keyed } });
    return { storage,
      denied: (tx, at) => Number(working.get(tx).state.forgottenSources.has(receiptAddressKey(null, at))),
      clearDenial: at => storage.uow.run(scope.owner, {}, tx => {
        const run = working.get(tx);
        assert.ok(run.state.forgottenSources.delete(receiptAddressKey(null, at)));
        run.stateWritten = true;
      }),
      corrupt: root => storage.uow.run(scope.owner, {}, tx => {
        const run = working.get(tx);
        run.state.rawCorrections.applied.get(root.rawId).hash = "0".repeat(64);
        run.stateWritten = true;
      }),
      outage() {
        const sign = crypto.subtle.sign;
        crypto.subtle.sign = () => Promise.reject(new Error(f1 + " position 1"));
        return () => { crypto.subtle.sign = sign; };
      },
    };
  }
  test("correction erases fork vectors without scanning unrelated sessions", t => vectorVisits(t,
    () => fixture((scope, mode) => open(scope, mode, true), "exact", false),
    tx => working.get(tx).state, member, original, f1, now));
  test("memory correction denial", t => matrix(t, open, ["exact", "full", "forward"]));
}
