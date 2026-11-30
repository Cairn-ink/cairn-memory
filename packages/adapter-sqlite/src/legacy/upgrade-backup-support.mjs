import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncDirectory } from "./backup.mjs";
import { assertPrivateDirectory, entry, privateFile } from "./paths.mjs";
import { LegacyRefusal } from "./refusal.mjs";

// Keep proof-file I/O in the offline maintenance boundary.
export { contentSafetyInventory } from "../../../../core/content-safety-migration.mjs";
export { sameDirectory } from "../../../../core/sqlite-journal-probe.mjs";
export { byteDigest } from "./backup.mjs";
export { assertPrivateDirectory, entry, pinColdFile, privateLocation } from "./paths.mjs";
export { LegacyRefusal };

export function readBackupProof(directory, proofName, dbName) {
  const proofPath = join(directory, proofName);
  if (!entry(proofPath) || !entry(join(directory, dbName))) return { status: "partial" };
  if (privateFile(proofPath).size > 4096n ||
      readdirSync(directory).sort().join(",") !== [proofName, dbName].sort().join(",")) {
    return { status: "invalid" };
  }
  return { status: "ready", text: readFileSync(proofPath, "utf8") };
}

export function writeBackupProof(path, proof) {
  writeFileSync(path, JSON.stringify(proof) + "\n", { mode: 0o600, flag: "wx", flush: true });
  privateFile(path);
}

export async function publishStagedBackup(destination, prefix, write) {
  let stage = mkdtempSync(join(destination.parent, prefix));
  try {
    assertPrivateDirectory(stage);
    await write(stage);
    syncDirectory(stage);
    destination.check();
    if (entry(destination.path)) throw new LegacyRefusal("legacy_backup_exists");
    try {
      renameSync(stage, destination.path);
    } catch (error) {
      if (error.code === "EEXIST" || error.code === "ENOTEMPTY") throw new LegacyRefusal("legacy_backup_exists");
      throw error;
    }
    stage = "";
    syncDirectory(destination.parent);
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}
