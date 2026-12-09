import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync,
  unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteAdapter, SqliteUpgradeRefusal, upgradeSqliteStore, verifySqliteUpgradeBackup } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { preflight } from "../src/schema/open.mjs";
import { editFixture, fixture } from "./legacy/fixtures.mjs";
import { createLegacyBackup, prepareInput } from "./migration-fixtures.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const open = path => openSqliteAdapter(path, { capabilities: { documentCards: true } });
const card = { scope, id: "notes", origin: "manual", title: "Notes", body: "A distant headland.",
  contentHash: "content", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
const quiescence = { admissionsClosed: true, writersStopped: true, readersDrained: true, oldHandlesClosed: true };

async function versionNine(path, mode = "DELETE") {
  const storage = await open(path);
  try {
    await storage.uow.run(scope.owner, {}, tx => storage.documentCards.put(tx, scope, card));
  } finally {
    await storage.close();
  }
  let expectedStoreId;
  editFixture(path, db => {
    db.exec(`PRAGMA journal_mode = ${mode}; DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; DROP TABLE cairn_document_card_vectors; PRAGMA user_version = 9`);
    expectedStoreId = db.prepare("SELECT store_id FROM cairn_store").get().store_id;
  });
  return { path, backupDirectory: join(dirname(path), "backup"), expectedStoreId, quiescence };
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

function uncheckpointedWal(path, sql) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    db.exec(process.argv[2]);
    process.exit(0);
  `, path, sql]);
  assert.equal(child.status, 0);
  assert.ok(statSync(path + "-wal").size > 32);
}

for (const mode of ["WAL", "DELETE"]) {
  test(`v9 ${mode} serves cards and the upgrade backs up the complete source`, async () => {
    const { path, remove } = scratch();
    try {
      const input = await versionNine(path, mode);
      const expectedBody = mode === "WAL" ? "This write was not checkpointed." : card.body;
      if (mode === "WAL") uncheckpointedWal(path, "UPDATE cairn_document_cards SET body = 'This write was not checkpointed.'");
      const bytes = readFileSync(path);
      const walBytes = mode === "WAL" ? readFileSync(path + "-wal") : null;
      assert.equal(preflight(path), 9);
      // Serving may checkpoint WAL. Exercise it on a copy so the upgrade
      // still has to back up the original uncheckpointed write.
      const servingPath = join(dirname(path), "serving.sqlite");
      copyFileSync(path, servingPath);
      if (walBytes) copyFileSync(path + "-wal", servingPath + "-wal");
      const serving = await open(servingPath);
      try {
        const got = await serving.uow.run(scope.owner, { readOnly: true },
          tx => serving.documentCards.get(tx, scope, card.id));
        assert.equal(got.body, expectedBody);
      } finally {
        await serving.close();
      }
      assert.equal(preflight(servingPath), 9);
      assert.deepEqual(readFileSync(path), bytes);
      if (walBytes) assert.deepEqual(readFileSync(path + "-wal"), walBytes);
      assert.equal(existsSync(input.backupDirectory), false);

      assert.deepEqual(await upgradeSqliteStore(input), { from: 9, to: 10, backupDirectory: input.backupDirectory });
      const proof = verifySqliteUpgradeBackup(input);
      assert.equal(proof.storeId, input.expectedStoreId);
      assert.equal(proof.from, 9);
      assert.equal(proof.to, 10);
      assert.match(proof.byteDigest, /^[a-f0-9]{64}$/);
      assert.match(proof.logicalDigest, /^[a-f0-9]{64}$/);
      const backupPath = join(input.backupDirectory, "store.sqlite");
      assert.equal(statSync(input.backupDirectory).mode & 0o777, 0o700);
      assert.deepEqual(readdirSync(input.backupDirectory).sort(), ["proof.json", "store.sqlite"]);
      for (const name of readdirSync(input.backupDirectory)) {
        assert.equal(statSync(join(input.backupDirectory, name)).mode & 0o777, 0o600);
      }
      const backup = new DatabaseSync(backupPath, { readOnly: true });
      try {
        assert.equal(preflight(backupPath), 9);
        assert.equal(backup.prepare("SELECT body FROM cairn_document_cards").get().body, expectedBody);
      } finally {
        backup.close();
      }

      const storage = await open(path);
      try {
        const got = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.documentCards.get(tx, scope, card.id));
        assert.equal(got.body, expectedBody);
        assert.equal(got.contentHash, card.contentHash);
      } finally {
        await storage.close();
      }
      checkVersionTen(path);
      const upgradedBytes = readFileSync(path);
      assert.deepEqual(await upgradeSqliteStore(input), { from: 10, to: 10 });
      assert.deepEqual(readFileSync(path), upgradedBytes);
    } finally {
      remove();
    }
  });
}

for (const [name, sql, code = "storage_error"] of [
  ["extra table", "CREATE TABLE extra (value INTEGER)"],
  ["missing table", "DROP TABLE cairn_document_card_failures"],
  ["unknown version", "PRAGMA user_version = 99", "store_newer_than_runtime"],
  ["older version", "PRAGMA user_version = 8"],
]) {
  test(`v9 rejection preserves bytes with ${name}`, async () => {
    const { path, remove } = scratch();
    try {
      await versionNine(path);
      editFixture(path, db => db.exec(`PRAGMA journal_mode = DELETE; ${sql}`));
      const bytes = readFileSync(path);
      await assert.rejects(open(path), { code });
      assert.ok(readFileSync(path).equals(bytes));
    } finally {
      remove();
    }
  });
}

test("a second hard link prevents upgrading through either name", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path, "WAL");
    uncheckpointedWal(path, "UPDATE cairn_document_cards SET body = 'A committed change in WAL.'");
    const alias = join(dirname(path), "alias.sqlite");
    linkSync(path, alias);
    const bytes = readFileSync(path);
    const walBytes = readFileSync(path + "-wal");
    for (const name of [alias, path]) {
      await assert.rejects(upgradeSqliteStore({ ...input, path: name }), { code: "sqlite_upgrade_unsafe_path" });
      assert.deepEqual(readFileSync(path), bytes);
      assert.deepEqual(readFileSync(alias), bytes);
      assert.deepEqual(readFileSync(path + "-wal"), walBytes);
      assert.equal(existsSync(input.backupDirectory), false);
    }
    unlinkSync(alias);
    assert.equal((await upgradeSqliteStore(input)).to, 10);
    checkVersionTen(path);
    const copy = new DatabaseSync(join(input.backupDirectory, "store.sqlite"), { readOnly: true });
    try {
      assert.equal(copy.prepare("SELECT body FROM cairn_document_cards").get().body, "A committed change in WAL.");
    } finally {
      copy.close();
    }
  } finally {
    remove();
  }
});

test("the upgrade rechecks the link count after backing up", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    const bytes = readFileSync(path);
    const alias = join(dirname(path), "alias.sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; BEGIN") linkSync(path, alias);
      return exec.call(this, sql);
    };
    try {
      await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_unsafe_path" });
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(readFileSync(alias), bytes);
    assert.equal(verifySqliteUpgradeBackup(input).from, 9);
  } finally {
    remove();
  }
});

test("a locked v9 upgrade refuses with a busy code and keeps its bytes", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    const bytes = readFileSync(path);
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE");
      assert.equal(preflight(path), 9);
      await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_busy" });
    } finally {
      blocker.close();
    }
    assert.deepEqual(readFileSync(path), bytes);
  } finally {
    remove();
  }
});

test("a read-only v9 file cannot be upgraded and keeps its bytes", { skip: process.getuid?.() === 0 }, async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    const bytes = readFileSync(path);
    chmodSync(path, 0o400);
    assert.equal(preflight(path), 9);
    await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_io" });
    assert.ok(readFileSync(path).equals(bytes));
  } finally {
    remove();
  }
});

for (const mode of ["DELETE", "WAL"]) {
  test(`a failed ${mode} upgrade leaves the source byte-for-byte at v9 and the backup published`, async () => {
    const { path, remove } = scratch();
    try {
      const input = await versionNine(path, mode);
      if (mode === "WAL") uncheckpointedWal(path, "UPDATE cairn_document_cards SET source_at_ms = 1");
      const bytes = readFileSync(path), wal = path + "-wal";
      const walBytes = mode === "WAL" ? readFileSync(wal) : null;
      const exec = DatabaseSync.prototype.exec;
      let commitReached = false, proofAtCommit;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === "COMMIT" && this.prepare("PRAGMA user_version").get()?.user_version === 10) {
          commitReached = true;
          proofAtCommit = verifySqliteUpgradeBackup(input);
          throw new Error("Interrupted upgrade");
        }
        return exec.call(this, sql);
      };
      try {
        await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_io" });
      } finally {
        DatabaseSync.prototype.exec = exec;
      }
      assert.equal(commitReached, true);
      assert.equal(proofAtCommit?.from, 9, "The proof is readable before the upgrade commits");
      assert.equal(preflight(path), 9);
      assert.deepEqual(readFileSync(path), bytes);
      if (walBytes) assert.deepEqual(readFileSync(wal), walBytes);
      await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_backup_exists" });
      rmSync(join(input.backupDirectory, "proof.json"));
      await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_backup_partial" });
      rmSync(input.backupDirectory, { recursive: true });
      assert.equal((await upgradeSqliteStore(input)).to, 10);
      checkVersionTen(path);
    } finally {
      remove();
    }
  });
}

test("upgrade refuses missing quiescence, wrong identity and unknown physical version", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    const bytes = readFileSync(path);
    for (const flag of Object.keys(quiescence)) {
      await assert.rejects(upgradeSqliteStore({ ...input, quiescence: { ...quiescence, [flag]: false } }),
        { name: "SqliteUpgradeRefusal", code: "sqlite_upgrade_quiescence_required" });
    }
    await assert.rejects(upgradeSqliteStore({ ...input, expectedStoreId: "wrong" }), { code: "sqlite_upgrade_foreign_store" });
    assert.deepEqual(readFileSync(path), bytes);
    editFixture(path, db => db.exec("PRAGMA user_version = 99"));
    const unknownBytes = readFileSync(path);
    await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_unknown_version" });
    assert.deepEqual(readFileSync(path), unknownBytes);
    assert.equal(existsSync(input.backupDirectory), false);
  } finally {
    remove();
  }
});

test("upgrade refuses existing partial and non-private backup paths", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    const bytes = readFileSync(path);
    mkdirSync(input.backupDirectory, { mode: 0o700 });
    await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_backup_partial" });
    assert.deepEqual(readdirSync(input.backupDirectory), []);
    chmodSync(input.backupDirectory, 0o755);
    await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_unsafe_path" });
    await assert.rejects(upgradeSqliteStore({ ...input, backupDirectory: join(input.backupDirectory, "fresh") }),
      { code: "sqlite_upgrade_unsafe_path" });
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(readdirSync(input.backupDirectory), []);
  } finally {
    remove();
  }
});

test("verify rejects a foreign store, non-private copy and mismatched proof", async () => {
  const { path, remove } = scratch();
  try {
    const input = await versionNine(path);
    await upgradeSqliteStore(input);
    assert.throws(() => verifySqliteUpgradeBackup({ ...input, expectedStoreId: "wrong" }),
      { code: "sqlite_upgrade_foreign_store" });
    const copy = join(input.backupDirectory, "store.sqlite");
    chmodSync(copy, 0o644);
    assert.throws(() => verifySqliteUpgradeBackup(input), { code: "sqlite_upgrade_unsafe_path" });
    chmodSync(copy, 0o600);
    const proofPath = join(input.backupDirectory, "proof.json");
    const proof = JSON.parse(readFileSync(proofPath, "utf8"));
    writeFileSync(proofPath, JSON.stringify({ ...proof, byteDigest: "0".repeat(64) }));
    assert.throws(() => verifySqliteUpgradeBackup(input), error =>
      error instanceof SqliteUpgradeRefusal && error.code === "sqlite_upgrade_backup_mismatch");
    const upgradedBytes = readFileSync(path);
    await assert.rejects(upgradeSqliteStore(input), { code: "sqlite_upgrade_backup_mismatch" });
    assert.deepEqual(readFileSync(path), upgradedBytes);
  } finally {
    remove();
  }
});

test("legacy conversion creates layout v11 directly", async () => {
  const { path, remove } = scratch();
  try {
    const directory = dirname(path);
    const source = await fixture(directory, 29);
    const input = prepareInput(directory, source);
    await createLegacyBackup(input);
    await migrateLegacyStore(input);
    const converted = new DatabaseSync(input.destination, { readOnly: true });
    try {
      assert.equal(converted.prepare("PRAGMA user_version").get().user_version, 11);
      assert.equal(converted.prepare("SELECT count(*) AS total FROM cairn_document_card_vectors").get().total, 0);
      assert.equal(converted.prepare("SELECT count(*) AS total FROM cairn_topic_title_card_provenance").get().total, 0);
    } finally {
      converted.close();
    }
  } finally {
    remove();
  }
});
