import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

if (process.argv[2] === "probe") {
  await probe();
} else {
  test("resolved and pending card dispositions release completed mask inputs", () => {
    const child = spawnSync(process.execPath, ["--expose-gc", import.meta.filename, "probe"], {
      encoding: "utf8",
    });
    // Only relay counts, even if an adapter error includes the fixture.
    const counts = child.stdout.match(/^counts [\w ]+$/gm) ?? [];
    assert.equal(child.status, 0, counts.join("\n"));
  });

  test("concurrent and repeated callers run the checks once", async () => {
    const { sourceDisposition } = await import("../src/masked-read.mjs");
    const gate = Promise.withResolvers();
    let calls = 0;
    const disposition = sourceDisposition([() => {
      calls++;
      return gate.promise;
    }]);
    const first = disposition();
    const second = disposition();
    gate.resolve("masked");
    assert.deepEqual(await Promise.all([first, second, disposition()]), Array(3).fill("masked-only"));
    assert.equal(await disposition(), "masked-only");
    assert.equal(calls, 1);
  });
}

async function probe() {
  const tokens = [], maps = [], entries = [];
  globalThis.trackMask = (token, map, entry) => {
    if (token) tokens.push(new WeakRef(token));
    if (map) maps.push(new WeakRef(map));
    if (entry) entries.push(new WeakRef(entry));
  };
  const hooks = registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/privacy/mask-spelling-memo.mjs")) return loaded;
      const source = Buffer.from(loaded.source).toString()
        .replace("let memo = results.get(read);", "globalThis.trackMask(read); let memo = results.get(read);")
        .replace("this.#size++;", "globalThis.trackMask(null, this.#byInput, entry); this.#size++;");
      return { ...loaded, source };
    },
  });
  const { createSqliteAdapter } = await import("../src/adapter.mjs");
  const { sourceDisposition } = await import("../src/masked-read.mjs");
  const { openStorage } = await import("../src/schema/open.mjs");
  const { scratch, seedFact, sha256 } = await import("./storage-fixtures.mjs");
  const { coreDigest } = await import("@cairn-ink/core");
  const { buildDocumentCard } = await import("@cairn-ink/core/routing");
  hooks.deregister();

  const scope = { owner: "owner", namespace: null };
  const contact = "The kiln contact is guest@example.test.";
  const file = scratch();
  const adapter = createSqliteAdapter(await openStorage(file.path), {
    capabilities: { contextRead: true, contextRawRead: true, documentCards: true },
  });
  try {
    const session = { client: "fixture", sessionId: "studio" };
    const messages = [contact, "Inventory remains here.", "Kiln phone 23456789! Inventory remains here."]
      .map((content, i) => ({ id: "proof-" + i, role: "user", content, occurredAtMs: 100 + i }));
    const refs = [];
    await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
      await adapter.raw.archive(tx, { ...session, scope, eventId: session.sessionId,
        payloadDigest: sha256(session.sessionId) }, messages);
      for (const message of messages) {
        const body = "Kiln storage instructions.";
        const { card } = await buildDocumentCard({ ...message, content: body },
          { scope, client: session.client, canonicalSessionKey: adapter.hashSessionKey(scope, session.client, session.sessionId) });
        const result = await adapter.documentCards.put(tx, scope, {
          id: card.id, scope, origin: "router", title: "Studio phone 23456789", body, contentHash: sha256(body),
          date: null, sourceMessage: { ...session, messageId: message.id }, sourceMemories: [], sentences: [], stale: [],
        });
        assert.equal(result.status, "inserted");
        refs.push({ type: "card", id: card.id, namespace: null });
      }
    });
    await seedFact(adapter, { ...scope, actionId: "contact", kind: "text", origin: "forget", mode: "exact",
      text: { digests: [await coreDigest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });

    const live = refs => new Set(refs.map(ref => ref.deref()).filter(Boolean));
    async function collect(label) {
      for (let i = 0; i < 6; i++) {
        await setImmediate();
        global.gc();
      }
      const retained = [...live(maps)].some(map => map.has(contact));
      console.log("counts", label, live(tokens).size, live(maps).size, live(entries).size, Number(retained));
      return retained || live(entries).size > 0;
    }
    // A check itself must be collectible even when it has no cache.
    function trackedDisposition() {
      const check = async () => "clear";
      return { held: sourceDisposition([check]), check: new WeakRef(check) };
    }
    const tracked = trackedDisposition();
    await tracked.held();
    await collect("standalone");
    if (tracked.check.deref()) {
      console.log("counts retainedCheck 1");
      process.exitCode = 1;
    }
    assert.equal(await tracked.held(), undefined);

    for (const mode of ["resolved", "pending", "duplicate", "vector"]) {
      tokens.length = maps.length = entries.length = 0;
      let held = await adapter.uow.run(scope.owner, { readOnly: true }, async tx => {
        const [first, second] = await adapter.documentCards.visibilityInputs(tx, scope,
          [refs[0], refs[mode === "duplicate" ? 0 : 2]], { forVectors: mode === "vector" });
        assert.equal(await first.sourceDisposition(), "masked-only");
        assert.ok(live(tokens).size && [...live(maps)].some(map => map.has(contact)));
        if (mode === "resolved") assert.equal(await second.sourceDisposition(), undefined);
        if (mode === "vector") {
          await second.sourceDisposition();
          return first.sourceDisposition;
        }
        return second.sourceDisposition;
      });
      if (await collect(mode)) process.exitCode = 1;
      assert.equal(await held(), mode === "duplicate" || mode === "vector" ? "masked-only" : undefined);
      held = null;
      if (await collect("released")) process.exitCode = 1;
    }
  } finally {
    await adapter.close();
    file.remove();
  }
}
