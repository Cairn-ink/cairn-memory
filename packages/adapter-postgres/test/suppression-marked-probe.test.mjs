import assert from "node:assert/strict";
import test from "node:test";
import { userFingerprintKey } from "../../core/src/index.mjs";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { readTimeMaskedTextWithholding } from "../../core/src/privacy/withholds.mjs";
import { createPostgresFingerprintKeyProvider, createPostgresSuppressionStore, createPostgresUnitOfWork,
  HOSTED_FINGERPRINT_LABELS } from "../src/index.mjs";
import { retainedDigester } from "../src/masked-judgment.mjs";

const owner = "owner";

function controlledStub(reply) {
  const calls = [];
  const lifecycle = [];
  const uow = createPostgresUnitOfWork({ async connect() {
    return { async query(sql, values) {
      const command = sql.split(" ", 1)[0];
      if (values && !sql.startsWith("SELECT pg_advisory_")) {
        const statement = sql.replace(/\s+/gu, " ");
        calls.push([statement, values]);
        const rows = await reply(statement, values);
        if (rows instanceof Error) throw rows;
        return { command, rows: rows ?? [] };
      }
      lifecycle.push(sql);
      return { command, rows: [] };
    }, release() {} };
  } });
  return { run: uow.run, calls, lifecycle };
}

test("the marked fact probe uses the current owner and namespace without taking a snapshot", async () => {
  const scoped = createPostgresSuppressionStore({ allowNonNullNamespace: true });
  const db = controlledStub((sql, values) => {
    assert.match(sql, /^SELECT 1 FROM core_suppression_facts f WHERE f\.user_id = \$1 /u);
    assert.match(sql, /\(f\.body ->> 'namespace'\) COLLATE "C" IS NOT DISTINCT FROM \$2/u);
    assert.match(sql, /f\.kind = 'text' AND \(f\.body -> 'text'\) \? 'maskedSpans' LIMIT 1$/u);
    return values[0] === owner && values[1] === "marked" ? [{ exists: 1 }] : [];
  });
  const marked = (owner, namespace) => db.run(owner, { readOnly: true }, tx =>
    scoped.hasMarkedTextFacts(tx, { owner, namespace }));
  assert.equal(await marked(owner, "marked"), true);
  assert.equal(await marked(owner, null), false);
  assert.equal(await marked("other", "marked"), false);
  assert.deepEqual(db.calls.map(([, values]) => values), [[owner, "marked"], [owner, null], ["other", "marked"]]);
});

test("a retained-only marked digest uses the comparator's existing whole-text and sentence-run outcomes", async () => {
  const scope = { owner, namespace: null };
  const active = await userFingerprintKey("active-fixture", owner, HOSTED_FINGERPRINT_LABELS);
  const retained = await userFingerprintKey("retained-fixture", owner, HOSTED_FINGERPRINT_LABELS);
  const db = controlledStub(sql => {
    assert.equal(sql, "SELECT fingerprint_key_id FROM core_owner_state WHERE user_id = $1");
    return [{ fingerprint_key_id: active.id }];
  });
  const keys = createPostgresFingerprintKeyProvider("active-fixture", { uow: db, stagedSecrets: ["retained-fixture"] });
  const fingerprintKey = await keys.userKey(owner);
  assert.equal(fingerprintKey.id, active.id);
  assert.equal(keys.retainedDigesters, undefined);

  const sentence = "The kiln contact is first@example.net.";
  const fullText = `Inspect the kiln each Friday. ${sentence}`;
  const masked = prepareMemoryText(sentence);
  assert.notEqual(masked, sentence);
  const facts = [{ ...scope, actionId: "edit:fixture", kind: "text", origin: "edit", mode: "exact",
    text: { digests: [await coreDigest(masked, retained)], maskedSpans: 1 } }];
  const withoutRetained = await readTimeMaskedTextWithholding(scope, facts, async () => ({ fingerprintKey }), { allOrigins: true });
  assert.equal((await withoutRetained.detailed([sentence])).outcome, "clear");
  assert.equal((await withoutRetained.detailed([fullText])).outcome, "unavailable");
  const withRetained = await readTimeMaskedTextWithholding(scope, facts, async () => ({
    fingerprintKey, digesters: [retainedDigester(retained)],
  }), { allOrigins: true });
  assert.equal((await withRetained.detailed([sentence])).outcome, "masked");
  assert.equal((await withRetained.detailed([fullText])).outcome, "masked");
});
