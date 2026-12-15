import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const symbol = Symbol.for("cairn.test.mask-keyed-exact-parity");
const probe = globalThis[symbol] = { full: false, shingleScans: 0 };
const fingerprintUrl = new URL("../src/privacy/fingerprint.mjs", import.meta.url).href;
const withholdsUrl = new URL("../src/privacy/withholds.mjs", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== fingerprintUrl && url !== withholdsUrl) return loaded;
    const binding = `const exactProbe = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(symbol))})];\n`;
    const source = Buffer.from(loaded.source).toString("utf8")
      .replace("function signShingles(text, mac) {",
        "function signShingles(text, mac) { exactProbe.shingleScans++;")
      .replace("{ requireRetainedEvidence: true, exactOnly }",
        "{ requireRetainedEvidence: true, exactOnly: exactOnly && !exactProbe.full }");
    return { ...loaded, source: binding + source };
  },
});
const [{ coreDigest, coreFingerprintLabels, legacyExactMac, passageShingles, userFingerprintKey },
  { createTextWithholding, prepareMaskedTextRead },
  { prepareMemoryText }] = await Promise.all([
  import(fingerprintUrl), import(withholdsUrl), import("../src/privacy/text.mjs"),
]).finally(() => hooks.deregister());

const scope = { owner: "fixture-owner", namespace: null };
const contact = "星期五請聯絡 0200-000-000，下午送達 studio。";
const original = "這一版備忘會在交班時更新。 Update the review notes after lunch.";
const stored = prepareMemoryText(contact);
assert.match(stored, /\[REDACTED\]/u);
const overflow = Array.from({ length: 180 }, (_, i) => `班次 ${i} 已完成清冊。 Place the tray back in storage.`).join(" ");
const active = await userFingerprintKey("active fixture material", scope.owner, coreFingerprintLabels);
const retained = await userFingerprintKey("retained fixture material", scope.owner, coreFingerprintLabels);

const fact = (actionId, digests, marked = true) => ({
  ...scope, actionId, kind: "text", origin: "forget", mode: "exact",
  text: { digests, ...(marked && { maskedSpans: 1 }) },
});

async function readBoth(read, cases) {
  const results = [];
  for (const text of cases) {
    const actual = await read([text]);
    probe.full = true;
    try {
      assert.deepEqual(actual, await read([text]));
    } finally {
      probe.full = false;
    }
    results.push(actual.outcome);
  }
  return results;
}

test("exact keyed comparison retains the legacy MAC and both verdict lanes", async () => {
  const legacy = { ...await coreDigest(stored, active), value: await legacyExactMac(stored, active, coreFingerprintLabels) };
  const clearFact = fact("original", [await coreDigest(original, active)], false);
  const maskedFact = fact("contact", [legacy]);
  const load = async () => ({ fingerprintKey: active });
  const read = await prepareMaskedTextRead(scope, [clearFact, maskedFact], load);
  const originalRead = await createTextWithholding(scope, [clearFact, maskedFact], load, false);
  assert.equal(await originalRead([original]), true);
  assert.equal(await originalRead([contact]), false);

  probe.shingleScans = 0;
  assert.equal((await read([contact])).outcome, "masked");
  assert.equal(probe.shingleScans, 0);
  let state = 0x8d29179b;
  const choices = ["請確認新一批工具。", "Look at the working schedule after lunch.", "紀錄 2025/04/12，review v2.4.1。"];
  const mixed = Array.from({ length: 48 }, (_, i) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return `第 ${i} 批。` + choices[(state >>> 16) % choices.length].repeat(1 + state % 7) +
      (i % 3 === 0 ? " Contact fixture@example.test." : "");
  });
  const outcomes = await readBoth(read, [original, contact, ...mixed, overflow]);
  assert.deepEqual(outcomes.slice(0, 2), ["clear", "masked"]);
  assert.ok(outcomes.slice(2).every(outcome => outcome === "clear"));
  assert.ok(probe.shingleScans > 0);

  const full = { ...maskedFact, mode: "full", text: { ...maskedFact.text, keyId: active.id,
    shingles: await passageShingles(stored, active, coreFingerprintLabels) } };
  const fullRead = await prepareMaskedTextRead(scope, [clearFact, full], load);
  probe.shingleScans = 0;
  assert.equal((await fullRead([contact])).outcome, "masked");
  assert.ok(probe.shingleScans > 0);
  await readBoth(fullRead, mixed.slice(0, 8));
});

test("a retained signer can still fail on a shingle after its exact MAC succeeds", async () => {
  const wanted = { ...await coreDigest(stored, retained), label: "core" };
  const marked = fact("retained", [wanted]);
  const encoder = new TextEncoder();
  for (const fail of ["never", "any", "shingle"]) {
    const read = await prepareMaskedTextRead(scope, [marked], async () => ({
      fingerprintKey: active,
      digesters: [{
        alg: "hmac", keyId: retained.id, label: "core",
        async mac(preimage) {
          if (fail === "any" || (fail === "shingle" && [...preimage].length === 4)) {
            throw new Error("Fixture signer unavailable");
          }
          return Buffer.from(await crypto.subtle.sign("HMAC", retained.signingKey, encoder.encode(preimage))).toString("hex");
        },
      }],
    }));
    const actual = await readBoth(read, [contact, original]);
    assert.deepEqual(actual, [fail === "never" ? "masked" : "unavailable", "clear"]);
  }
});
