import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src/", import.meta.url));

// Each exception identifies the statement by its opening SQL and a distinctive clause.
const allowlist = [
  { file: "undo-import.mjs", start: "WITH targets AS MATERIALIZED (",
    clause: "FROM core_forgotten_sources denied", reason: "Ruled literal: preserve denials for exact import keys." },
  { file: "undo-import.mjs", start: "WITH targets AS (SELECT session_id FROM unnest",
    clause: "r.session_id = target.session_id", reason: "Lineage: retain import ledger sessions by exact client." },
  { file: "reconcile-forgotten-sources.mjs", start: 'SELECT p.client, p."sessionId", p."messageId"',
    clause: "FROM public.core_forgotten_sources d", reason: "Identity: count exact storage keys for insertion." },
  { file: "review-forgotten-sources.mjs", start: 'SELECT r.id, d.client, d.session_id AS "sessionId"',
    clause: "LEFT JOIN raw_messages r", reason: "Identity: compare the turn at one exact storage key; a turn at an alias counts as missing." },
  { file: "review-forgotten-sources.mjs", start: "DELETE FROM core_forgotten_sources d",
    clause: "USING jsonb_to_recordset", reason: "Identity: remove the exact storage keys that were just compared." },
];

// Caller-requested client selection, not a tombstone match. Only this exact text is removed, so any other
// literal client predicate in the same statement is still reported.
const selections = [
  { file: "raw-read.mjs", text: "($2::text[] IS NULL OR r.client = ANY($2))" },
];

const readsTombstones = /\b(?:FROM|JOIN|USING)\s+(?:public\.)?"?core_forgotten_sources"?\b|\bforgotten_at"?\s+IS\s+NOT\s+NULL\b/i;
const column = String.raw`(?:\bclient\b|"client")`;
const qualified = String.raw`(?:\b\w+|"\w+")\s*\.\s*${column}`;
const scalar = String.raw`(?:\$\d+\b|${qualified}|ANY\s*\()`;
const literal = new RegExp(String.raw`${column}\s*(?:=\s*${scalar}|IN\s*\()|\$\d+\s*=\s*(?:${qualified}|${column})`, "i");
const tuple = String.raw`(?:\bROW\s*)?\((?:[^()]|\([^()]*\))*\)`;
const tupleEquality = new RegExp(String.raw`(${tuple})\s*=\s*(${tuple})`, "gi");

function literalClient(sql) {
  if (literal.test(sql)) return true;
  return [...sql.matchAll(tupleEquality)].some(([, left, right]) =>
    left.includes(",") && right.includes(",") && new RegExp(column, "i").test(left + right));
}

function sqlStatements(source) {
  // Look ahead so a SQL template inside another template's interpolation is also visited.
  const templates = /(?=`(\s*(?:SELECT\b|WITH\b|AND\b|WHERE\b|FROM\b|EXISTS\b|INSERT\b|UPDATE\b|DELETE\b|\$\{)[^`]+)`)/gi;
  const strings = /(["'])((?:SELECT|WITH|FROM|WHERE|UPDATE|INSERT|DELETE)\s+(?:\\.|(?!\1)[^\\\r\n])*)\1/gi;
  const fragments = new Map([...source.matchAll(/\bconst\s+(\w+)\s*=\s*(["'`])((?:(?!\2)[\s\S])*)\2/g)]
    .map(([, name, , sql]) => [name, sql]));
  const expand = (sql, seen = new Set()) => sql.replace(/\$\{(\w+)\}/g, (ref, name) => {
    const fragment = fragments.get(name);
    return fragment === undefined || seen.has(name) ? ref : expand(fragment, new Set([...seen, name]));
  });

  return [
    ...[...source.matchAll(templates)].map(match => [match.index, match[1]]),
    ...[...source.matchAll(strings)].map(match => [match.index, match[2]]),
  ].map(([offset, sql]) => ({ offset, original: sql.trim().replace(/\s+/g, " "), sql: expand(sql) }));
}

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() && path.endsWith(".mjs")) yield path;
  }
}

test("the tombstone guard detects literal client predicates", () => {
  for (const predicate of [
    "client = $2", "$2 = r.client", 't."client" = r.client', "t.client = ANY ($2::text[])",
    "t.client IN ('desktop', 'mcp')", "(t.user_id, t.client) = ($1, $2)",
    "ROW(t.user_id, t.client) = ROW(r.user_id, r.client)",
  ]) {
    assert.equal(literalClient(predicate), true, predicate);
  }
  assert.equal(literalClient("r.message_id = ANY($4::text[]) AND r.client = 'mcp'"), false);
  for (const source of [
    'const address = "client = $1"; query(`SELECT 1 WHERE ${address} AND forgotten_at IS NOT NULL`)',
    `query("SELECT 1 FROM core_forgotten_sources WHERE client IN ('desktop', 'mcp')")`,
  ]) {
    assert.ok(sqlStatements(source).some(({ sql }) => readsTombstones.test(sql) && literalClient(sql)), source);
  }
});

test("tombstone reads use alias-aware client matching unless explicitly allowed", async () => {
  // A changed or duplicated selection must turn this test red so the exemption is reviewed again.
  for (const { file, text } of selections) {
    const source = await readFile(join(src, file), "utf8");
    assert.equal(source.split(text).length - 1, 1, `${file} must contain the exempted selection exactly once`);
  }
  const violations = [];
  for await (const path of walk(src)) {
    const file = relative(src, path);
    const source = await readFile(path, "utf8");
    for (const { offset, original, sql: statement } of sqlStatements(source)) {
      const sql = selections.filter(entry => entry.file === file)
        .reduce((text, entry) => text.split(entry.text).join(""), statement);
      if (!readsTombstones.test(sql) || !literalClient(sql)) continue;
      if (allowlist.some(entry => entry.file === file && original.startsWith(entry.start) &&
          original.includes(entry.clause))) continue;
      const line = source.slice(0, offset).split("\n").length;
      violations.push(`${file}:${line} ${original}`);
    }
  }
  assert.deepEqual(violations.sort(), []);
});
