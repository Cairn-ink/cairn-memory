import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Check the call edges in their enclosing functions. A reference in a sibling
// reader or a comment must not satisfy a missing visibility check.
function reader(module, name) {
  const text = readFileSync(new URL(`../src/${module}.mjs`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const start = new RegExp(`^( *)(?:export )?(?:async )?(?:function )?${name}(?: = )?\\(`, "m").exec(text);
  assert.ok(start, `${module}.${name}`);
  const body = text.slice(start.index).split(new RegExp(`\\n${start[1]}\\}`), 1)[0];
  assert.doesNotMatch(body, /forgottenSharerReceiptDenial|forgottenReceiptAddressDenial|forgottenSourceAliasDenial|forgottenMemoryAliasDenial|forgottenMemoryMarker|forgotten-memory:|mcp-save:/);
  return body.replace(/\s+/g, " ");
}

test("card reads route both source kinds through the scoped forgotten-source policy", () => {
  const visibility = "document-card-visibility";
  for (const name of ["get", "list"]) assert.match(reader("document-cards", name), /visibility\.storedReader\(/);
  assert.match(reader("document-cards", "visibilityInputs"), /visibility\.inputReader\(/);
  for (const name of ["inputReader", "cardVisible"]) {
    const body = reader(visibility, name);
    assert.match(body, /card\.sentences\.map\(sentence => sentence\.source\)/);
    assert.match(body, /card\.sourceMessage/);
    assert.match(body, /bindings\.(?:map|some)\(source => withheld\(source, checks\)/);
  }
  const vector = reader(visibility, "vectorSourceReader");
  assert.match(vector, /withheld\(card\.sourceMessage, checks\)/);
  assert.match(vector, /sentences\.some\(\(\{ source \}\) => withheld\(source, checks\)/);
  assert.match(reader(visibility, "amendmentVisible"), /withheld\(sourceMessage, checks\)/);
  assert.match(reader(visibility, "withheld"), /compute\(source,/);
  assert.match(reader(visibility, "compute"), /if \(policy\.withholdsForgottenSource\(source\) \|\| \(row && policy\.withholdsForgottenSource\(/);
  assert.match(reader("document-cards", "embeddingBacklog"), /await visibilityInputs\(/);
  assert.match(reader("topic-card-placement", "cardReader"), /visibility\.inputReader\(/);
  assert.match(reader("topics", "list"), /await visibleCardTopicMembers\(/);
  for (const name of ["reconcileCards", "lexical"]) {
    assert.match(reader("context-lexical", name), /await visibleSqliteCardRows\(loadCards,/);
  }
  assert.match(reader("context-lexical", "visibleSqliteCardRows"), /await loadCards\(/);
  assert.match(reader("context-read", "visibleVectorPage"), /visibleSqliteCardRows\(loadCards,/);
});

test("receipt and lineage reads share the card denial policy", () => {
  assert.match(reader("suppressions", "hasReceiptDenial"), /return withholdsForgottenSource\(receipt\) \|\|/);
  assert.match(reader("suppressions", "withholdsReceipt"), /hasReceiptDenial\(receipt,/);
  const raw = reader("raw-read", "visibility");
  assert.match(reader("suppressions", "withholdsRawSource"),
    /isExplicitSave\(source\) \? withholdsForgottenSource\(source\) : withholdsForgottenTextSource\(source\)/);
  assert.match(raw, /withholdsRawSource\(\{ \.\.\.row, messageId: row\.message\.id \}\)/);
  const check = reader("receipt-read-safety", "checkReceipt");
  assert.match(check, /policy\.withholdsReceipt\(receipt,/);
  assert.match(check, /facts\.withholdsReceipt\(address\)/);
  assert.match(reader("capture", "retainedReceiptIds"), /policy\.withholdsForgottenSource\(receipt\)/);
  assert.match(reader("retrieval", "hydrateRow"), /receiptSourceAddresses\([^)]*policy\.withholdsForgottenSource\)/);
  assert.match(reader("memory-rows", "receiptSourceAddresses"), /if \(withheld\?\.\(receipt\)\) return \[\]/);
  for (const name of ["directlyVisible", "documentCardAmendmentSource"]) {
    assert.match(reader("context-raw-read", name), /policy\.withholdsForgottenSource\(/);
  }
});

test("direct evidence checks primary and sentence sources, resolved addresses and lineage roots", () => {
  assert.match(reader("context-read", "evidence"),
    /\? cardEvidence\(db, scope, id, intent, policyFor\(scope\), receiptReadSafety, maskedRead\) : null/);
  const evidence = reader("context-read", "cardEvidence");
  assert.match(evidence, /const visible = source => receiptReadSafety\.cardEvidenceSourceVisible\(db, scope, policy, source, maskedRead\)/);
  assert.match(evidence, /if \(\(sourceMessage && !visible\(sourceMessage\)\) \|\| sentences\.some\(\(\{ source \}\) => !visible\(source\)\)\) return null/);

  const safety = "receipt-read-safety";
  const direct = reader(safety, "receiptReadSafety\\.cardEvidenceSourceVisible");
  assert.match(direct, /const session = migratedRaw\?\.storageSession\(db, scope, source\) \?\? source/);
  assert.match(direct, /if \(policy\.withholdsForgottenSource\(source\) \|\| \(session !== source && policy\.withholdsForgottenSource\(\{ \.\.\.session, messageId: source\.messageId \}\)\)\) return false/);
  assert.match(direct, /const address = \{ \.\.\.source, .*return receiptReadSafety\(db, scope, policy, address, (?:undefined, ){7}maskedRead\)/);
  assert.match(reader(safety, "receiptReadSafety"), /mode => checkReceipt\(undefined, db, scope, policy, receipt, .*visibleSource, mode, regroupText\) === true/);
  const check = reader(safety, "checkReceipt");
  assert.match(check, /const allowed = sameSource \|\| visible\(scope, archived, policy\) && lineage\.receiptRootsVisible\(db, scope, archived, \(target, row\) => \{/);
  assert.match(check, /const rootPolicy = target\.namespace === scope\.namespace \? policy : scopedSuppression\(db, target, hashSession\); return visible\(target, row, rootPolicy\) &&/);
  assert.match(check, /if \(!allowed\) return false/);
  assert.match(reader(safety, "visible"), /!facts\.withholdsReceipt\(address\) &&/);
});

// Derive provenance from installed writer fields, including the output arms
// of profile mappings. Pairing, quota and handshake names aren't addresses.
test("SQLite exact-only recovery covers installed receipt and capture clients", () => {
  const root = new URL("../../../", import.meta.url);
  const ids = new Set();
  const writers = globSync("{plugins,integrations,adapters,packages/setup,packaging}/**/*.{mjs,js,ts,py}", {
    cwd: fileURLToPath(root), exclude: ["**/{node_modules,test,tests,testing,runtime}/**", "**/*.{test,check}.mjs", "**/live-harness.mjs"],
  });
  for (const path of writers) {
    const text = readFileSync(new URL(path, root), "utf8");
    for (const [, id] of text.matchAll(/\bclient["']?\s*:\s*["']([\w.-]+)["'],\s*(?:sessionId|session_id|event_id|eventId|parser|messageId|sourceRoot)\b/g)) ids.add(id);
    for (const [, yes, no] of text.matchAll(/\bclient:\s*[^,\n?]+\?\s*["']([\w.-]+)["']\s*:\s*["']([\w.-]+)["'],\s*(?:sourceRoot|session_id|event_id)\b/g)) {
      ids.add(yes);
      ids.add(no);
    }
    if (path === "integrations/client/raw/protocol.mjs") {
      const allowed = /\[([^\]]+)\]\.includes\(input\.client\)/.exec(text);
      assert.ok(allowed, "Raw producer client allowlist");
      for (const [, id] of allowed[1].matchAll(/["']([\w.-]+)["']/g)) ids.add(id);
    }
    if (path === "adapters/mcp/server.mjs" || /(?:hermes|openclaw)\/(?:cairn|src)\//.test(path)) {
      for (const [, id] of text.matchAll(/(?:\bclient = (?:[^;\n]+ : )?|["']--client["'],\s*)["']([\w.-]+)["']/g)) ids.add(id);
    }
  }
  const policy = readFileSync(new URL("../src/suppressions.mjs", import.meta.url), "utf8");
  const clients = JSON.parse(/const localClients = (\[[^;]+\]);/.exec(policy)[1]);
  assert.match(policy, /new Set\(localClients\)/);
  ids.delete("mcp"); // Already covered by the exact key.
  assert.deepEqual([...ids].sort(), clients.toSorted());
});
