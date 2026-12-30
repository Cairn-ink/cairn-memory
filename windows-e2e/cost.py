# What the text of the hook's command costs by itself: the same small node program behind each form, one after the other, on one machine.
import json, os, statistics, subprocess, sys, tempfile, time
node = sys.argv[1]; folder = tempfile.mkdtemp(prefix='cost ', dir=os.environ['RUNNER_TEMP']); system32 = os.path.join(os.environ['SystemRoot'], 'System32')
entry = os.path.join(folder, 'entry.mjs'); open(entry, 'w').write("process.stdout.write('{}');"); config = os.path.join(folder, 'installation.json')
q = lambda text: "'" + text.replace("'", "''") + "'"
clear = ''.join('$env:NODE_%s=$null; ' % name for name in ('OPTIONS', 'PATH', 'EXTRA_CA_CERTS', 'TLS_REJECT_UNAUTHORIZED', 'USE_ENV_PROXY'))
start = "$i=[Diagnostics.ProcessStartInfo]::new();$i.UseShellExecute=$true;$i.WindowStyle='Hidden';$i.FileName=$n;$q=[string][char]34;$i.Arguments=$q+$m+$q+' '+$q+$c+$q+' '+$e+' '+$b;[void][Diagnostics.Process]::Start($i)"
head = clear + '$n=' + q(node) + ';$m=' + q(entry) + ';$c=' + q(config) + ';'
exists = "[IO.File]::Exists([IO.Path]::GetDirectoryName($c)+'\\background\\'+$b+'.'+$e)"
forms = {
  'A before': clear + '& ' + ' '.join(map(q, (node, entry, config, 'Stop'))) + ' 2>$null; exit 0',
  'B now': head + "$b=[guid]::NewGuid().ToString();& $n $m $c Stop $b 2>$null;foreach($e in 'worker','qualify'){try{if(" + exists + "){" + start + "}}catch{}};exit 0",
  'C asks the exit code': head + "$b=[guid]::NewGuid().ToString();& $n $m $c Stop $b 2>$null;if($LASTEXITCODE -gt 6){foreach($e in 'worker','qualify'){try{if(" + exists + "){" + start + "}}catch{}}};exit 0",
  'D exit code, number of the shell': head + "$b=$PID;& $n $m $c Stop $b 2>$null;if($LASTEXITCODE -gt 6){foreach($e in 'worker','qualify'){try{if(" + exists + "){" + start + "}}catch{}}};exit 0",
}
for version, shell in (('5', os.path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')), ('7', os.path.join(os.environ['ProgramFiles'], 'PowerShell', '7', 'pwsh.exe'))):
    times = {name: [] for name in forms}
    for turn in range(26):
        names = list(forms); names = names[turn % 4:] + names[:turn % 4]
        for name in names:
            began = time.perf_counter(); done = subprocess.run([shell, '-NoProfile', '-Command', forms[name]], input=b'{}', capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW); took = (time.perf_counter() - began) * 1000
            assert done.returncode == 0 and done.stdout == b'{}', (name, done)
            if turn > 1: times[name].append(took)
    for name, all_ in times.items(): print('COST PowerShell %s | %s | middle %d ms, fastest %d, slowest %d' % (version, name, statistics.median(all_), min(all_), max(all_)), flush=True)
