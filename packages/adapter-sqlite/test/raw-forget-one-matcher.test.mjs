import assert from "node:assert/strict";
import test from "node:test";
import { allDigests, engineLegacyDigest, factIncarnationBody } from "@cairn-ink/core";
import { rawFactPolicy } from "../src/raw-facts.mjs";
import { sha256 } from "./storage-fixtures.mjs";

// All forgotten texts share one passage matcher. Together they must hide a message exactly when one of them alone hides it.
const scope = { owner: "owner", namespace: null }, session = { client: "synthetic-client", sessionId: "s" }, at = Date.UTC(2026, 9, 1);
const hashSession = (_scope, client, sessionId) => sha256(JSON.stringify([client, sessionId]));
let count = 0;
const stored = fact => ({ fact, factId: `fact-${++count}`, incarnation: sha256(factIncarnationBody(fact)), epoch: 1n, createdAtMs: at });
const text = (digests, rest) => stored({ ...scope, actionId: `action-${count}`, kind: "text", origin: "forget", mode: "exact",
  text: { digests, keyId: null }, ...rest });
const keyed = value => ({ alg: "hmac", value, pipeline: "core", redactionVersion: 3, keyId: "key" });

const lantern = "The lantern belongs to the old market.", ferry = "The ferry leaves at ten!", nuts = "弟弟對花生過敏。",
  code = "The gate opens with password=synthetic-gate-code.";
const facts = {
  lantern: text(await allDigests(lantern)),
  "nuts": text(await allDigests(nuts)),
  "a password, which is masked": text(await allDigests(code)),
  "the old engine's digest only": text([await engineLegacyDigest(ferry)]),
  "a digest with a key only": text([keyed(sha256("synthetic"))]),
  "the old words of a correction": text(await allDigests("The kettle is green."), { origin: "edit" }),
  "another namespace": text(await allDigests("The harbour opens at nine."), { namespace: "workspace" }),
  "a time window": stored({ ...scope, actionId: "window", kind: "window", origin: "forget", client: session.client, sessionKeyHash: null,
    window: { startMs: at - 1, endMs: at + 1 } }),
};
const messages = {
  "nothing": "The hallway light is on. The door is shut.",
  "the first fact alone": lantern,
  "the first fact between others": `Before that. ${lantern} After that.`,
  "the first fact in other letters": "Before that. ＴＨＥ  Lantern belongs\tto the old market. After that.",
  "the first fact across two lines": "Before that.\nThe lantern belongs\nto the old market.\nAfter that.",
  "a fact without spaces around it": `前面。${nuts}後面。`,
  "another password": "Before that. The gate opens with password=another-synthetic-code. After that.",
  "the old engine's fact": `Before that. ${ferry} After that.`,
  "the old words of a correction": "Before that. The kettle is green. After that.",
  "a fact of another namespace": "Before that. The harbour opens at nine. After that.",
  "two facts": `${lantern} Then. ${ferry}`,
  "too many sentences": "Go. ".repeat(2001),
  "too many sentences, with a fact": "Go. ".repeat(2001) + lantern,
  "too long": "x".repeat(200_001),
  "almost too long, with a fact": `${"x".repeat(199_000)}. ${lantern}`,
  "nothing at all": "",
};

for (const occurredAtMs of [at, at + 3_600_000, null]) test(`all facts together, message time ${occurredAtMs === null ? "unknown" : occurredAtMs - at}`, () => {
  const all = Object.values(facts), policies = all.map(fact => rawFactPolicy(scope, session, [fact], hashSession));
  const together = rawFactPolicy(scope, session, all, hashSession);
  for (const [name, content] of Object.entries(messages)) for (const options of [{}, { definiteOnly: true }]) {
    const message = { id: "m", role: "user", content, occurredAtMs };
    const alone = policies.map(policy => policy.hides(message, options));
    assert.equal(together.hides(message, options), alone.includes(true), `${name} ${JSON.stringify(options)}`);
  }
});

test("the messages tell the facts apart", () => {
  const verdicts = names => Object.fromEntries(Object.entries(messages).map(([name, content]) =>
    [name, [{}, { definiteOnly: true }].map(options => rawFactPolicy(scope, session, names.map(fact => facts[fact]), hashSession)
      .hides({ id: "m", role: "user", content, occurredAtMs: at }, options))]));
  const hidden = names => Object.entries(verdicts(names)).filter(([, [some]]) => some).map(([name]) => name);
  const sure = names => Object.entries(verdicts(names)).filter(([, [, certain]]) => certain).map(([name]) => name);
  const limits = ["too many sentences", "too many sentences, with a fact", "too long"];
  const lanterns = ["the first fact alone", "the first fact between others", "the first fact in other letters",
    "the first fact across two lines", "two facts"];
  assert.deepEqual(sure(["lantern"]), [...lanterns, "too many sentences, with a fact", "almost too long, with a fact"]);
  assert.deepEqual(hidden(["lantern"]), [...lanterns, ...limits, "almost too long, with a fact"]);
  assert.deepEqual(sure(["nuts"]), ["a fact without spaces around it"]);
  assert.deepEqual(sure(["a password, which is masked"]), ["another password"]);
  assert.deepEqual(sure(["the old engine's digest only"]), ["the old engine's fact", "two facts"]);
  assert.deepEqual(hidden(["another namespace"]), []);
});

test("a text that is too long to check is hidden, but not surely, whatever was asked first", () => {
  for (const order of [[false, true, false], [true, false, true]]) {
    const policy = rawFactPolicy(scope, session, [facts.lantern], hashSession);
    for (const definiteOnly of order) {
      assert.equal(policy.hides({ id: "m", role: "user", content: "x".repeat(200_001), occurredAtMs: at }, { definiteOnly }), !definiteOnly);
    }
  }
});

test("thirty forgotten texts cost one pass over a long message", async t => {
  const many = [];
  for (let i = 0; i < 30; i++) many.push(text(await allDigests(`The lantern ${i} belongs to the old market.`)));
  const content = Array.from({ length: 300 }, (_, i) => `The harbour opens at ${i}.`).join(" ");
  const { encode } = TextEncoder.prototype;
  let sentences = 0;
  t.mock.method(TextEncoder.prototype, "encode", function (part) { sentences++; return Reflect.apply(encode, this, [part]); });
  const cost = facts => {
    sentences = 0;
    assert.equal(rawFactPolicy(scope, session, facts, hashSession).hides({ id: "m", role: "user", content, occurredAtMs: at }), false);
    return sentences;
  };
  const one = cost(many.slice(0, 1));
  assert(one >= 300);
  assert.equal(cost(many), one);
});
