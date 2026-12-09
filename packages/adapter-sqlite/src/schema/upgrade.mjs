import { chmodSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { toSqliteError } from "../errors.mjs";
import { assertPrivateDirectory, byteDigest, contentSafetyInventory, entry, LegacyRefusal,
  pinColdFile, privateLocation, publishStagedBackup, readBackupProof, sameDirectory,
  writeBackupProof } from "../legacy/upgrade-backup-support.mjs";
import { assertServingFilename } from "../migrate/guard.mjs";
import { reserveSqliteFile } from "../uow.mjs";
import { DOCUMENT_CARD_VECTOR_SCHEMA } from "./document-cards.mjs";
import { SQLITE_APPLICATION_ID, SQLITE_PHYSICAL_VERSION } from "./layout.mjs";
import { cardVectorVersion, classifyStore, vectorlessVersion } from "./open.mjs";
import { legacyTopicTitleCardSources, TOPIC_TITLE_CARD_PROVENANCE_SCHEMA } from "./placement-relations.mjs";

const steps = new Map([
  [vectorlessVersion, { to: cardVectorVersion, apply: (/** @type {DatabaseSync} */ db) => db.exec(DOCUMENT_CARD_VECTOR_SCHEMA) }],
  [cardVectorVersion, { to: SQLITE_PHYSICAL_VERSION, apply: (/** @type {DatabaseSync} */ db) => {
    db.exec(TOPIC_TITLE_CARD_PROVENANCE_SCHEMA);
    db.prepare(`INSERT INTO cairn_topic_title_card_provenance (owner_id, namespace_key, topic_id, card_sources)
      SELECT owner_id, namespace_key, id, ? FROM cairn_topics`).run(legacyTopicTitleCardSources());
  } }],
]);

export { SQLITE_PHYSICAL_VERSION, vectorlessVersion };
export const sqliteUpgradeSteps = Object.freeze(
  [...steps].map(([from, { to }]) => Object.freeze({ from, to })),
);

const dbName = "store.sqlite";
const proofName = "proof.json";
const proofFormat = "sqlite-upgrade-backup-v1";
const stagePrefix = ".sqlite-upgrade-";
const digestPattern = /^[0-9a-f]{64}$/u;
const sqliteReadOnlyRollback = 776; // SQLITE_READONLY_ROLLBACK
const quiescenceFlags = /** @type {const} */ (["admissionsClosed", "writersStopped", "readersDrained", "oldHandlesClosed"]);

/** @typedef {Partial<Record<typeof quiescenceFlags[number], boolean>>} Quiescence */
/** @typedef {{ path: string, backupDirectory: string, expectedStoreId: string, quiescence: Quiescence }} UpgradeInput */
/** @typedef {{ format: string, from: number, to: number, storeId: string, logicalDigest: string, byteDigest: string }} Proof */
/** @typedef {"sqlite_upgrade_quiescence_required" | "sqlite_upgrade_busy" | "sqlite_upgrade_foreign_store" |
 * "sqlite_upgrade_unknown_version" | "sqlite_upgrade_store_newer" | "sqlite_upgrade_unsafe_path" | "sqlite_upgrade_backup_exists" |
 * "sqlite_upgrade_backup_partial" | "sqlite_upgrade_backup_mismatch" | "sqlite_upgrade_hot_journal" |
 * "sqlite_upgrade_io"} RefusalCode */

export class SqliteUpgradeRefusal extends Error {
  /** @param {RefusalCode} code */
  constructor(code) {
    super(code);
    this.name = "SqliteUpgradeRefusal";
    this.code = code;
  }
}

/** @param {RefusalCode} code @returns {never} */
function refuse(code) {
  throw new SqliteUpgradeRefusal(code);
}

/** @param {string} path */
function backupLocation(path) {
  const location = privateLocation(path);
  if (basename(location.path).startsWith(stagePrefix)) refuse("sqlite_upgrade_unsafe_path");
  return location;
}

/** @param {DatabaseSync} db */
function storeIdentity(db) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if ((typeof version !== "number" || (!steps.has(version) && version !== SQLITE_PHYSICAL_VERSION)) ||
      db.prepare("PRAGMA application_id").get()?.application_id !== SQLITE_APPLICATION_ID) {
    return refuse("sqlite_upgrade_unknown_version");
  }
  if (!classifyStore(db)) return refuse("sqlite_upgrade_unknown_version");
  return { version, storeId: String(db.prepare("SELECT store_id FROM cairn_store").get()?.store_id) };
}

/** @param {DatabaseSync} db @param {number} from */
function checkedCopy(db, from) {
  if (db.prepare("PRAGMA user_version").get()?.user_version !== from ||
      db.prepare("PRAGMA application_id").get()?.application_id !== SQLITE_APPLICATION_ID) {
    return refuse("sqlite_upgrade_backup_mismatch");
  }
  const { version, storeId } = storeIdentity(db);
  if (version !== from || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok") {
    return refuse("sqlite_upgrade_backup_mismatch");
  }
  return { storeId, logicalDigest: contentSafetyInventory(db) };
}

/** @param {string} path */
function sqliteReader(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Read the physical version and match the store ID within the upgrade boundary.
 * @param {{ path: string, expectedStoreId: string }} input
 */
export function inspectSqliteUpgradeStore({ path, expectedStoreId }) {
  try {
    const db = sqliteReader(path);
    try {
      refuseNewerStore(db, expectedStoreId);
      const { version, storeId } = storeIdentity(db);
      if (storeId !== expectedStoreId) refuse("sqlite_upgrade_foreign_store");
      return version;
    } finally {
      db.close();
    }
  } catch (error) {
    const { code, errcode } = /** @type {{ code?: unknown, errcode?: unknown }} */ (error ?? {});
    if (code === "ERR_SQLITE_ERROR" && errcode === sqliteReadOnlyRollback) {
      return refuse("sqlite_upgrade_hot_journal");
    }
    return translate(error, "sqlite_upgrade_io");
  }
}

/** A newer Cairn upgraded this store past the layouts this runtime knows. Say so, so setup can ask for the latest version.
 * The identity checks match the engine's open (readSupportedStoreVersion), so both name the same stores as newer.
 * @param {DatabaseSync} db @param {string} expectedStoreId
 */
function refuseNewerStore(db, expectedStoreId) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (!(typeof version === "number" && version > SQLITE_PHYSICAL_VERSION) ||
      db.prepare("PRAGMA application_id").get()?.application_id !== SQLITE_APPLICATION_ID) return;
  if (db.prepare("PRAGMA encoding").get()?.encoding !== "UTF-8") refuse("sqlite_upgrade_unknown_version");
  let identities;
  try { identities = db.prepare("SELECT singleton, store_id, session_hash_key FROM cairn_store LIMIT 2").all(); }
  catch (error) {
    // SQLITE_ERROR here means the identity table or one of its columns is missing. Other faults keep their own refusal.
    if (/** @type {{ errcode?: unknown }} */ (error)?.errcode === 1) refuse("sqlite_upgrade_unknown_version");
    throw error;
  }
  const [identity] = identities;
  if (identities.length !== 1 || identity.singleton !== 1 ||
      typeof identity.store_id !== "string" || !identity.store_id ||
      typeof identity.session_hash_key !== "string" || !/^[0-9a-f]{64}$/u.test(identity.session_hash_key)) {
    refuse("sqlite_upgrade_unknown_version");
  }
  refuse(identity.store_id === expectedStoreId ? "sqlite_upgrade_store_newer" : "sqlite_upgrade_foreign_store");
}

/** @param {unknown} error @param {RefusalCode} fallback */
function translate(error, fallback) {
  if (error instanceof SqliteUpgradeRefusal) throw error;
  if (error instanceof LegacyRefusal) {
    if (error.code === "legacy_unsafe_path") refuse("sqlite_upgrade_unsafe_path");
    if (error.code === "legacy_backup_exists") refuse("sqlite_upgrade_backup_exists");
  }
  if (toSqliteError(error).code === "storage_busy") refuse("sqlite_upgrade_busy");
  return refuse(fallback);
}

/** Verify a published backup before reporting it or using it for restore.
 * @param {{ backupDirectory: string, expectedStoreId: string }} input
 */
export function verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId }) {
  try {
    const location = backupLocation(backupDirectory);
    if (!entry(location.path)) return refuse("sqlite_upgrade_backup_partial");
    const directory = assertPrivateDirectory(location.path);
    const proofFile = readBackupProof(location.path, proofName, dbName);
    if (proofFile.status === "partial") return refuse("sqlite_upgrade_backup_partial");
    if (proofFile.status === "invalid") return refuse("sqlite_upgrade_backup_mismatch");
    const proof = /** @type {Proof} */ (JSON.parse(proofFile.text));
    if (proof?.format !== proofFormat || steps.get(proof.from)?.to !== proof.to ||
        typeof proof.storeId !== "string" || !proof.storeId || Object.keys(proof).length !== 6 ||
        typeof proof.logicalDigest !== "string" || !digestPattern.test(proof.logicalDigest) ||
        typeof proof.byteDigest !== "string" || !digestPattern.test(proof.byteDigest)) {
      return refuse("sqlite_upgrade_backup_mismatch");
    }
    const file = pinColdFile(join(location.path, dbName));
    if (byteDigest(file.path) !== proof.byteDigest) return refuse("sqlite_upgrade_backup_mismatch");
    const db = sqliteReader(file.path);
    try {
      const copy = checkedCopy(db, proof.from);
      if (copy.storeId !== proof.storeId || copy.logicalDigest !== proof.logicalDigest) {
        return refuse("sqlite_upgrade_backup_mismatch");
      }
    } finally {
      db.close();
    }
    file.check();
    location.check();
    if (!sameDirectory(directory, assertPrivateDirectory(location.path))) return refuse("sqlite_upgrade_unsafe_path");
    if (proof.storeId !== expectedStoreId) return refuse("sqlite_upgrade_foreign_store");
    return Object.freeze(proof);
  } catch (error) {
    return translate(error, "sqlite_upgrade_backup_mismatch");
  }
}

/** @param {string} path */
function openUpgradeWriter(path) {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "rw");
  return new DatabaseSync(uri.href);
}

/** Let SQLite recover a hot rollback journal at the already fenced, pinned target.
 * The setup coordinator owns the quiescence barrier, including capture locks.
 * @param {UpgradeInput & { from: number, to: number }} input
 */
export function recoverSqliteUpgradeJournal({ path, backupDirectory, expectedStoreId, quiescence, from, to }) {
  if (quiescenceFlags.some(flag => quiescence?.[flag] !== true)) return refuse("sqlite_upgrade_quiescence_required");
  const proof = verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
  if (proof.from !== from || proof.to !== to) return refuse("sqlite_upgrade_backup_mismatch");
  try {
    const db = openUpgradeWriter(path);
    try {
      db.exec("PRAGMA trusted_schema = OFF; BEGIN");
      // The first read takes the lock that triggers SQLite's own rollback.
      const identity = storeIdentity(db);
      if (identity.storeId !== expectedStoreId) return refuse("sqlite_upgrade_foreign_store");
      if (identity.version !== from) return refuse("sqlite_upgrade_backup_mismatch");
    } finally {
      db.close();
    }
  } catch (error) {
    return translate(error, "sqlite_upgrade_io");
  }
}

/** @param {DatabaseSync} source @param {ReturnType<typeof backupLocation>} destination
 * @param {string} storeId @param {string} logicalDigest @param {number} from @param {number} to
 */
function publishBackup(source, destination, storeId, logicalDigest, from, to) {
  return publishStagedBackup(destination, stagePrefix, async stage => {
    const copyPath = join(stage, dbName);
    new DatabaseSync(copyPath).close();
    chmodSync(copyPath, 0o600);
    await backup(source, copyPath);
    // The online copy can inherit WAL mode. Make it a self-contained file.
    const db = new DatabaseSync(copyPath);
    try {
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; BEGIN");
      const copy = checkedCopy(db, from);
      if (copy.storeId !== storeId || copy.logicalDigest !== logicalDigest) refuse("sqlite_upgrade_backup_mismatch");
    } finally {
      db.close();
    }
    const file = pinColdFile(copyPath);
    const proof = { format: proofFormat, from, to,
      storeId, logicalDigest, byteDigest: byteDigest(copyPath, true) };
    file.check();
    writeBackupProof(join(stage, proofName), proof);
  });
}

/** @param {string} path @param {string} storeId @param {string} logicalDigest @param {number} from */
function upgradeStore(path, storeId, logicalDigest, from) {
  const db = openUpgradeWriter(path);
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA cache_spill = OFF; BEGIN IMMEDIATE");
    const identity = storeIdentity(db);
    if (identity.storeId !== storeId) refuse("sqlite_upgrade_foreign_store");
    const step = steps.get(from);
    if (!step || identity.version !== from || contentSafetyInventory(db) !== logicalDigest) {
      refuse("sqlite_upgrade_backup_mismatch");
    }
    step.apply(db);
    db.exec(`PRAGMA user_version = ${step.to}`);
    classifyStore(db);
    db.exec("COMMIT");
  } finally {
    try { if (db.isTransaction) db.exec("ROLLBACK"); }
    finally { db.close(); }
  }
}

/** The host owns the quiescence barrier for the entire operation.
 * @param {UpgradeInput} input
 */
export async function upgradeSqliteStore({ path, backupDirectory, expectedStoreId, quiescence }) {
  if (quiescenceFlags.some(flag => quiescence?.[flag] !== true)) return refuse("sqlite_upgrade_quiescence_required");
  try {
    if (typeof path !== "string" || /[\u0000\uD800-\uDFFF]/u.test(path) ||
        !isAbsolute(path) || resolve(path) !== path) return refuse("sqlite_upgrade_unsafe_path");
    assertServingFilename(path);
    const canonical = realpathSync(path);
    assertServingFilename(canonical);
    const sourceFile = entry(canonical);
    // WAL files belong to the filename. Another name for this inode may
    // leave committed frames out of the snapshot.
    if (!sourceFile?.isFile() || sourceFile.nlink !== 1n) return refuse("sqlite_upgrade_unsafe_path");
    const reservation = reserveSqliteFile(canonical);
    try {
      /** @type {DatabaseSync | undefined} */
      let source = sqliteReader(canonical);
      try {
        const { version, storeId } = storeIdentity(source);
        if (storeId !== expectedStoreId) return refuse("sqlite_upgrade_foreign_store");
        const destination = backupLocation(backupDirectory);
        if (version === SQLITE_PHYSICAL_VERSION || entry(destination.path)) {
          const proof = verifySqliteUpgradeBackup({ backupDirectory, expectedStoreId });
          if (proof.from === version) return refuse("sqlite_upgrade_backup_exists");
          if (proof.to !== version) return refuse("sqlite_upgrade_backup_mismatch");
          return { from: version, to: version };
        }

        const step = steps.get(version);
        if (!step) return refuse("sqlite_upgrade_unknown_version");
        const logicalDigest = contentSafetyInventory(source);
        await publishBackup(source, destination, storeId, logicalDigest, version, step.to);
        const current = entry(canonical);
        if (current?.nlink !== 1n || current.dev !== sourceFile.dev || current.ino !== sourceFile.ino) {
          return refuse("sqlite_upgrade_unsafe_path");
        }
        // Keep the WAL snapshot pinned while closing a failed writer. A rollback
        // journal reader would block the writer's commit, so release it first.
        if (source.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
          source.close();
          source = undefined;
        }
        upgradeStore(canonical, storeId, logicalDigest, version);
        return { from: version, to: step.to, backupDirectory };
      } finally {
        source?.close();
      }
    } finally {
      reservation.close();
    }
  } catch (error) {
    return translate(error, "sqlite_upgrade_io");
  }
}
