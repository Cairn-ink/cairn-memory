import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packages = new URL("../../", import.meta.url);
const methodCalls = /(?:\.\s*(forAddresses|applied|bySaveId|countBySessions|exportPage)\b|\[\s*["'](forAddresses|applied|bySaveId|countBySessions|exportPage)["']\s*\])\s*(?:\?\.)?\s*\(/gu;
const aliasedReads = /\b(?:const|let|var)\s*\{[^{};]*\b(forAddresses|bySaveId|countBySessions|exportPage)\b[^{};]*\}\s*=|\.\s*(forAddresses|bySaveId|countBySessions|exportPage)\b(?!\s*(?:\?\.)?\s*\()/gu;
const storageLoaders = /\b(readMemoryCorrectionHistory|readPostgresCorrectionHistory|selectPostgresCorrectionHistory|decodePostgresCorrectionHistory)\(/gu;
const functionStarts = /^\s*(?:(?:export )?(?:async )?function (\w+)\(|async (\w+)\([^\n]*\) \{|(\w+): entry\()/gmu;

const allowed = [
  "adapter-memory/src/raw-corrections.mjs:forAddresses:readMemoryCorrectionHistory",
  "adapter-memory/src/raw.mjs:appliedRows:readMemoryCorrectionHistory",
  "adapter-memory/src/raw.mjs:versions:readMemoryCorrectionHistory",
  "adapter-memory/src/raw.mjs:visibleRows:readMemoryCorrectionHistory",
  "adapter-postgres/src/delivery-sources.mjs:<module>:selectPostgresCorrectionHistory",
  "adapter-postgres/src/delivery-sources.mjs:appendHistory:decodePostgresCorrectionHistory",
  "adapter-postgres/src/document-card-visibility.mjs:primeSources:decodePostgresCorrectionHistory",
  "adapter-postgres/src/document-card-visibility.mjs:primeSources:selectPostgresCorrectionHistory",
  "adapter-postgres/src/raw-corrections.mjs:forAddresses:readPostgresCorrectionHistory",
  "adapter-postgres/src/raw-corrections.mjs:readPostgresCorrectionHistory:decodePostgresCorrectionHistory",
  "adapter-postgres/src/raw-purge.mjs:scanRawText:selectPostgresCorrectionHistory",
  "adapter-postgres/src/raw-read.mjs:visiblePostgresRawCorrections:readPostgresCorrectionHistory",
  "adapter-postgres/src/raw-visibility.mjs:visibleBatch:readPostgresCorrectionHistory",
  "adapter-postgres/src/receipt-source.mjs:flush:selectPostgresCorrectionHistory",
  "adapter-postgres/src/receipt-source.mjs:visible:decodePostgresCorrectionHistory",
  "core/src/service/raw-correction-reads.mjs:countRawCorrections:countBySessions",
  "core/src/service/raw-correction-reads.mjs:countRawCorrections:exportPage",
  "core/src/service/raw-correction-reads.mjs:exportRawCorrections:exportPage",
  "core/src/service/reads.mjs:rank:exportPage",
];

function caller(definitions, index) {
  const declaration = definitions.findLast(match => match.index < index);
  return declaration?.slice(1).find(Boolean) ?? "<module>";
}

async function sourceFiles() {
  const names = await readdir(packages);
  const result = [];
  for (const name of names.filter(name => name === "core" || name.startsWith("adapter-"))) {
    const files = await readdir(new URL(name + "/src/", packages), { recursive: true, withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || !/\.[cm]?[jt]s$/u.test(file.name)) continue;
      const path = relative(fileURLToPath(packages), resolve(file.parentPath, file.name));
      result.push([path, await readFile(new URL(path, packages), "utf8")]);
    }
  }
  return result;
}

test("correction reads have an explicit list of callers that enforce Raw visibility", async () => {
  const actual = [];
  for (const [file, content] of await sourceFiles()) {
    const definitions = [...content.matchAll(functionStarts)];
    for (const match of content.matchAll(aliasedReads)) {
      actual.push(file + ":" + caller(definitions, match.index) + ":" + (match[1] ?? match[2]));
    }
    for (const match of content.matchAll(methodCalls)) {
      actual.push(file + ":" + caller(definitions, match.index) + ":" + (match[1] ?? match[2]));
    }
    for (const match of content.matchAll(storageLoaders)) {
      if (/function $/u.test(content.slice(0, match.index))) continue;
      actual.push(file + ":" + caller(definitions, match.index) + ":" + match[1]);
    }
  }
  assert.deepEqual(actual.sort(), allowed.slice().sort());
});

test("direct correction-table SQL stays in the correction store and Raw search", async () => {
  const actual = [];
  for (const [file, content] of await sourceFiles()) {
    if (file.startsWith("adapter-") && /\bcore_raw_(?:corrections|applied_text)\b/iu.test(content)) actual.push(file);
  }
  assert.deepEqual(actual.sort(), ["adapter-postgres/src/raw-corrections.mjs", "adapter-postgres/src/raw-read.mjs"]);
});
