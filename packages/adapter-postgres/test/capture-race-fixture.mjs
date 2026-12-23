import { createHash, randomBytes, randomUUID } from "node:crypto";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { documentCardVisible } from "../../core/src/routing/index.mjs";
import * as pg from "../src/index.mjs";

const sessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");

export async function raceFixture(pool, uow, keyed = false, extra = {}) {
  const owner = randomUUID();
  await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO core_owner_state(user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, false)`, [owner]);
  const secret = keyed ? randomUUID() : null;
  const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
  const key = secret && await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
  if (key) await keys.publish(owner, key.id);
  const options = { lineageSecret: randomUUID(), nearDuplicate: false,
    fingerprintKeys: () => key ? [key] : [], hashSessionKey: sessionKey, ...extra };
  const archiveOptions = { ...options, fingerprintKeys: () => key ? [{ key, pipeline: "core" }] : [] };
  const { raw, sessionLineage } = pg.createPostgresRawPorts(archiveOptions);
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey });
  const identity = { storeId: randomUUID(), cursorKey: randomBytes(32) };
  const reads = pg.createPostgresMemoryReads(options);
  // Compose the Memory and Card fences as in the document-card conformance driver.
  const fence = {
    ...reads.fence,
    async assertVisible(tx, selection, refs, intent) {
      const visible = await reads.fence.assertVisible(tx, selection, refs.filter(r => r.type !== "card"), intent);
      const cards = refs.filter(r => r.type === "card" && r.namespace === null);
      if (!cards.length || !selection.namespaces.includes(null)) return visible;
      const inputs = await documentCards.visibilityInputs(tx, { owner, namespace: null }, cards, { requireRaw: true });
      for (const [i, input] of inputs.entries()) {
        if (input && (await documentCardVisible(input)).visible) visible.push(cards[i]);
      }
      return visible;
    },
  };
  const storage = {
    name: "postgres", uow, keys, documentCards, sessionLineage, durableSourceDenials: true,
    capabilities: capabilities({ contextRead: true, documentCards: true, rawArchive: true, sessionLineage: true,
      embeddingRequiredOnInsert: true, semanticRetrieval: true, placement: true, inspect: true,
      fingerprintKey: !!key, shingleSuppression: !!key }),
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    capture: pg.createPostgresCapturePorts(archiveOptions),
    memories: pg.createPostgresMemoryStore(options),
    pause: pg.createPostgresPauseStore(),
    suppressions: pg.createPostgresSuppressionStore(options),
    contextRead: pg.createPostgresContextReadStore({ ...identity, ...options }),
    placement: pg.createPostgresTopicStore({ ...options, documentCards }),
    inspect: { async identity() { return identity; },
      async list() { throw Error("unexpected inspect"); }, async item() { throw Error("unexpected inspect"); } },
    ...reads, fence, ...pg.createPostgresMemoryCandidates(options),
  };
  return { storage, owner, sessionKey, key };
}
