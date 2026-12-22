import { CoreError as AdapterError } from "@cairn-ink/core";
import { CoreError } from "../../core/src/errors.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { aliasTodo, checkAlias, checkLegacy, legacyCuts, identityTodo } from "../../core/test/helpers/capture-withdrawn-reply.mjs";
import { checkWithdrawal, checkFinishRace, finishCases } from "../../core/test/helpers/capture-withdrawn-reply.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";

const cases = ["wrong", "correct", "no earlier Raw"].map(label => ({ label, timing: "reply" }));
for (const timing of ["embedding", "commit", "Raw fallback"]) cases.push({ label: "no earlier Raw", timing });
for (const { label, timing, alias, scenario } of [
  ...[false, true].flatMap(alias => cases.map(entry => ({ ...entry, alias }))),
  ...finishCases.map(scenario => ({ scenario })),
]) {
  const shape = scenario ?? (timing === "reply" ? `${alias ? "explicit save" : "ordinary"} / ${label}`
    : `${timing} / ${alias ? "alias" : "receipt only"}`);
  test(`SQLite withdrawal / ${shape}`, async t => {
    const { file, reopen, stored } = await sqliteFixture(t);
    function claim() {
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        const [row] = reader.prepare("SELECT status, failure_code AS code FROM cairn_capture_claims").all();
        return { ...row };
      } finally { reader.close(); }
    }
    if (scenario) return checkFinishRace({ storage: await reopen(), owner: "fixture", stored }, scenario);
    // A separately installed adapter error crosses the service boundary as internal_error.
    const spanCode = AdapterError === CoreError ? "ineligible" : "internal_error";
    await checkWithdrawal({ storage: await reopen(), owner: "fixture", reopen, stored, claim, spanCode },
      label, alias, timing);
  });
}

async function sqliteFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "withdrawal-"));
  const file = join(dir, "capture.sqlite");
  let db;
  t.after(async () => {
    try { await db?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  async function reopen() {
    await db?.close();
    db = await openSqliteAdapter(file, { capabilities: { semanticRetrieval: false } });
    return db;
  }
  function stored() {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      return reader.prepare("SELECT id, body FROM cairn_memories WHERE deleted = 0 AND body IS NOT NULL")
        .all().map(({ id, body }) => ({ id, text: JSON.parse(body).text }));
    } finally { reader.close(); }
  }
  return { file, reopen, stored };
}

for (const scenario of ["oracle", "reuse"]) {
  test("SQLite / " + scenario, { todo: aliasTodo }, async t => {
    const { reopen, stored } = await sqliteFixture(t);
    await checkAlias({ storage: await reopen(), owner: "fixture", stored, reopen }, scenario);
  });
}

for (const scenario of ["legacy", "reopen"]) for (const cut of legacyCuts) {
  test(`SQLite / ${scenario} / ${cut}`, { todo: identityTodo }, async t => {
    const { reopen, stored } = await sqliteFixture(t);
    await checkLegacy({ storage: await reopen(), owner: "fixture", stored,
      reopen: scenario === "reopen" ? reopen : undefined }, cut);
  });
}
