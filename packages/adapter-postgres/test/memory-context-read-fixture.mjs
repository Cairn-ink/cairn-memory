import { randomBytes } from "node:crypto";
import { query } from "../src/index.mjs";

// Bind the lexical Context Read service to the same Postgres index and visibility
// checks used by find, recall, and read. The fixture projects memory bodies only.
export function contextReadStore(scope, memories, lexical, hydrate) {
  const cursorKey = randomBytes(32);
  return {
    maintenanceAvailable: false,
    async identity() { return { storeId: "postgres-fixture", cursorKey }; },
    async snapshotState(tx) { return [{ memory: await memories.committedIndexRevision(tx) }]; },
    async observeIndex(tx) {
      const indexState = String(await memories.committedIndexRevision(tx));
      const { rows: [{ count }] } = await query(tx, `SELECT count(*)::int AS count FROM memories
        WHERE user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2`, [scope.owner, scope.namespace]);
      return { indexState, ready: true, byType: { memory: { eligible: count, indexed: count } },
        maintenance: { available: false, state: "ready", buildState: "ready", reason: null, progress: null } };
    },
    async lexical(tx, readSet, _selection, text, depth) {
      const { rows } = await lexical.lexical(tx, readSet, text, depth);
      const visible = await hydrate.hydrate(tx, readSet, rows.map(({ ref }) => ref), "recall");
      const byId = new Map(rows.map(({ ref, score }) => [ref.id, score]));
      return { rows: visible.map(({ memory }) => ({
        ref: { type: "memory", scope: memory.scope, id: memory.id, revision: memory.revision },
        score: byId.get(memory.id),
      })), matched: visible.length };
    },
    async evidence(tx, readSet, refs) {
      const rows = await hydrate.hydrate(tx, readSet,
        refs.map(({ id, scope }) => ({ type: "memory", id, namespace: scope.namespace })), "recall");
      return refs.map(ref => {
        const memory = rows.find(row => row.ref.id === ref.id)?.memory;
        if (!memory) return null;
        const { revision, text, kind, origin, confidence } = memory;
        return { type: "memory", ref: { ...ref, revision }, text,
          metadata: { state: "active", reviewState: "none", filing: { status: "unfiled" }, kind, origin, confidence },
          qualification: null, attribution: { status: "unassessed", commitment: "unknown" }, sourceAccess: "unsupported",
          receipts: [], receiptCoverage: { status: "complete", included: 0, omitted: 0 } };
      });
    },
  };
}
