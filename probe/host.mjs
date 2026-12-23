// A Codex command hook: runs the new check for the running Codex and records what ps and lsof print for its own parents. Everything here is synthetic.
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { detectDarwinHost } from '../code/running-host-darwin.mjs';
const started = performance.now(), [out, event] = process.argv.slice(2), root = process.env.PROBE_ROOT ?? '\0';
const tidy = value => String(value).replaceAll(root, '$ROOT').replaceAll(process.env.HOME ?? '\0', '$HOME');
let input = {}; try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* recorded below as no input */ }
const facts = { event, nodeMs: Math.round(started), inputMs: Math.round(performance.now()), checks: [] };
const identity = async path => { const s = await stat(path, { bigint: true }); if (!s.isFile() || (s.mode & 0o022n)) throw new Error('unsafe'); return createHash('sha256').update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join()).digest('hex'); };
for (let i = 0; i < 3; i++) { const t = performance.now(), host = await detectDarwinHost({ pid: process.ppid, identity }); facts.checks.push({ ms: Math.round(performance.now() - t), host: host && { ...host, identity: host.identity.slice(0, 8), binaryPath: tidy(host.binaryPath) } }); }
const run = (name, file, args) => { const t = performance.now(), r = spawnSync(file, args, { encoding: 'utf8', timeout: 20000, env: { LC_ALL: 'C' }, cwd: '/' }); facts[name] = { ms: Math.round((performance.now() - t) * 10) / 10, status: r.status, error: r.error?.code, stderr: r.stderr?.slice(0, 200) }; return r.stdout ?? ''; };
const table = run('table', '/bin/ps', ['-A', '-o', 'pid=,ppid=,lstart=']), parents = new Map(table.split('\n').map(l => l.trim().split(/\s+/).slice(0, 2).map(Number)).filter(r => r.length === 2)), chain = [];
for (let p = process.ppid; p > 1 && chain.length < 24; p = parents.get(p) ?? 0) chain.push(p);
facts.table.rows = parents.size; facts.table.sample = table.split('\n').slice(0, 2);
facts.names = run('namesRun', '/bin/ps', ['-ww', '-o', 'pid=,lstart=,comm=', '-p', chain.join(',')]).split('\n').filter(Boolean).map(tidy);
const codex = chain.filter(p => facts.names.some(l => new RegExp(`^\\s*${p}\\s`).test(l) && /codex/.test(basename(l))));
if (codex.length) {
  facts.args = run('argsRun', '/bin/ps', ['-ww', '-o', 'pid=,lstart=,args=', '-p', codex.join(',')]).split('\n').filter(Boolean).map(tidy);
  for (const [name, flags] of [['files', ['-b', '-w', '-n', '-P']], ['filesPlain', ['-n', '-P']]]) facts[name] = run(name + 'Run', '/usr/sbin/lsof', [...flags, '-a', '-p', String(codex[0]), '-d', 'txt', '-F', 'fDin']).split('\n').slice(0, 12).map(tidy);
}
const file = input.transcript_path;
if (file) try { const s = statSync(file), line = readFileSync(file, 'utf8').split('\n')[0], meta = JSON.parse(line).payload; facts.conversation = { mode: (s.mode & 0o777).toString(8), source: meta.source, originator: meta.originator, version: meta.cli_version }; } catch (error) { facts.conversation = { error: error.code ?? error.message }; }
facts.doneMs = Math.round(performance.now()); appendFileSync(out, JSON.stringify(facts) + '\n');
