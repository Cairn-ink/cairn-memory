import { chmodSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CoreError } from "../../../core/src/index.mjs";
import { toSqliteError } from "../errors.mjs";
import { assertMigrationComplete, assertServingFilename } from "../migrate/guard.mjs";
import { readMigratedControls } from "../migrate/capture-controls.mjs";
import { checkpointAliases, loadAliasScopes, recoverAliases, recoveryProjection, resolveClues } from "../alias-removal.mjs";
import { olderStoreClients, sessionHasher, repairMigratedReceiptDenials } from "../suppressions.mjs";
import { openAdapterUnitOfWork } from "../uow.mjs";
import { CONTEXT_READ_TABLES, installContextReadSchema } from "./context-read.mjs";
import { DOCUMENT_CARD_TABLES, DOCUMENT_CARD_VECTOR_TABLE } from "./document-cards.mjs";
import { INSPECT_TABLES, installInspectSchema } from "./inspect.mjs";
import { INITIALIZE_STORE, SQLITE_APPLICATION_ID, SQLITE_PHYSICAL_VERSION, STORAGE_SCHEMA } from "./layout.mjs";
import { PLACEMENT_RELATION_TABLES, TOPIC_TITLE_CARD_PROVENANCE_TABLE } from "./placement-relations.mjs";

/** @typedef {Pick<DatabaseSync, "prepare">} Reader */

const layoutTables = [
  "cairn_store", "cairn_memories", "cairn_receipts", "cairn_procedural_tags", "cairn_suppression_facts",
  "cairn_suppression_epochs", "cairn_legacy_denials", "cairn_pause",
  "cairn_capture_claims", "cairn_capture_outbox", "cairn_capture_abandoned_tokens", "cairn_index_revisions",
  "cairn_raw_messages", "cairn_raw_fences", "cairn_raw_anchors",
  "cairn_migrated_raw_privacy", "cairn_migrated_safety", "cairn_migrated_raw_maps",
];
export const vectorlessVersion = 9;
export const cardVectorVersion = 10;

/** @param {Reader} db */
function readStoreIdentity(db, probe = false) {
  const projection = probe ? recoveryProjection + ", (SELECT data_version FROM pragma_data_version) AS writer_version" : "";
  const identities = db.prepare(`SELECT singleton, store_id, session_hash_key ${projection}
    FROM cairn_store LIMIT 2`).all();
  const [identity] = identities;
  if (identities.length !== 1 || identity.singleton !== 1 ||
      typeof identity.store_id !== "string" || !identity.store_id ||
      typeof identity.session_hash_key !== "string" || !/^[0-9a-f]{64}$/u.test(identity.session_hash_key)) {
    throw new CoreError("storage_error");
  }
  return { storeId: identity.store_id, sessionHashKey: identity.session_hash_key, aliasScopes:String(identity.alias_scopes ?? "[]"), writerVersion:identity.writer_version };
}

/** @param {Reader} db */
export function readSupportedStoreVersion(db) {
  const app = db.prepare("PRAGMA application_id").get()?.application_id;
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (app === SQLITE_APPLICATION_ID && typeof version === "number" && version > SQLITE_PHYSICAL_VERSION) {
    if (db.prepare("PRAGMA encoding").get()?.encoding !== "UTF-8") throw new CoreError("storage_error");
    // Future layouts keep the store identity even when their tables change.
    try { readStoreIdentity(db); }
    catch (error) {
      // SQLITE_ERROR here means the identity table or one of its columns is missing.
      if (/** @type {{ errcode?: unknown }} */ (error)?.errcode === 1) throw new CoreError("storage_error");
      throw error;
    }
    throw new CoreError("store_newer_than_runtime");
  }
  return { app, version };
}

/** Return the identity for an attested store, or null for an empty store.
 * @param {Reader} db
 */
export function classifyStore(db, serving = false) {
  const { app, version } = readSupportedStoreVersion(db);
  if (db.prepare("PRAGMA encoding").get()?.encoding !== "UTF-8") throw new CoreError("storage_error");
  if (app === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return null;
  if (app !== SQLITE_APPLICATION_ID || (version !== SQLITE_PHYSICAL_VERSION && version !== cardVectorVersion && version !== vectorlessVersion)) {
    throw new CoreError("storage_error");
  }
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  const migrated = tables.some(table => table.name === "cairn_migration");
  const expected = [...layoutTables, ...INSPECT_TABLES, ...CONTEXT_READ_TABLES, ...PLACEMENT_RELATION_TABLES,
    ...DOCUMENT_CARD_TABLES.filter(name => version !== vectorlessVersion || name !== DOCUMENT_CARD_VECTOR_TABLE),
    ...(version === SQLITE_PHYSICAL_VERSION ? [TOPIC_TITLE_CARD_PROVENANCE_TABLE] : []),
    ...(migrated ? ["cairn_migration"] : [])];
  if (tables.length !== expected.length || !expected.every(name => tables.some(table => table.name === name))) {
    throw new CoreError("storage_error");
  }
  if (migrated) assertMigrationComplete(db);
  // Older pre-archive cutovers without receipts, card addresses or any
  // subsequent inspect epoch cannot have a source to resolve.
  const probe = serving && migrated ? `, (EXISTS(SELECT 1 FROM cairn_migration WHERE source_version >= 24)
    OR EXISTS(SELECT 1 FROM cairn_inspect_epochs) OR EXISTS(SELECT 1 FROM cairn_receipts)
    OR EXISTS(SELECT 1 FROM cairn_document_card_sources) OR EXISTS(SELECT 1 FROM cairn_document_card_amendments)) AS populated` : "";
  const identity = db.prepare(`SELECT singleton, cursor_secret ${probe} FROM cairn_inspect_identity LIMIT 2`).all();
  if (identity.length !== 1 || identity[0].singleton !== 1 ||
      typeof identity[0].cursor_secret !== "string" || !/^[0-9a-f]{64}$/u.test(identity[0].cursor_secret)) {
    throw new CoreError("storage_error");
  }
  const legacyRawHashing = migrated && db.prepare(
    "SELECT json_type(source_evidence, '$.legacyRawHashing') AS kind FROM cairn_migration").get()?.kind === "true";
  const controls = migrated ? readMigratedControls(db) : undefined;
  return { version, ...readStoreIdentity(db, serving && (!migrated || !!identity[0].populated)), cursorSecret: identity[0].cursor_secret, legacyRawHashing, controls, migrated };
}

/** @param {string} filename */
export function preflight(filename) {
  if (typeof filename !== "string" || !filename || filename === ":memory:" ||
      filename.startsWith("file:") || filename.includes("\0")) throw new CoreError("invalid_input");
  assertServingFilename(filename);
  try {
    if (!statSync(filename).isFile()) throw new CoreError("invalid_input");
    assertServingFilename(realpathSync(filename));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== "ENOENT") throw error;
    return undefined;
  }
  // Classify the header, tables and identity in one read snapshot before the
  // writer can change journal mode.
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("BEGIN");
    return classifyStore(db)?.version ?? null;
  } finally {
    db.close();
  }
}

/** @param {string} filename */
export async function openStorage(filename) {
  try {
    if (preflight(filename) === undefined) {
      new DatabaseSync(filename).close();
      chmodSync(filename, 0o600);
    }
  } catch (error) {
    throw toSqliteError(error);
  }
  /** @type {ReturnType<typeof sessionHasher> | undefined} */
  let repair;
  /** @type {string | undefined} */
  let initial;
  /** @type {unknown} */
  let versionSeen;
  const connection = openAdapterUnitOfWork(filename, (db, changes) => {
    if (!repair) return;
    const hash = repair;
    // Only compare versions on the same physical connection under BEGIN
    // IMMEDIATE. Other writers can change both the pending and mixed sets.
    const { state, owner } = changes;
    const opening = initial !== undefined;
    if (!opening && !changes.clients.size) return;
    if (!opening && !changes.sessions.size && !state.get(owner)?.pending.size &&
        (changes.version === undefined || changes.version === versionSeen)) return;
    const version = opening ? versionSeen : changes.version ?? db.prepare("PRAGMA main.data_version").get()?.data_version;
    const refresh = !opening && versionSeen !== version;
    const scopes = refresh ? String(db.prepare(`SELECT 1 ${recoveryProjection}`).get()?.alias_scopes) : initial;
    /** @type {import("../alias-removal.mjs").RecoveryState} */
    const next = refresh ? new Map() : state;
    /** @type {Map<string,Set<string>>} */
    const names = new Map();
    /** @param {string} id */
    function known(id) {
      let clients = names.get(id);
      if (!clients) {
        const prior = next.get(id)?.names;
        clients = new Set(prior?.size ? prior : ["mcp", ...olderStoreClients(db, id)]);
        if (!opening && owner === id) for (const client of changes.clients) clients.add(client);
        names.set(id, clients);
      }
      return clients;
    }
    const visited = new Set();
    /** @param {string} id @param {string} ns @param {Set<string>} [added] */
    function visit(id, ns, added) {
      if (id === owner) {
        if (visited.has(ns)) return true;
        visited.add(ns);
      }
      const scope = {owner:id, namespace:JSON.parse(ns)};
      const pending = recoverAliases(db, scope, hash, () => [...known(id)].filter(name => name !== "mcp"), added);
      if (scopes !== undefined || !pending || !next.get(id)?.mixed.has(ns)) checkpointAliases(db, scope, pending);
      return pending;
    }
    if (scopes !== undefined) {
      loadAliasScopes(next, scopes, visit);
      for (const [id, entry] of next) {
        if ([...entry.pending].some(ns => entry.mixed.has(ns))) {
          known(id);
          if (refresh) entry.names = state.get(id)?.names ?? new Set();
        }
      }
    }
    const publish = opening ? undefined : resolveClues({...changes, state:next}, visit);
    return () => {
      publish?.();
      for (const [id, clients] of names) {
        const entry = next.get(id);
        if (entry) entry.names = clients;
      }
      if (refresh) {
        state.clear();
        for (const [id, entry] of next) state.set(id, entry);
      }
      initial = undefined;
      versionSeen = version;
    };
  });
  const owner = "schema";
  try {
    const identity = await connection.uow.run(owner, {}, (tx) =>
      connection.port(tx, owner, { write: true }, (db) => {
        const existing = classifyStore(db, true);
        db.exec("PRAGMA secure_delete = ON");
        if (existing) {
          const { version, migrated, aliasScopes, writerVersion, ...identity } = existing;
          initial = aliasScopes;
          versionSeen = writerVersion;
          if (migrated) repairMigratedReceiptDenials(db);
          repair = sessionHasher(identity.sessionHashKey, identity.legacyRawHashing);
          return { ...identity, supportsCardVectors: version !== vectorlessVersion,
            supportsTopicTitleProvenance: version === SQLITE_PHYSICAL_VERSION };
        }
        db.exec(STORAGE_SCHEMA + INITIALIZE_STORE);
        const cursorSecret = installInspectSchema(db);
        installContextReadSchema(db);
        const created = readStoreIdentity(db, true);
        versionSeen = created.writerVersion;
        repair = sessionHasher(created.sessionHashKey);
        return { ...created, cursorSecret, legacyRawHashing: false, controls: undefined,
          supportsCardVectors: true, supportsTopicTitleProvenance: true };
      }));
    const { storeId, cursorSecret, ...store } = identity;
    const cursorKey = new TextEncoder().encode(cursorSecret);
    return {
      ...connection, ...store,
      async identityForFind() { return { storeId, cursorKey: cursorKey.slice() }; },
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}
