import assert from "node:assert/strict";
import { correctionDenials } from "../../core/src/raw-corrections/storage.mjs";

// A structurally valid Scope need not enumerate either field.
class Personal {
  constructor(owner) { this.owner = owner; }
  get namespace() { return null; }
}

export async function correctionCases(t, mode, create, member, original, f1, clean, postgres) {
  const split = original.indexOf("weather");
  const shapes = postgres ? ["getter", "nonenumerable"] : ["omitted", "undefined"];
  for (const shape of [...shapes, "prefix"]) {
    for (const forget of [true, false]) {
      await t.test([mode, shape, forget ? "forgotten" : "visible"].join(" "), async () => {
        const f = await create();
        const { owner } = f.scope;
        const target = {
          getter: new Personal(owner),
          nonenumerable: Object.defineProperty({ owner }, "namespace", { value: null }),
          omitted: { owner },
          undefined: { owner, namespace: undefined },
          prefix: f.scope,
        }[shape];
        if (forget) await f.forget();
        const ids = [];
        const write = async after => {
          const next = member(f.root, original, after, ids.length, ids.at(-1) ?? null, split);
          await f.write(async tx => {
            await f.correct(tx, [next], target);
            if (forget) assert.equal(await f.linkedCard(tx), null);
          });
          ids.push(next.step.correctionId);
        };
        const hit = f1.slice(split);
        if (shape === "prefix") {
          await write(hit);
          // Model a pre-guard history. Only the partial replacement at v1
          // reconstructs the forgotten sentence. Neither v2 nor v3 does.
          if (forget) await f.clearDenial(f.root.address);
          await f.write(async tx => {
            assert.equal(await f.denied(tx, f.root.address), 0);
            const next = member(f.root, original, "the tide.", 1, ids[0], split);
            await f.correct(tx, [next]);
            ids.push(next.step.correctionId);
          });
          assert.deepEqual(f.inWrite, [[Number(forget)], [Number(forget)]]);
          if (forget) await f.clearDenial(f.root.address);
          assert.equal(await f.read(tx => f.denied(tx, f.root.address)), 0);
          await write(clean);
          assert.deepEqual(f.inWrite.at(-1), [Number(forget)]);
          await f.inspect(!forget, original.slice(0, split) + clean, forget ? ids : ids.slice(-1));
        } else if (postgres) {
          const first = member(f.root, original, clean, 0, null, split);
          await f.write(tx => f.correct(tx, [first]));
          ids.push(first.step.correctionId);
          await write(hit);
          assert.deepEqual(f.inWrite, [[0], [Number(forget)]]);
          await f.inspect(!forget, f1, forget ? ids : ids.slice(-1));
        } else {
          await assert.rejects(write(hit), { code: "invalid_input" });
          assert.equal((await f.history(f.root.address)).version, 0);
          await f.inspect(true);
          const valid = member(f.root, original, hit, 0, null, split);
          await f.write(tx => f.correct(tx, [valid]));
          assert.deepEqual(f.inWrite, [[Number(forget)]]);
          await f.inspect(!forget, f1, [valid.step.correctionId]);
        }
      });
    }
  }
}

export async function replayVisits(t, sha) {
  const counts = [];
  for (const depth of [4, 8, 16, 64]) {
    let visits = 0;
    const original = "a";
    const steps = Array.from({ length: depth }, (_, i) => ({
      version: i + 1, correctionId: String(i + 1), start: 0, end: 1, after: String(i + 1),
      state: i >= depth - 2 ? "active" : "amended",
      get amends() { visits++; return i ? String(i) : null; },
    }));
    const step = steps.pop();
    const text = String(depth - 1);
    const address = { client: "c", sessionId: "s", messageId: "m" };
    const seen = [];
    const denied = await correctionDenials([{ address, step, applied: { text: step.after } }],
      [{ original, history: steps, projection: { text, hash: sha(text), version: depth - 1 } }],
      async ({ content }) => {
        seen.push(content);
        return content === "1" ? "withheld" : "visible";
      });
    assert.deepEqual(denied, [address]);
    assert.deepEqual(seen, [step.after, ...steps.map(s => s.after), step.after]);
    t.diagnostic(JSON.stringify({ depth, visits, verdicts: seen.length }));
    counts.push({ visits, depth });
  }
  for (const { visits, depth } of counts) assert.ok(visits <= depth * 2);
}

export async function vectorVisits(t, create, stateOf, member, original, f1, now) {
  const counts = [];
  for (const sessions of [1, 4, 16, 64]) {
    const f = await create();
    const { storage, scope } = f;
    await f.forget();
    const client = "quay";
    const address = { client, sessionId: "root", messageId: "incoming" };
    const root = await f.seed(address);
    await f.write(async tx => {
      for (let i = 0; i < sessions; i++) {
        const key = { scope, client, sessionId: i ? "other-" + i : address.sessionId,
          eventId: "event-" + i, payloadDigest: "a".repeat(64) };
        await storage.raw.recordLineage(tx, key, [{ id: i ? "other" : address.messageId, role: "user",
          content: original, occurredAtMs: now }]);
      }
    });
    for (const id of ["fork", "twin", "unrelated"]) {
      const sourceMessage = { ...address, sessionId: id };
      await f.seed(sourceMessage, id === "fork" ? original : "An unrelated sailing log.");
      const card = { scope, id, origin: "router", title: id, body: id, contentHash: id, date: null,
        sourceMessage, sourceMemories: [], sentences: [], stale: [] };
      assert.equal((await f.write(tx => storage.documentCards.put(tx, scope, card,
        { model: "fixture", vector: Float32Array.of(1, 0) }))).status, "inserted");
    }
    let visits = 0;
    await f.write(async tx => {
      const state = stateOf(tx);
      const embedded = () => [...state.documentCards.get(null)].filter(([, row]) => row.embedding).map(([id]) => id);
      assert.deepEqual(embedded(), ["fork", "twin", "unrelated"]);
      const roots = state.rawAnchors.get(client);
      assert.equal(roots.size, sessions);
      roots.values = function* () {
        for (const root of Map.prototype.values.call(this)) {
          visits++;
          yield root;
        }
      };
      try {
        await f.correct(tx, [member(root, original, f1)]);
      } finally { delete roots.values; }
      assert.deepEqual(f.inWrite, [[1]]);
      assert.deepEqual(embedded(), ["twin", "unrelated"]);
    });
    t.diagnostic(JSON.stringify({ sessions, visits }));
    counts.push(visits);
  }
  assert.ok(counts.every(count => count <= 3));
}
