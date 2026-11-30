import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, fingerprintLegacyCapture, userFingerprintKey } from "../../core/src/index.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const exact = "Cedar writing desk";
const full = "Copper lantern beside the garden gate";

async function fixtures() {
  const current = await userFingerprintKey("fixture-current-key", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const retired = await userFingerprintKey("fixture-retired-key", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const { shingles } = await fingerprintLegacyCapture(full, current, HOSTED_FINGERPRINT_LABELS);
  const retiredCapture = await fingerprintLegacyCapture(full, retired, HOSTED_FINGERPRINT_LABELS);
  const legacy = await fingerprintLegacyCapture("Earlier wording", retired, HOSTED_FINGERPRINT_LABELS);
  const base = { ...scope, origin: "forget", actionId: "fixture" };
  const text = (mode, body) => ({ fact: { ...base, kind: "text", mode, text: body } });
  const facts = {
    exact: text("exact", { digests: [await coreDigest(exact)] }),
    full: text("full", { digests: [await coreDigest("Garden lighting")], shingles, keyId: current.id, embedding: [1, 0] }),
    legacyMac: text("exact", { digests: [{ alg: "hmac", pipeline: "hosted-v1", value: legacy.text_hmac,
      keyId: legacy.key_id, redactionVersion: 1 }] }),
    missingKey: text("full", { digests: [await coreDigest("Unrelated digest")], shingles: retiredCapture.shingles,
      keyId: retired.id, embedding: [0, 1] }),
    malformed: text("exact", { digests: [] }),
    session: { fact: { ...base, kind: "session", session: { client: "fixture", sessionId: "hidden-session" } } },
    window: { fact: { ...base, kind: "window", client: null, window: { startMs: 0, endMs: 50 } } },
  };
  return { current, facts };
}

const segments = [
  { sessionId: "thread", content: exact.toUpperCase(), occurredAtMs: 100 },
  { sessionId: "thread", content: full, occurredAtMs: 100 },
  { sessionId: "thread", content: "Earlier wording", occurredAtMs: 100 },
  { sessionId: "thread", content: "An ordinary linen curtain", occurredAtMs: 100 },
  { sessionId: "hidden-session", content: "An ordinary linen curtain", occurredAtMs: 10 },
  { sessionId: "thread", content: "A quiet afternoon. ".repeat(1_100), occurredAtMs: null },
].map((segment, index) => ({ client: "fixture", messageId: `m${index}`, ...segment }));

const sets = [
  ["exact"], ["full"], ["legacyMac"], ["missingKey"], ["malformed"], ["session"], ["window"],
  ["exact", "full", "legacyMac"], ["full", "missingKey"], ["malformed", "full"], ["session", "window", "full"],
];

const code = { visible: "v", withheld: "w", unavailable: "u" };

/** One character per segment and flag pair: (positiveOnly, recover) in the order ff, tf, ft, tt. */
async function table(facts, current, throwOnKeyFailure) {
  const rows = [];
  for (const names of sets) {
    const verdict = createRawFactVerdict(scope, names.map(name => facts[name]),
      { fingerprintKeys: () => [current], throwOnKeyFailure });
    let row = "";
    for (const segment of segments) {
      for (const [positiveOnly, recover] of [[false, false], [true, false], [false, true], [true, true]]) {
        row += await verdict(segment, positiveOnly, recover).then(result => code[result], () => "T");
      }
    }
    rows.push(`${names.join("+")} ${row}`);
  }
  return rows;
}

// Recorded on the per-row factHidesRow implementation (core-next 01a14a78) before facts were prepared.
const expected = {
  plain: [
    "exact wwwwvvvvvvvvvvvvvvvvuuuu",
    "full vvvvwwwwvvvvvvvvvvvvuuuu",
    "legacyMac uuvvuuvvuuvvuuvvuuvvuuuu",
    "missingKey uuvvuuvvuuvvuuvvuuvvuuuu",
    "malformed uuvvuuvvuuvvuuvvuuvvuuuu",
    "session vvvvvvvvvvvvvvvvwwwwvvvv",
    "window vvvvvvvvvvvvvvvvwwwwvvvv",
    "exact+full+legacyMac wwwwwwwwuuvvuuvvuuvvuuuu",
    "full+missingKey uuvvwwwwuuvvuuvvuuvvuuuu",
    "malformed+full uuvvuuwwuuvvuuvvuuvvuuuu",
    "session+window+full vvvvwwwwvvvvvvvvwwwwuuuu",
  ],
  throwing: [
    "exact wwwwvvvvvvvvvvvvvvvvuuuu",
    "full vvvvwwwwvvvvvvvvvvvvuuuu",
    "legacyMac uuvvuuvvuuvvuuvvuuvvuuuu",
    "missingKey TuvvTuvvTuvvTuvvTuvvuuuu",
    "malformed uuvvuuvvuuvvuuvvuuvvuuuu",
    "session vvvvvvvvvvvvvvvvwwwwvvvv",
    "window vvvvvvvvvvvvvvvvwwwwvvvv",
    "exact+full+legacyMac wwwwwwwwuuvvuuvvuuvvuuuu",
    "full+missingKey TuvvwwwwTuvvTuvvTuvvuuuu",
    "malformed+full uuvvuuwwuuvvuuvvuuvvuuuu",
    "session+window+full vvvvwwwwvvvvvvvvwwwwuuuu",
  ],
};

test("prepared raw fact verdicts keep the recorded truth table", async () => {
  const { current, facts } = await fixtures();
  const plain = await table(facts, current, false);
  const throwing = await table(facts, current, true);
  if (process.env.RAW_VERDICT_RECORD) console.log(JSON.stringify({ plain, throwing }, null, 2));
  assert.deepEqual(plain, expected.plain);
  assert.deepEqual(throwing, expected.throwing);
});

test("a raw fact verdict reads each forget fact once, however many rows it checks", async () => {
  const { current, facts } = await fixtures();
  let lengthReads = 0;
  const embedding = new Proxy([1, 0], {
    getOwnPropertyDescriptor(target, name) {
      if (name === "length") lengthReads++;
      return Reflect.getOwnPropertyDescriptor(target, name);
    },
  });
  const counted = { fact: { ...facts.full.fact, text: { ...facts.full.fact.text, embedding } } };
  const verdict = createRawFactVerdict(scope, [counted, facts.window],
    { fingerprintKeys: () => [current] });
  const rows = 40;
  for (let index = 0; index < rows; index++) {
    assert.equal(await verdict({ client: "fixture", sessionId: "thread", messageId: `row-${index}`,
      content: `An ordinary linen curtain, number ${index}`, occurredAtMs: 100 }), "visible");
  }
  assert.equal(lengthReads, 1);
});
