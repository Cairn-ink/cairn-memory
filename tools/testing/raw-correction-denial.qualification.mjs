// Run with Node <this file> base-root head-root memory|sqlite|postgres [pairs] [turns].
// Both roots must contain the new fixtures. Only production modules vary.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, StatementSync } from "node:sqlite";

const [base, head, adapter, pairs = "20", size] = process.argv.slice(2);
assert.ok(["memory", "sqlite", "postgres"].includes(adapter));
let sample;
const now = () => performance.now();
const cleanup = [];
const probe = globalThis.correctionProbe = {
  stamp(key) { if (sample) sample[key] = now(); },
  scan(text) {
    if (!sample) return;
    sample.versions++;
    sample.bytes += Buffer.byteLength(text);
  },
  denied() { if (sample) sample.denials++; },
};
const hooks = registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.includes("/packages/") || !url.endsWith(".mjs")) return result;
  let code = result.source.toString();
  const stamp = key => 'globalThis.correctionProbe.stamp("' + key + '");';
  if (url.endsWith("/adapter-memory/src/unit-of-work.mjs")) {
    code = code.replace("if (pauseLock) releasePause", stamp("start") + "if (pauseLock) releasePause")
      .replace("if (!readOnly) releaseWrite", stamp("pause") + "if (!readOnly) releaseWrite")
      .replace("let state = current.committed;", stamp("owner") + "let state = current.committed;")
      .replace("releaseWrite?.();", "if (releaseWrite) " + stamp("end") + "releaseWrite?.();");
  }
  if (url.endsWith("/adapter-memory/src/receipt-read-safety.mjs")) {
    code = code.replace("state.forgottenSources.add(key);", "$& globalThis.correctionProbe.denied();");
  }
  if (/adapter-(?:memory|postgres)\/src\/raw(?:-purge)?\.mjs$/u.test(url)) {
    code = code.replaceAll(/for \(const version of rawTextVersions\([^)]*\)\) \{/gu,
      "$& globalThis.correctionProbe.scan(version.content);");
  }
  if (url.endsWith("/adapter-sqlite/src/raw-purge.mjs")) {
    code = code.replace("const archived = decodeRawRow(row);", "$& globalThis.correctionProbe.scan(archived.message.content);")
      .replace("const decoded = decodeRawRow(row);", "$& globalThis.correctionProbe.scan(decoded.message.content);")
      .replace("const inserted = Number(insert.run(...keys, fingerprint).changes) > 0;",
        "$& if (inserted && forget) globalThis.correctionProbe.denied();");
  }
  if (url.endsWith("/core/src/raw-corrections/storage.mjs")) {
    code = code.replace("const result = await verdict?.(", "globalThis.correctionProbe.scan(content); const result = await verdict?.(");
  }
  return { ...result, source: code };
} });
const sign = crypto.subtle.sign;
crypto.subtle.sign = function (...args) {
  if (sample) sample.signatures++;
  return sign.apply(this, args);
};
for (const [proto, methods] of [[DatabaseSync.prototype, ["exec"]], [StatementSync.prototype, ["get", "all", "iterate", "run"]]]) {
  for (const name of methods) {
    const original = proto[name];
    proto[name] = function (...args) {
      if (sample) sample.sql++;
      if (name === "exec" && args[0] === "BEGIN IMMEDIATE") probe.stamp("start");
      const result = original.apply(this, args);
      if (name === "exec" && args[0] === "BEGIN IMMEDIATE") probe.stamp("owner");
      if (name === "exec" && args[0] === "COMMIT" && sample?.owner) probe.stamp("end");
      if (sample && name === "run") sample.written += Number(result.changes);
      return result;
    };
  }
}

async function postgres(root) {
  const { migrationDatabase } = await root("adapter-postgres/test/migration-database.mjs");
  const db = await migrationDatabase({ after: fn => cleanup.push(fn) });
  const { rows: [info] } = await db.pool.query(`SELECT current_setting('server_version_num') AS version,
    EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_kcache') AS kcache`);
  assert.equal(Math.floor(Number(info.version) / 10000), 17);
  console.log(JSON.stringify({ server: info }));
  const source = { async connect() {
    const client = await db.source.connect();
    return { ...client, async query(sql, values) {
      if (sample) sample.sql++;
      // capture-lock also references the pause key while inspecting held locks.
      const pauseLock = sql.startsWith("SELECT pg_advisory_xact_lock(hashtextextended('cairn:memory-pause:");
      if (pauseLock) probe.stamp("start");
      const result = await client.query(sql, values);
      if (sample) {
        if (pauseLock) probe.stamp("pause");
        if (sql.startsWith("SELECT pg_advisory_xact_lock(hashtext('w3:'")) probe.stamp("owner");
        if (sql === "COMMIT" && sample.owner) probe.stamp("end");
        if (/INSERT INTO public.core_forgotten_sources/u.test(sql)) sample.denials += result.rowCount;
        if (["INSERT", "UPDATE", "DELETE"].includes(result.command)) sample.written += result.rowCount;
      }
      return result;
    } };
  } };
  return { ...db, source };
}

async function measure(operation, fn) {
  const metrics = { operation, sql: 0, signatures: 0, versions: 0, bytes: 0, denials: 0, written: 0 };
  const cpu = process.cpuUsage();
  const start = now();
  sample = metrics;
  try { await fn(); } finally { sample = undefined; }
  const total = now() - start;
  const { user, system } = process.cpuUsage(cpu);
  const { start: waitStart, pause, owner, end, ...counts } = metrics;
  assert.ok(end >= owner && owner >= waitStart, "missing lock probes " + JSON.stringify(metrics));
  return { ...counts, total, wait: owner - waitStart, hold: end - owner,
    pauseHold: pause === undefined ? null : end - pause, pauseWait: pause === undefined ? null : pause - waitStart,
    ownerWait: owner - (pause ?? waitStart), user: user / 1000, system: system / 1000 };
}

const roots = [base, head].map(dir => path => import(pathToFileURL(resolve(dir, "packages", path)).href));
const session = { client: "capture", sessionId: "cost" };
const original = "Barges transport grain along the canal.";
const miss = "Maple leaves turn orange in October.";
async function run(db, root, n, density) {
  const scope = { owner: randomUUID(), namespace: null };
  const { f1, serviceFor, remember, sha, member, now } = await import(
    pathToFileURL(resolve(root === roots[0] ? base : head, "packages/adapter-memory/test/raw-correction-denial.test.mjs")).href + "?shared");
  let storage, close;
  if (adapter === "postgres") {
    const { open } = await import(pathToFileURL(resolve(root === roots[0] ? base : head,
      "packages/adapter-postgres/test/raw-correction-denial-postgres.test.mjs")).href + "?shared");
    ({ storage } = await open(db, scope, "full"));
  } else if (adapter === "memory") {
    const { createMemoryAdapter } = await root("adapter-memory/src/index.mjs");
    storage = createMemoryAdapter({ now: () => now, capabilities: { rawArchive: true, rawCorrections: true } });
  } else {
    const { fixture } = await root("adapter-sqlite/test/storage-fixtures.mjs");
    ({ adapter: storage, close } = await fixture());
  }
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  try {
    const forget = await remember(serviceFor(storage), scope);
    const rows = Array.from({ length: n }, (_, i) => ({ id: "cost-" + i, role: "user",
      content: i === n - 1 ? f1 : original, occurredAtMs: now + i }));
    const edited = density * n / 100;
    const make = async (index, text) => {
      const address = { ...session, messageId: rows[index].id };
      const { root } = await storage.uow.run(scope.owner, { readOnly: true },
        tx => storage.rawCorrections.component(tx, scope, address));
      return member(root, original, text);
    };
    const save = members => write(async tx => {
      const result = await storage.rawCorrections.write(tx, scope, { groupId: randomUUID(), members });
      assert.equal(result.status, "written");
    });
    await write(async tx => {
      for (let i = 0; i < n; i += 100) {
        const key = { scope, ...session, eventId: "batch-" + i, payloadDigest: sha(String(i)) };
        assert.equal((await storage.raw.archive(tx, key, rows.slice(i, i + 100))).archived, 100);
      }
    });
    if (edited) {
      const batch = [];
      // A genuine component supplies the address, digest and lineage MACs for each write.
      await storage.uow.run(scope.owner, { readOnly: true }, async tx => {
        for (let i = 0; i < edited; i++) {
          const { root } = await storage.rawCorrections.component(tx, scope, { ...session, messageId: rows[i].id });
          batch.push(member(root, original, i < 2 ? f1 : miss));
        }
      });
      await save(batch);
      await save([member(batch[1], original, miss, 1, batch[1].step.correctionId)]);
    }
    // Every pair shares one scratch database, so a table that just received rows would
    // otherwise be planned from stale statistics. Refresh them outside the measured window.
    if (db) await db.pool.query("ANALYZE");
    const result = [await measure("forget", forget)];
    assert.equal(result[0].denials, edited ? 3 : 1);
    if (adapter === "sqlite") {
      const { requireCapability } = await root("core/src/capabilities.mjs");
      result.push(await measure("refused", () => write(async () => {
        assert.throws(() => requireCapability(storage.capabilities, "rawCorrections"), { code: "capability_unavailable" });
      })));
    } else {
      const group = [await make(n - 4, miss), await make(n - 3, f1), await make(n - 2, f1)];
      result.push(await measure("correction", () => save(group)));
      assert.equal(result[1].denials, root === roots[0] ? 0 : 2);
      const amend = member(group[2], original, miss, 1, group[2].step.correctionId);
      result.push(await measure("amend", () => save([amend])));
    }
    return result;
  } finally { await close?.(); }
}

try {
  const db = adapter === "postgres" ? await postgres(roots[1]) : null;
  for (const n of size ? [Number(size)] : [1000, 4000]) {
    for (const density of adapter === "sqlite" ? [0] : [0, 10]) {
      for (let i = -1; i < Number(pairs); i++) {
        for (const index of i % 2 ? [0, 1] : [1, 0]) {
          const results = await run(db, roots[index], n, density);
          console.log(JSON.stringify({ adapter, n, density, i, revision: index ? "head" : "base", results }));
        }
      }
    }
  }
} finally {
  hooks.deregister();
  for (const fn of cleanup.reverse()) await fn();
}
