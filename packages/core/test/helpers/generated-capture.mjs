import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { documentCardVisible } from "../../src/routing/index.mjs";
import { capabilities, userFingerprintKey } from "../../src/index.mjs";

export const clock = {
  nowMs: () => 1_760_000_000_000, monotonicMs: () => performance.now(),
  sha256Hex: text => createHash("sha256").update(text).digest("hex"),
  hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex"),
};
export const source = { kind: "mcp", client: null, sessionId: null };
export const scope = { owner: "capture-owner", namespace: null };
export const other = { owner: "another-owner", namespace: null };
export const event = { client: "test-client", sessionId: "new-session", eventId: "new-event" };
export const turn = (content, id = "clean-source") => ({ id, content, role: "user", occurredAtMs: 12_345 });
export const item = (content, index = 0) => ({ content, kind: "fact", confidence: 1, sourceIndices: [index] });
export const vector = text => {
  const result = new Float32Array(1536);
  result[parseInt(clock.sha256Hex(text).slice(0, 6), 16) % result.length] = 1;
  return result;
};

// Core is installed alone in CI. Resolve the sibling adapters against this checkout.
export async function openCapture(t, kind, owners = [scope.owner, other.owner], contextRead = false) {
  const imports = new Map(["", "/routing", "/ledger"].map(suffix =>
    ["@cairn-ink/core" + suffix, new URL("../../src" + suffix + "/index.mjs", import.meta.url).href]));
  const resolver = registerHooks({ resolve(id, context, next) { return next(imports.get(id) ?? id, context); } });
  try {
    if (kind === "postgres") return await postgres(t, owners);
    if (kind === "sqlite") {
      const { openStorage } = await import("../../../adapter-sqlite/src/schema/open.mjs");
      const { createSqliteAdapter } = await import("../../../adapter-sqlite/src/adapter.mjs");
      const { scratch } = await import("../../../adapter-sqlite/test/storage-fixtures.mjs");
      const file = scratch();
      let sqlite;
      t.after(async () => { try { await sqlite?.close(); } finally { file.remove(); } });
      sqlite = await openStorage(file.path);
      const storage = createSqliteAdapter(sqlite, { now: clock.nowMs, capabilities: { documentCards: true } });
      return { storage, documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey(scope, client, sessionId),
        committed: () => storage.uow.run(scope.owner, { readOnly: true }, tx => sqlite.port(tx, scope.owner, {}, db => ({
          rows: db.prepare("SELECT * FROM cairn_memories WHERE deleted = 0").all(),
          cards: db.prepare("SELECT * FROM cairn_document_cards").all(),
          receipts: db.prepare("SELECT * FROM cairn_receipts").all(),
        }))) };
    }
    const { createMemoryAdapter } = await import("../../../adapter-memory/src/index.mjs");
    const storage = createMemoryAdapter({ now: clock.nowMs, hostWriteHooks: true,
      capabilities: { contextRead, rawArchive: true, documentCards: true, fingerprintKey: kind === "keyed memory" } });
    return { storage, async committed() {
      const state = (await storage.harness.dump()).find(entry => entry.owner === scope.owner);
      return { rows: state?.rows.filter(({ row }) => !row.deleted) ?? [], cards: state?.documentCards };
    } };
  } finally {
    resolver.deregister();
  }
}

async function postgres(t, owners) {
  const pg = await import("../../../adapter-postgres/src/index.mjs");
  const { migrationDatabase } = await import("../../../adapter-postgres/test/migration-database.mjs");
  const { pool, source } = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(source);
  const synthetic = randomUUID();
  const staged = randomUUID();
  const keys = pg.createPostgresFingerprintKeyProvider(synthetic, { uow, stagedSecrets: [staged] });
  const ring = new Map();
  for (const owner of owners) {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    const key = await userFingerprintKey(synthetic, owner, pg.HOSTED_FINGERPRINT_LABELS);
    await keys.publish(owner, key.id);
    ring.set(owner, [key]);
  }
  const hashSessionKey = (client, sessionId) => clock.sha256Hex(JSON.stringify([client, sessionId]));
  const options = { allowNonNullNamespace: true, nearDuplicate: false, lineageSecret: randomUUID(),
    fingerprintKeys: owner => ring.get(owner), now: clock.nowMs, hashSessionKey };
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: hashSessionKey });
  const reads = pg.createPostgresMemoryReads(options);
  // The memory fence handles memory and Raw refs. Compose the native card
  // fence as in the adapter's document-card conformance fixture.
  const fence = {
    ...reads.fence,
    async assertVisible(tx, selection, refs, intent) {
      const visible = await reads.fence.assertVisible(tx, selection, refs.filter(ref => ref.type !== "card"), intent);
      const cards = refs.filter(ref => ref.type === "card" && ref.namespace === null);
      if (!cards.length || !selection.namespaces.includes(null)) return visible;
      const scope = { owner: selection.owner, namespace: null };
      const inputs = await documentCards.visibilityInputs(tx, scope, cards, { requireRaw: true });
      for (const [i, input] of inputs.entries()) {
        if (input && (await documentCardVisible(input)).visible) visible.push(cards[i]);
      }
      return visible;
    },
  };
  const { raw, sessionLineage } = pg.createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards,
    fingerprintKeys: owner => ring.get(owner).map(key => ({ key, pipeline: "core" })) });
  const storage = {
    name: "postgres", uow, keys, sessionLineage, documentCards,
    capabilities: capabilities({ fingerprintKey: true, rawArchive: true, sessionLineage: true, documentCards: true,
      quantityLedger: true, hostWriteHooks: true, embeddingRequiredOnInsert: true }),
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    ...reads, fence, ...pg.createPostgresMemoryCandidates(options),
    memories: pg.createPostgresMemoryStore(options), pause: pg.createPostgresPauseStore(),
    capture: pg.createPostgresCapturePorts(options), suppressions: pg.createPostgresSuppressionStore(options),
    quantityLedger: pg.createPostgresQuantityLedgerStore(options),
    hostWriteHookPort: pg.createPostgresHostWriteHookPort({ context: new AsyncLocalStorage(), rawVisibility: options }),
  };
  async function rotate() {
    const next = await userFingerprintKey(staged, scope.owner, pg.HOSTED_FINGERPRINT_LABELS);
    await keys.publish(scope.owner, next.id);
    ring.get(scope.owner).unshift(next);
  }
  return { storage, pool, rotate, documentCardSessionKey: ({ client, sessionId }) => hashSessionKey(client, sessionId),
    async committed() {
      const read = async sql => (await pool.query(sql, [scope.owner])).rows;
      return { rows: await read("SELECT * FROM memories WHERE user_id = $1"),
        cards: await read("SELECT * FROM document_cards WHERE user_id = $1"),
        amendments: await read("SELECT * FROM core_document_card_amendments WHERE user_id = $1"),
        quantities: await read("SELECT * FROM core_quantity_ledger WHERE user_id = $1") };
    } };
}
