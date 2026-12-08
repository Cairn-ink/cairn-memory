import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { coreDigest, hostedV1Digest } from "@cairn-ink/core";

const url = new URL("../src/raw-facts.mjs", import.meta.url).href;
const probe = globalThis[Symbol.for("cairn.test.plain-original-digests")] = { full: false, digests: 0 };
const hooks = registerHooks({
  load(specifier, context, next) {
    const loaded = next(specifier, context);
    if (specifier !== url) return loaded;
    const source = Buffer.from(loaded.source).toString("utf8")
      .replace("function plainSentenceDigest(content) {", "function plainSentenceDigest(content) { if (probe.full) return;")
      .replace("function exactDigests(content) {", "function exactDigests(content) { probe.digests++;");
    return { ...loaded, source: 'const probe = globalThis[Symbol.for("cairn.test.plain-original-digests")];\n' + source };
  },
});
const { importTextBlocked, rawFactPolicy } = await import(url).finally(() => hooks.deregister());

const scope = { owner: "owner", namespace: null };
const session = { client: "fixture", sessionId: "studio" };
const hashSession = () => "a".repeat(64);
const message = content => ({ id: "turn", role: "user", content, occurredAtMs: 1 });
const textFact = (digest, { mode = "exact", origin = "forget", ...extra } = {}) => ({
  fact: { ...scope, actionId: "fixture", kind: "text", mode, origin, text: { digests: [digest], ...extra } },
});

test("plain original aliases agree with the full Raw and receipt paths on all fact domains", async () => {
  const saved = "The kiln guide is retired.";
  const byCore = await coreDigest(saved);
  const byHosted = await hostedV1Digest(saved);
  const keyed = { ...byCore, alg: "hmac", keyId: "retained" };
  const onlySha = [textFact(byCore)];
  const fullSha = [textFact(byHosted, { mode: "full" })];
  const mixed = [textFact(byHosted), textFact(keyed)];
  const withSpan = [...onlySha, { fact: {
    ...scope, actionId: "span", kind: "rawSpan", origin: "forget",
    sessionKeyHash: hashSession(), contentDigest: "b".repeat(64), messageKey: "turn", startUtf16: 0, endUtf16: 1,
  } }];
  const digestSets = [[], onlySha, fullSha, mixed, withSpan, [textFact(keyed, { mode: "full", keyId: "retained" })]];
  let seed = 0x5ab68731;
  const texts = [saved, "   The KILN  guide is retired.", "A note. The kiln guide is retired.", "Kiln.", " ",
    "A Bearer 1234567890abcd", "AKIAABCDEFGHIJKLMNOP.", "The kiln guide is retired.\n", "The Kiln guide is retired.",
    "The kiln guide is retired.\0", "Kiln ".repeat(800) + ".", "The kiln guide is retired. A second sentence."];
  for (let i = 0; i < 25; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    texts.push(`Kiln inventory ${seed >>> 16} is on shelf ${i}.`);
  }
  const legacy = new Set([byCore.value]);
  const compare = (text, facts) => {
    const raw = rawFactPolicy(scope, session, facts, hashSession);
    return [
      raw.hides(message(text)), raw.hides(message(text), { definiteOnly: true }),
      importTextBlocked(facts, text), importTextBlocked(facts, text, legacy, byCore.value),
      importTextBlocked(facts, text, legacy, undefined, false),
    ];
  };
  for (const text of texts) {
    for (const facts of digestSets) {
      const actual = compare(text, facts);
      probe.full = true;
      try {
        assert.deepEqual(actual, compare(text, facts), text);
      } finally {
        probe.full = false;
      }
    }
  }
  assert.deepEqual(compare(saved, onlySha), [true, true, true, true, true]);
  assert.deepEqual(compare("Unrelated kiln inventory.", [textFact(keyed)]), [true, false, true, true, false]);

  probe.digests = 0;
  assert.equal(rawFactPolicy(scope, session, onlySha, hashSession).hides(message("Unrelated kiln inventory.")), false);
  assert.equal(importTextBlocked(onlySha, "Unrelated kiln inventory."), false);
  assert.equal(probe.digests, 0);
});
