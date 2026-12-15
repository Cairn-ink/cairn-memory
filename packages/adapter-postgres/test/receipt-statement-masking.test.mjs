import assert from "node:assert/strict";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../../core/src/privacy/text.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawCorrectionStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const client = "fixture";
const clear = "The kiln schedule is on the noticeboard.";
const masked = "The kiln contact is fixture@example.net.";
const unavailable = "Kiln order update. " + Array.from({ length: 95 }, (_, i) => `Order ${4100 + i} is $24.50.`).join(" ");
const cases = [
  { name: "masked excerpt", content: masked },
  { name: "masked Raw past the excerpt", content: `${clear.repeat(20)} ${masked}` },
  { name: "unavailable Raw", content: unavailable },
  { name: "masked correction", content: clear, correction: masked },
];
const factFor = async scope => ({ ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
  text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
const receiptFor = id => ({ client, sessionId: id, messageId: id, role: "user", occurredAtMs: 30 });

for (const { name, content, correction } of cases) {
  test(`Postgres receipt statements withhold ${name}`, migrationDbTest, async t => {
    if (content === unavailable) assert.equal(maskedComparisonTexts(content, undefined, KEYLESS_MASK_WORK_UNITS), null);
    const { pool, source } = await migrationDatabase(t);
    const scope = { owner: "receipt-statements", namespace: null };
    const selection = { owner: scope.owner, namespaces: [null] };
    await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
    const options = { lineageSecret: "receipt-statement-fixture" };
    const { run } = createPostgresUnitOfWork(source);
    const { raw } = createPostgresRawPorts(options);
    const corrections = createPostgresRawCorrectionStore(options);
    const memories = createPostgresMemoryStore(options);
    const suppressions = createPostgresSuppressionStore();
    const { receiptRoles } = createPostgresMemoryReads(options);
    const write = fn => run(scope.owner, { pauseLock: true }, fn);
    const read = fn => run(scope.owner, { readOnly: true }, fn);
    async function archive(receipt, content) {
      const { messageId: id, role, occurredAtMs } = receipt;
      const key = { ...receipt, scope, eventId: id, payloadDigest: await sha256Hex(content) };
      assert.deepEqual(await write(tx => raw.archive(tx, key, [{ id, role, content, occurredAtMs }])), { archived: 1 });
    }
    const receipt = receiptFor("turn");
    const assistant = { ...receiptFor("first"), role: "assistant", occurredAtMs: 10 };
    await archive(receipt, content);
    await archive(assistant, clear);
    if (correction) {
      const component = await read(tx => corrections.component(tx, scope, receipt));
      assert.ok(component);
      const written = await write(tx => corrections.write(tx, scope, { groupId: "00000000-0000-4000-8000-000000000001", members: [{ ...component.root,
        expectedVersion: 0, step: { correctionId: "00000000-0000-4000-8000-000000000002", start: 0, end: content.length, after: correction,
          createdAtMs: 2, amends: null, state: "active" } }] }));
      assert.equal(written.status, "written");
    }
    const vector = new Float32Array(1536);
    vector[0] = 1;
    const text = "Kiln maintenance takes place on Mondays.";
    const textHash = "sha256:" + await sha256Hex(text.toLowerCase());
    const { id } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "inferred",
      source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: { model: "fixture", vector } },
      [receipt, assistant], 2));
    const refs = [{ type: "memory", id, namespace: null }];
    const roles = async () => (await read(tx => receiptRoles.roles(tx, selection, refs))).get(0);
    const statement = async () => (await read(tx => receiptRoles.statements(tx, selection, refs))).get(0);
    async function check(expectedRoles, latestAtMs) {
      const visible = await roles();
      assert.deepEqual([...visible].sort(), expectedRoles);
      assert.deepEqual(await statement(), { roles: visible, latestAtMs });
    }
    await check(["assistant", "user"], 30);
    const fact = await factFor(scope);
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(tx => suppressions.writeFact(tx, fact, incarnation));
    await check(["assistant"], 10);

    // The last user receipt follows two visible roles in stored address order.
    const second = { ...receiptFor("second"), occurredAtMs: 15 };
    const last = { ...receiptFor("third"), occurredAtMs: 40 };
    await archive(second, "The workshop opens early.");
    await archive(last, "The backup contact is office@example.org.");
    await write(tx => memories.touchDuplicate(tx, scope, id, [second, last], { confidence: 1 }, 40));
    await check(["assistant", "user"], 40);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let failures = 0;
    t.mock.method(crypto.subtle, "digest", async (algorithm, bytes) => {
      if (new TextDecoder().decode(bytes).toLowerCase().includes("backup contact is [redacted]")) {
        failures++;
        throw new Error("Mask digest unavailable");
      }
      return digest(algorithm, bytes);
    });
    const projected = await statement();
    assert.ok(failures > 0);
    assert.equal(projected.latestAtMs, 15);
    failures = 0;
    assert.deepEqual(await roles(), projected.roles);
    assert.ok(failures > 0, "roles and statements must check the same receipts on digest failure");
  });
}
