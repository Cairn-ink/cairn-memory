import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { preflight } from "../src/schema/open.mjs";
import { editFixture, fixture } from "./legacy/fixtures.mjs";
import { createLegacyBackup, prepareInput } from "./migration-fixtures.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const open = path => openSqliteAdapter(path, { capabilities: { documentCards: true } });
const card = { scope, id: "notes", origin: "manual", title: "Notes", body: "A distant headland.",
  contentHash: "content", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };

async function versionNine(path) {
  const storage = await open(path);
  try {
    await storage.uow.run(scope.owner, {}, tx => storage.documentCards.put(tx, scope, card));
  } finally {
    await storage.close();
  }
  editFixture(path, db => db.exec("DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9"));
}

function checkVersionTen(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 10);
    assert.equal(db.prepare("SELECT count(*) AS total FROM cairn_document_card_vectors").get().total, 0);
  } finally {
    db.close();
  }
}

for (const mode of ["WAL", "DELETE"]) {
  test(`v9 ${mode} preflight preserves bytes and opening upgrades with cards intact`, async () => {
    const { path, remove } = scratch();
    try {
      await versionNine(path);
      editFixture(path, db => db.exec(`PRAGMA journal_mode = ${mode}`));
      const bytes = readFileSync(path);
      assert.equal(preflight(path), 9);
      assert.ok(readFileSync(path).equals(bytes));

      const storage = await open(path);
      try {
        const got = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.get(tx, scope, card.id));
        assert.equal(got.body, card.body);
        assert.equal(got.contentHash, card.contentHash);
      } finally {
        await storage.close();
      }
      checkVersionTen(path);
    } finally {
      remove();
    }
  });
}

for (const [name, sql] of [
  ["extra table", "CREATE TABLE extra (value INTEGER)"],
  ["missing table", "DROP TABLE cairn_document_card_failures"],
  ["unknown version", "PRAGMA user_version = 11"],
  ["older version", "PRAGMA user_version = 8"],
  ["failed table creation after preflight", "CREATE VIEW cairn_document_card_vectors AS SELECT 1"],
]) {
  test(`v9 rejection preserves bytes with ${name}`, async () => {
    const { path, remove } = scratch();
    try {
      await versionNine(path);
      editFixture(path, db => db.exec(`PRAGMA journal_mode = DELETE; ${sql}`));
      const bytes = readFileSync(path);
      if (name === "failed table creation after preflight") assert.equal(preflight(path), 9);
      await assert.rejects(open(path), { code: "storage_error" });
      assert.ok(readFileSync(path).equals(bytes));
    } finally {
      remove();
    }
  });
}

test("a locked v9 file cannot be upgraded and keeps its bytes", async () => {
  const { path, remove } = scratch();
  try {
    await versionNine(path);
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE");
      const bytes = readFileSync(path);
      assert.equal(preflight(path), 9);
      await assert.rejects(open(path), { code: "storage_busy" });
      assert.ok(readFileSync(path).equals(bytes));
    } finally {
      blocker.close();
    }
  } finally {
    remove();
  }
});

test("a read-only v9 file cannot be upgraded and keeps its bytes", { skip: process.getuid?.() === 0 }, async () => {
  const { path, remove } = scratch();
  try {
    await versionNine(path);
    editFixture(path, db => db.exec("PRAGMA journal_mode = DELETE"));
    const bytes = readFileSync(path);
    chmodSync(path, 0o400);
    assert.equal(preflight(path), 9);
    await assert.rejects(open(path), { code: "storage_error" });
    assert.ok(readFileSync(path).equals(bytes));
  } finally {
    remove();
  }
});

test("a failed upgrade preserves a v9 database and its uncheckpointed WAL", async () => {
  const { path, remove } = scratch();
  try {
    await versionNine(path);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode = WAL; CREATE VIEW cairn_document_card_vectors AS SELECT 1");
      process.exit(0);
    `, path]);
    assert.equal(child.status, 0);
    const wal = path + "-wal";
    const bytes = readFileSync(path), walBytes = readFileSync(wal);
    assert.ok(walBytes.length > 32);
    assert.equal(preflight(path), 9);
    await assert.rejects(open(path), { code: "storage_error" });
    assert.ok(readFileSync(path).equals(bytes));
    assert.ok(readFileSync(wal).equals(walBytes));
  } finally {
    remove();
  }
});

test("legacy conversion creates layout v10 directly", async () => {
  const { path, remove } = scratch();
  try {
    const directory = dirname(path);
    const source = await fixture(directory, 29);
    const input = prepareInput(directory, source);
    await createLegacyBackup(input);
    await migrateLegacyStore(input);
    checkVersionTen(input.destination);
  } finally {
    remove();
  }
});
