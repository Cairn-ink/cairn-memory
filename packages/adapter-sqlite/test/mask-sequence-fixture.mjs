import { seedLinkedCard } from "../../conformance/test/linked-card-masking-cases.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { basename } from "node:path";
import * as assembly from "@cairn-ink/conformance/context-assembly";
import { CAPTURE_NOW_MS, NAMESPACE_FILLER, caseSpecs, runMaskSequences } from "@cairn-ink/conformance/mask-sequence";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { exactReceiptTurn } from "../src/context-raw-read.mjs";
import { readEntry } from "../src/memory-rows.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { forgottenReceiptAddressDenial, receiptAddressDenial } from "../src/receipt-identity.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch } from "./storage-fixtures.mjs";

/**
 * The card source check reads at most 1000 receipts at one address and withholds past that
 * (src/document-card-visibility.mjs:111, 159-160). Every receipt it reads before that must belong to a current
 * memory (:161-162) and prove the exact admitted turn (:164-176). With 1000 such links the card is still visible,
 * so the address cases hold 1000 and cross at 1001.
 */
const ADDRESS_BOUND = 1000;

const env = {
  seedLinkedCard,
  name: "sqlite",
  notApplicable: spec => spec.correction && "No rawCorrections port (src/adapter.mjs:56-61,118-145)",
  provenVariants: true,
  assembly,
  context: true,
  conflictMarker: true,
  fillers: [
    // SQLite has no namespace-wide receipt scan for cards; this repeats the memory adapter's counts.
    { ...NAMESPACE_FILLER },
    // SQLite's own bound counts receipts at the card's source address: 1000 captured links, then a 1001st proven one.
    { suffix: "-address", kind: "address", links: ADDRESS_BOUND, bound: ADDRESS_BOUND },
  ],
  // A manual card has no primary: only a primary is written as source ordinal 0 (src/document-cards.mjs:126), and the
  // session join selects ordinal 0 only (src/document-cards.mjs:612-627, at :624).
  manualSessionReason: "no primary source row for a manual card (src/document-cards.mjs:126); the session join " +
    "selects source ordinal 0 only (src/document-cards.mjs:624)",
  bounds: {
    cardSource: "maxLinks = 1000 receipts per source address, src/document-card-visibility.mjs:111, 159-160; " +
      "each read receipt must be a current memory (161-162) with the exact admitted turn (164-176)",
    captureProof: "exactReceiptTurn reads at most MAX_LINKS = 1024 done captures per session, " +
      "src/context-raw-read.mjs:34, 184-198; the address cases batch 1000 links into 10 captures plus one spare capture",
    contextRaw: "MAX_LINKS = 1024 receipts per Raw address for Raw search and amendments, src/context-raw-read.mjs:34, 373-374",
  },
  async open(spec) {
    const file = scratch();
    let backend, storage;
    const captures = ["withdrawal", "late-capture"].includes(spec.action) || spec.proven || spec.filler?.kind === "address";
    try {
      backend = await openStorage(file.path);
      storage = createSqliteAdapter(backend, {
        capabilities: { contextRead: true, documentCards: true },
        now: captures ? () => CAPTURE_NOW_MS : () => 1, monotonicMs: () => 0,
      });
    } catch (error) {
      try { await backend?.close(); } finally { file.remove(); }
      throw error;
    }
    return {
      storage,
      scope: field => ({ owner: "fixture", namespace: field === "sentence" ? null : "project\0" + randomUUID() }),
      inspect(scope, address, { expected, cardId }) {
        return storage.uow.run(scope.owner, { readOnly: true }, tx => backend.port(tx, scope.owner, {}, db => {
          const keys = scopeKey(scope);
          const denial = receiptAddressDenial(address);
          // Marker spellings: src/document-card-visibility.mjs:36-43, src/receipt-identity.mjs:15-33.
          const fingerprints = {
            "card-conflict": "card-conflict:" + denial, "card-receipt-withdrawn": "card-receipt-withdrawn:" + denial,
            "forgotten-memory": "forgotten-memory:" + denial, "forgotten-source": forgottenReceiptAddressDenial(address),
            "receipt-denied": denial,
          };
          const markers = Object.keys(fingerprints).filter(marker =>
            db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?")
              .get(...keys, fingerprints[marker]));
          const sourceKey = JSON.stringify([address.client, address.sessionId, address.messageId]);
          const rows = db.prepare("SELECT memory_id, body FROM cairn_receipts WHERE owner_id = ? AND namespace_key = ? AND source_key = ?")
            .all(...keys, sourceKey);
          const fence = db.prepare("SELECT 1 FROM cairn_raw_fences WHERE owner_id = ? AND namespace_key = ? AND session_hash = ?")
            .get(...keys, storage.hashSessionKey(scope, address.client, address.sessionId));
          const card = db.prepare("SELECT state FROM cairn_document_cards WHERE owner_id = ? AND namespace_key = ? AND id = ?")
            .get(...keys, cardId);
          const row = readRawRow(db, scope, address, address.messageId);
          const content = row?.message.content;
          // A receipt qualifies as the card source check reads it (src/document-card-visibility.mjs:161-176): a current
          // memory, the exact address and the exact admitted turn.
          let proven = 0;
          for (const { memory_id: id, body } of rows) {
            const receipt = JSON.parse(String(body));
            const entry = readEntry(db, scope, String(id));
            if (row && entry && !entry.row.historical && receipt.client === address.client &&
                receipt.sessionId === address.sessionId && receipt.messageId === address.messageId &&
                exactReceiptTurn(db, scope, String(id), receipt, row)) proven++;
          }
          return {
            raw: content === undefined ? "absent" : content === expected ? "original" : content === "" ? "blank" : "other",
            scan: db.prepare(`SELECT (SELECT count(*) FROM cairn_memories WHERE owner_id=? AND namespace_key=?) +
              (SELECT count(*) FROM cairn_receipts WHERE owner_id=? AND namespace_key=?) AS n`).get(...keys, ...keys).n,
            fenced: fence !== undefined, markers, receipts: rows.length, proven, cardState: card ? String(card.state) : "absent",
          };
        }));
      },
      async close() {
        try { await storage.close(); } finally { file.remove(); }
      },
    };
  },
};

const fields = {
  "conformance-mask-sequence.test.mjs": "sentence",
  "conformance-mask-sequence-ancestor.test.mjs": "ancestor",
};

export function runSqliteMaskSequences(filename) {
  const files = readdirSync(import.meta.dirname).filter(name => /^conformance-mask-sequence.*\.test\.mjs$/.test(name));
  const specs = caseSpecs(env);
  const select = file => specs.filter(spec => spec.field === fields[file]);
  const ids = cases => cases.map(spec => spec.id).sort();
  assert.deepEqual(ids(files.flatMap(select)), ids(specs), "SQLite mask files must cover each spec exactly once");
  return runMaskSequences(env, select(basename(filename)));
}
