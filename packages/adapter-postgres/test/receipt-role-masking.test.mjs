import assert from "node:assert/strict";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../../core/src/privacy/text.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawCorrectionStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork, factSlot,
} from "../src/index.mjs";
import { retainedReceiptVisible } from "../src/receipt-source.mjs";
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
const receiptFor = id => ({ client, sessionId: id, messageId: id, role: "user", occurredAtMs: 1 });

for (const { name, content, correction } of cases) {
  test(`Postgres retained receipt verdict withholds ${name}`, async () => {
    if (content === unavailable) assert.equal(maskedComparisonTexts(content, undefined, KEYLESS_MASK_WORK_UNITS), null);
    const scope = { owner: "owner", namespace: null };
    const fact = await factFor(scope);
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    const factRow = { fact_id: "fact", action_id: fact.actionId, incarnation, epoch: "1", created_at_us: "1000",
      kind: fact.kind, mode: fact.mode, origin: fact.origin, slot: factSlot(fact), body: fact };
    const id = "turn";
    const steps = correction ? [{ correctionId: "correction", groupId: "group", version: 1, start: 0,
      end: content.length, after: correction, createdAtMs: 2, amends: null, state: "active" }] : [];
    const applied = correction ? { text: correction, hash: await sha256Hex(correction) } : null;
    const history = { id, content, applied, steps, applied_version: correction ? 1 : null, original_digests: null };
    let marked = false;
    const query = async sql => {
      if (sql.includes("WITH ORDINALITY AS input(address, position)")) return { rows: [history] };
      if (sql.includes("floor(EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_at_ms")) {
        return { rows: [{ id, client, role: "user", content, occurred_at_ms: "1" }] };
      }
      if (sql.startsWith("WITH owner_state AS") && !sql.includes("NOT true OR (")) {
        return { rows: marked ? [factRow] : [] };
      }
      return { rows: [] };
    };
    const visible = () => retainedReceiptVisible(query, scope, receiptFor(id), undefined, undefined);
    assert.equal(await visible(), true);
    marked = true;
    assert.equal(await visible(), false, "A withheld Postgres receipt must not contribute its role");
  });

  test(`Postgres receipt roles withhold ${name}`, migrationDbTest, async t => {
    const { pool, source } = await migrationDatabase(t);
    const scope = { owner: "receipt-roles", namespace: null };
    const selection = { owner: scope.owner, namespaces: [null] };
    await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
    const options = { lineageSecret: "receipt-role-fixture" };
    const { run } = createPostgresUnitOfWork(source);
    const { raw } = createPostgresRawPorts(options);
    const corrections = createPostgresRawCorrectionStore(options);
    const memories = createPostgresMemoryStore(options);
    const suppressions = createPostgresSuppressionStore();
    const { receiptRoles } = createPostgresMemoryReads(options);
    const write = fn => run(scope.owner, { pauseLock: true }, fn);
    const read = fn => run(scope.owner, { readOnly: true }, fn);
    const receipt = receiptFor("turn");
    assert.deepEqual(await write(tx => raw.archive(tx, { ...receipt, scope, eventId: "capture", payloadDigest: "a".repeat(64) },
      [{ id: receipt.messageId, role: receipt.role, content, occurredAtMs: receipt.occurredAtMs }])), { archived: 1 });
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
      [receipt, { ...receiptFor("control"), role: "assistant" }], 2));
    const archivedControl = { ...receiptFor("archived-control"), role: "assistant" };
    const unrelated = "The lark nests in the hedgerow.";
    assert.deepEqual(await write(tx => raw.archive(tx, { ...archivedControl, scope, eventId: "archived-control",
      payloadDigest: "b".repeat(64) }, [{ id: archivedControl.messageId, role: archivedControl.role,
      content: unrelated, occurredAtMs: archivedControl.occurredAtMs }])), { archived: 1 });
    const unrelatedHash = "sha256:" + await sha256Hex(unrelated.toLowerCase());
    const { id: controlId } = await write(tx => memories.insert(tx, scope, { text: unrelated, textHash: unrelatedHash,
      kind: "fact", origin: "inferred", source: { kind: "mcp", client: null, sessionId: null }, confidence: 1,
      embedding: { model: "fixture", vector } }, [archivedControl], 2));
    const roles = async id => (await read(tx => receiptRoles.roles(tx, selection,
      [{ type: "memory", id, namespace: null }]))).get(0)?.sort();
    assert.deepEqual(await roles(id), ["assistant", "user"]);
    assert.deepEqual(await roles(controlId), ["assistant"]);
    const fact = await factFor(scope);
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(tx => suppressions.writeFact(tx, fact, incarnation));
    assert.deepEqual(await roles(id), [], "Withheld and unarchived receipts must not contribute roles under a marked fact");
    assert.deepEqual(await roles(controlId), ["assistant"], "The unrelated archived receipt keeps its role");
  });
}
