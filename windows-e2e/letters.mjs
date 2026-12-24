// Codex on Windows starts a hook through PowerShell. Does what the hook writes arrive as it was, whatever the code page of the computer?
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const folder = process.env.RUNNER_TEMP, system32 = join(process.env.SystemRoot, 'System32'), said = JSON.stringify({ text: '喝咖啡不加糖，早上七點起床「提醒」— café 🍊 許功蓋' });
const escaped = said.replace(/[\u0080-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
const shells = { 'PowerShell 5.1': join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), 'PowerShell 7': join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe') };
for (const [form, text] of [['as it is', said], ['plain letters only', escaped]]) {
  const hook = join(folder, 'hook.mjs'); writeFileSync(hook, `import { write } from 'node:fs'; write(1, Buffer.from(${JSON.stringify(text)}), () => process.exit(0));`);
  for (const [name, shell] of Object.entries(shells)) for (const page of ['437', '950', '932', '65001']) {
    const file = join(folder, 'start.cmd');
    // As setup writes the command, and the same without the last part, to see what makes the difference.
    for (const [kind, end] of [['with the exit', ' 2>$null; exit 0'], ['control: PowerShell handles the text', ' | ForEach-Object { $_ }; [Console]::Error.Write([Console]::OutputEncoding.CodePage)']]) {
      writeFileSync(file, `@chcp ${page} >nul\r\n@"${shell}" -NoProfile -Command "& '${process.execPath}' '${hook}'${end}"\r\n`);
      const { stdout, stderr, status } = spawnSync(join(system32, 'cmd.exe'), ['/d', '/c', file], { windowsHide: true });
      let read; try { read = JSON.parse(stdout.toString('utf8')).text; } catch { read = 'no JSON'; }
      console.log(`LETTERS ${form} | ${name} | page ${page} | ${kind} | exit ${status} ${String(stderr).trim().slice(0, 40)} | ${read === JSON.parse(said).text ? 'right' : 'WRONG ' + stdout.length + ' bytes of ' + Buffer.byteLength(text) + ' ' + JSON.stringify(read).slice(0, 90)}`);
    }
  }
}
