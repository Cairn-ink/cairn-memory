import { test } from "node:test";
import { cardProofReceiptWithoutEventCase, cardProofRootMarkerCases } from "@cairn-ink/conformance/card-proof-root-markers";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { receiptAddressDenial } from "../src/receipt-identity.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function open(t) {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  const backend = await openStorage(file.path);
  storage = createSqliteAdapter(backend, {
    capabilities: { contextRead: true, documentCards: true }, now: () => 100_000, monotonicMs: () => 0,
  });

  function rootState(scope, address) {
    return storage.uow.run(scope.owner, { readOnly: true }, tx => backend.port(tx, scope.owner, {}, db => {
      const keys = scopeKey(scope);
      const addressDenial = receiptAddressDenial(address);
      const markers = ["card-conflict", "card-receipt-withdrawn"].filter(marker =>
        db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?")
          .get(...keys, marker + ":" + addressDenial));
      const sourceKey = JSON.stringify([address.client, address.sessionId, address.messageId]);
      const { count } = db.prepare("SELECT count(*) AS count FROM cairn_receipts WHERE owner_id = ? AND namespace_key = ? AND source_key = ?")
        .get(...keys, sourceKey);
      return { raw: readRawRow(db, scope, address, address.messageId)?.message.content, markers, receipts: count };
    }));
  }
  return { storage, rootState };
}

cardProofRootMarkerCases(test, open);
cardProofReceiptWithoutEventCase(test, open);
