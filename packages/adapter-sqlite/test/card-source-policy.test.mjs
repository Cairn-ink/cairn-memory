import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Check the call edges in their enclosing functions. A reference in a sibling
// reader or a comment must not satisfy a missing visibility check.
function reader(module, name) {
  const text = readFileSync(new URL(`../src/${module}.mjs`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const start = new RegExp(`^( *)(?:export )?(?:async )?(?:function )?${name}\\(`, "m").exec(text);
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
  assert.match(reader("context-read", "evidence"), /await getCard\(tx, ref.scope, ref.id\).*visible\.has\(ref\) \? cardEvidence\(/);
  const evidence = reader("context-read", "cardEvidence");
  assert.match(evidence, /policy\.withholdsForgottenSource\(sourceMessage\)/);
  assert.match(evidence, /sentences\.some\(\(\{ source \}\) => policy\.withholdsForgottenSource\(source\)\)/);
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
