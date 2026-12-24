// Where the time of one hook goes on Windows. Every part 20 times, one after the other; prints the middle, the 95 % and the longest.
// Usage: node parts-time.mjs <packages/setup/runtime of the built package>
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const system = process.env.SystemRoot, system32 = join(system, 'System32'), five = join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), seven = join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe');
const { detectWindowsHost } = await import(pathToFileURL(join(process.argv[2], 'integrations/codex/running-host-windows.mjs')).href);
const TIMES = 20, clean = { SystemRoot: system }, plain = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'];
const ps = (file, script, env = clean) => { const { status, stdout, stderr } = spawnSync(file, [...plain, script], { cwd: system32, env, windowsHide: true, encoding: 'utf8' }); if (status !== 0) throw new Error('exit ' + status + ' ' + String(stderr).slice(0, 400)); return stdout; };
async function measure(name, work) {
  const all = []; let last;
  try { await work(); for (let i = 0; i < TIMES; i += 1) { const began = performance.now(); last = await work(); all.push(performance.now() - began); } }
  catch (error) { return console.log(`PART ${name}: not possible, ${String(error.message).replace(/\s+/gu, ' ').slice(0, 300)}`); }
  all.sort((a, b) => a - b); const at = share => Math.round(all[Math.min(TIMES - 1, Math.ceil(TIMES * share) - 1)]);
  console.log(`PART ${name}: ${TIMES} times, middle ${at(.5)} ms, 95 % within ${at(.95)} ms, longest ${at(1)} ms${typeof last === 'string' && last ? ' | ' + last.trim().replace(/\s+/gu, ' ').slice(0, 120) : ''}`);
}
const HEAD = "$ErrorActionPreference='Stop';$PSModuleAutoLoadingPreference='None';$get={param($what,$where) ([wmisearcher]::new('select ProcessId,'+$what+' from Win32_Process'+$where)).Get()};";
const all = HEAD + "$n=0;foreach($x in (& $get 'ParentProcessId,Name,ExecutablePath,CreationDate' '')){$n++};[Console]::Out.Write($n)";
const up = HEAD + `$p=${process.pid};$n=0;$last=-1;while($n -lt 32 -and $p -ne $last){$last=$p;foreach($x in (& $get 'ParentProcessId,Name,ExecutablePath,CreationDate' (' where ProcessId='+$p))){$p=[int]$x.ParentProcessId;$n++}};[Console]::Out.Write($n)`;
const net = "[Diagnostics.Process]::GetCurrentProcess().Id | Out-Null; $n=0;foreach($x in [Diagnostics.Process]::GetProcesses()){$n++};[Console]::Out.Write($n)";
const hook = join(process.env.RUNNER_TEMP, 'nothing.mjs'); writeFileSync(hook, '');
await measure('node that does nothing', () => { spawnSync(process.execPath, [hook], { windowsHide: true }); });
await measure('PowerShell 5.1 that does nothing', () => ps(five, 'exit 0'));
await measure('PowerShell 7 that does nothing', () => ps(seven, 'exit 0', process.env));
await measure('the look for Codex as it is now', async () => String(await detectWindowsHost({ identity: async () => 'x' })));
await measure('5.1, first use of WMI, one program', () => ps(five, HEAD + "foreach($x in (& $get 'ParentProcessId' ' where ProcessId=4')){};[Console]::Out.Write(1)"));
await measure('5.1, all programs in one question', () => ps(five, all));
await measure('5.1, only the parents, one question each', () => ps(five, up));
await measure('5.1, all programs without WMI', () => ps(five, net));
await measure('7, all programs in one question', () => ps(seven, all, process.env));
await measure('7, only the parents, one question each', () => ps(seven, up, process.env));
