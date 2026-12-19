import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { deliveryMaskFacts } from "../../core/src/privacy/mask-evidence.mjs";
import { deliveryRows } from "../src/delivery-sources.mjs";

const owner = "harbor";
const scope = { owner, namespace: "workshop" };
const hidden = "Contact the pilot at ferry@example.org.";
const clear = "The deck is clean.";
const digest = await hostedV1Digest("Contact the pilot at [REDACTED].");
const fact = (namespace, overrides) => ({ factId: "pilot", incarnation: "version",
  fact: { owner, namespace, origin: "forget", kind: "text", mode: "exact",
    text: { digests: [digest], maskedSpans: 1 }, ...overrides } });
const address = { client: "fixture", session_id: "fork", message_id: "witness" };
const candidate = id => ({ memory: { id, scope }, hidden: false });
const provider = () => [];
const options = { lineageSecret: "synthetic", fingerprintKeys: provider };

async function project(facts, config, snapshot, content = clear) {
  const queries = [];
  const query = async (sql, values) => {
    queries.push(sql);
    if (!sql.startsWith("WITH delivery_citations")) {
      assert.ok(sql.includes("JOIN capture_raw_lineage"));
      const [{ content_mac }] = JSON.parse(values[1]);
      assert.ok(content_mac);
      return { rows: [{ position: 0, client: address.client, session_id: "personal", content_mac }] };
    }
    if (!values[1].length) {
      assert.equal(values[3], null);
      // The original admission proves the root. Its later archived
      // spelling must still be judged in the personal scope.
      const root = { ...address, session_id: "personal" };
      return { rows: [{ ...root, ids: ["0"],
        admitted: [[root.client, { messages: [{ id: root.message_id, role: "user", content, occurredAtMs: 1 }] }, null]],
        archive: [{ ...root, steps: [], content: hidden, role: "user" }] }] };
    }
    assert.equal(values[6], scope.namespace);
    return { rows: [{ ...address, ids: ["linked"], possible_root: true,
      admitted: [[address.client, { messages: [{ id: address.message_id, role: "user", content, occurredAtMs: 1 }] }, null]] }] };
  };
  const visibility = { sourceMasks: id => deliveryMaskFacts(facts, id) };
  const rows = await deliveryRows(query, owner, visibility, [candidate("linked"), candidate("independent")], config, snapshot);
  return { output: rows.filter(row => !row.hidden).map(row => row.memory), queries };
}

test("only the root namespace's forget facts can veto the root", async () => {
  const projectOnly = await project([fact(scope.namespace)], options);
  assert.equal(projectOnly.queries.length, 3);
  assert.deepEqual(projectOnly.output.map(item => item.id), ["linked", "independent"]);
  const personal = await project([fact(null)], options);
  assert.equal(personal.queries.length, 3);
  assert.deepEqual(personal.output.map(item => item.id), ["independent"]);
  assert.ok(!JSON.stringify(personal.output).includes('"linked"'));
});

test("an unrelated owner, unmarked fact or edit cannot start a dependent check", async () => {
  const facts = [fact(null, { owner: "elsewhere" }), fact(null, { origin: "edit" }),
    fact(null, { text: { digests: [digest], maskedSpans: 0 } })];
  const result = await project(facts, { fingerprintKeys: assert.fail });
  assert.deepEqual(result.queries, []);
  assert.deepEqual(result.output.map(item => item.id), ["linked", "independent"]);
});

test("provider failure and recovery stay inside the corresponding delivery snapshot", async () => {
  const facts = [fact(scope.namespace)];
  const cold = new Map();
  for (const config of [{}, { fingerprintKeys: () => { throw new Error("outage"); } }]) {
    const denied = await project(facts, config, cold);
    assert.deepEqual(denied.output.map(item => item.id), ["independent"]);
    assert.ok(!JSON.stringify(denied.output).includes('"linked"'));
  }
  const warm = new Map();
  assert.equal((await project(facts, options, warm)).output.length, 2);
  assert.deepEqual((await project(facts, options, warm)).queries, []);
  const next = await project(facts, options, new Map(), hidden);
  assert.deepEqual(next.output.map(item => item.id), ["independent"]);
});
