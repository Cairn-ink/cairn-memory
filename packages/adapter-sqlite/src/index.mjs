export { openSqliteUnitOfWork } from "./uow.mjs";
export { SQLITE_ERROR_MAP, toSqliteError } from "./errors.mjs";
export { openSqliteAdapter } from "./adapter.mjs";
export { SQLITE_PHYSICAL_VERSION } from "./schema/layout.mjs";
export { SqliteUpgradeRefusal, upgradeSqliteStore, verifySqliteUpgradeBackup } from "./schema/upgrade.mjs";
export { migrateLegacyStore } from "./migrate/index.mjs";
