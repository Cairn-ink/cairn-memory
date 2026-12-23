// Records what a Codex command hook sees on this system: its parents, how long finding them takes, and the state of the transcript file. No text is recorded.
import { appendFileSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const started = performance.now(), [out, event] = process.argv.slice(2), facts = { event, platform: process.platform, arch: process.arch, node: process.version, shell: process.env.SHELL, comspec: process.env.COMSPEC };
if (event === 'late') { await new Promise(done => setTimeout(done, 3000)); appendFileSync(out, JSON.stringify({ event, alive: true, parent: process.ppid }) + '\n'); process.exit(0); }
const timed = (name, work) => { const t = performance.now(); let value; try { value = work(); } catch (error) { value = { error: error.code ?? error.message }; } facts[name] = { ms: Math.round((performance.now() - t) * 10) / 10, ...(value && typeof value === 'object' ? value : { value }) }; return value; };
const run = (file, args) => { const r = spawnSync(file, args, { encoding: 'utf8', timeout: 20000, windowsHide: true }); return { status: r.status, error: r.error?.code, text: r.stdout ?? '' }; };
const tidy = value => String(value).replaceAll(process.env.PROBE_ROOT ?? '\0', '$ROOT').slice(0, 260);
facts.nodeStartMs = Math.round(started);
let input = {}; try { input = JSON.parse(readFileSync(0, 'utf8')); } catch (error) { facts.inputError = error.code ?? error.message; }
facts.inputReadAtMs = Math.round(performance.now()); facts.inputKeys = Object.keys(input).sort();
if (process.platform === 'linux') timed('chain', () => { let pid = process.ppid; const rows = [];
  for (let i = 0; i < 12 && pid > 1; i++) { const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); rows.push([tidy(args[0]), args.slice(1, 6).map(tidy)]); const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); pid = Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[1]); } return { rows }; });
if (process.platform === 'darwin') {
  timed('chain', () => { let pid = process.ppid; const rows = []; for (let i = 0; i < 12 && pid > 1; i++) { const r = run('/bin/ps', ['-ww', '-o', 'ppid=,comm=', '-p', String(pid)]).text.trim(); const m = /^(\d+)\s+(.*)$/su.exec(r); if (!m) break; rows.push([pid, tidy(m[2])]); pid = Number(m[1]); } return { rows }; });
  timed('table', () => { const r = run('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,comm=']); const map = new Map(r.text.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(l)).filter(Boolean).map(m => [Number(m[1]), [Number(m[2]), m[3]]])); let pid = process.ppid; const rows = []; for (let i = 0; i < 12 && pid > 1 && map.has(pid); i++) { rows.push([pid, tidy(map.get(pid)[1])]); pid = map.get(pid)[0]; } return { processes: map.size, rows }; });
  const codex = (facts.table.rows ?? []).filter(([, path]) => basename(path) === 'codex' || /codex/iu.test(basename(path)));
  facts.codexFound = codex.length;
  if (codex.length) {
    timed('args', () => ({ text: tidy(run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(codex[0][0])]).text.trim()) }));
    timed('lsof', () => { const r = run('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', String(codex[0][0]), '-d', 'txt', '-F', 'fDin']); return { status: r.status, first: r.text.split('\n').slice(0, 6).map(tidy) }; });
    timed('stat', () => { const s = statSync(codex[0][1], { bigint: true }); return { dev: '0x' + s.dev.toString(16), ino: String(s.ino), mode: (Number(s.mode) & 0o777).toString(8) }; });
  }
}
if (process.platform === 'win32') {
  const script = (class_) => `$p=${process.ppid};$r=@();for($i=0;$i -lt 12 -and $p -gt 4;$i++){$x=${class_} -Filter "ProcessId=$p" -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine -ErrorAction SilentlyContinue;if(-not $x){break};$r+=[pscustomobject]@{id=$x.ProcessId;exe=$x.ExecutablePath;line=$x.CommandLine};$p=$x.ParentProcessId};ConvertTo-Json -Compress @($r)`;
  const read = text => { const v = JSON.parse(text || '[]'); return { rows: (Array.isArray(v) ? v : [v]).map(x => [x.id, tidy(x.exe), tidy(x.line)]) }; };
  timed('powershell', () => read(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script('Get-CimInstance Win32_Process')]).text));
  timed('powershellAgain', () => read(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script('Get-CimInstance Win32_Process')]).text));
  timed('pwsh', () => read(run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', script('Get-CimInstance Win32_Process')]).text));
  timed('tasklist', () => ({ status: run('tasklist.exe', ['/fi', `PID eq ${process.ppid}`, '/fo', 'csv', '/nh']).status }));
  timed('wmic', () => { const r = run('wmic.exe', ['process', 'where', `ProcessId=${process.ppid}`, 'get', 'ParentProcessId,ExecutablePath', '/format:csv']); return { status: r.status, error: r.error }; });
}
timed('transcript', () => { const file = input.transcript_path; if (!file) return { given: false }; const seen = { given: true, exists: existsSync(file), tail: tidy(file) }; if (!seen.exists) return seen;
  const s = statSync(file, { bigint: true }); Object.assign(seen, { size: String(s.size), ino: String(s.ino), dev: String(s.dev), nlink: String(s.nlink), mode: (Number(s.mode) & 0o777).toString(8) });
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)), head = Buffer.alloc(65536), n = readSync(fd, head, 0, head.length, 0); closeSync(fd); const line = head.subarray(0, n).toString('utf8').split('\n')[0];
  try { const meta = JSON.parse(line).payload; Object.assign(seen, { version: meta.cli_version, source: meta.source, originator: meta.originator, headerKeys: Object.keys(meta).sort() }); } catch { seen.header = 'unreadable'; } return seen; });
facts.lines = undefined;
if (event === 'Stop') { const child = spawn(process.execPath, [fileURLToPath(import.meta.url), out, 'late'], { detached: true, stdio: 'ignore', windowsHide: true }); child.unref(); }
facts.doneAtMs = Math.round(performance.now()); appendFileSync(out, JSON.stringify(facts) + '\n');
