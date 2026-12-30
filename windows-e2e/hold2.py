# Like hold.mjs, but the hook's shell is started the way Codex does it: three plain pipes, nothing else. Which start lets the hook end?
import json, os, subprocess, sys, tempfile, threading, time
node = sys.argv[1]; folder = tempfile.mkdtemp(prefix="hold 王 O'Brien ", dir=os.environ['RUNNER_TEMP']); system32 = os.path.join(os.environ['SystemRoot'], 'System32')
def write(name, text):
    path = os.path.join(folder, name); open(path, 'w', encoding='utf8').write(text); return path
mark = os.path.join(folder, 'mark.txt')
later = write('later.mjs', "import { appendFileSync } from 'node:fs'; appendFileSync(%s, 'began '); setTimeout(() => { appendFileSync(%s, 'ended '); process.exit(0); }, 6000);" % (json.dumps(mark), json.dumps(mark)))
read = "let input = ''; for await (const part of process.stdin.setEncoding('utf8')) input += part;"
spawns = write('spawns.mjs', "import { spawn } from 'node:child_process';" + read + "const child = spawn(process.execPath, [%s], { detached: true, windowsHide: true, stdio: 'ignore' }); child.once('spawn', () => { child.unref(); process.stdout.write(input, () => process.exit(0)); });" % json.dumps(later))
asks = write('asks.mjs', read + "process.stdout.write(input, () => process.exit(7));")
q = lambda text: "'" + text.replace("'", "''") + "'"
def own(script, after=''):
    return "$env:NODE_OPTIONS=$null;try{$q=[string][char]34;$i=[Diagnostics.ProcessStartInfo]::new();$i.UseShellExecute=$false;$i.FileName=" + q(node) + ";$i.Arguments=$q+" + q(script) + "+$q;$p=[Diagnostics.Process]::Start($i);$p.WaitForExit();" + after + "}catch{}; exit 0"
shell_starts = "if($p.ExitCode -eq 7){$i=[Diagnostics.ProcessStartInfo]::new();$i.UseShellExecute=$true;$i.WindowStyle='Hidden';$i.FileName=" + q(node) + ";$i.Arguments=$q+" + q(later) + "+$q;[void][Diagnostics.Process]::Start($i)}"
forms = {'control, no background program': own(asks), 'first form (&, 2>$null), node starts it': "& " + q(node) + " " + q(spawns) + " 2>$null; exit 0", 'errors not redirected, node starts it': "& " + q(node) + " " + q(spawns) + "; exit 0",
         'own start, node starts it': own(spawns), 'own start, the shell starts it at the end': own(asks, shell_starts), 'first form, the shell starts it at the end': "& " + q(node) + " " + q(asks) + " 2>$null; if($LASTEXITCODE -eq 7){try{$q=[string][char]34;" + shell_starts.split('{', 1)[1] + "catch{}}; exit 0"}
said = json.dumps({'word': '喝咖啡「提醒」', 'long': 'x' * 100000}, ensure_ascii=False).encode()
for version, shell in (('5', os.path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')), ('7', os.path.join(os.environ['ProgramFiles'], 'PowerShell', '7', 'pwsh.exe'))):
    for name, line in forms.items():
        times = []
        for _ in range(4):
            if os.path.exists(mark): os.remove(mark)
            began = time.perf_counter(); at = {}; since = lambda: round((time.perf_counter() - began) * 1000)
            child = subprocess.Popen([shell, '-NoProfile', '-Command', line + '\nif ($?) { exit 0 }\nexit 1'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
            got = {}
            def drain(key, stream): got[key] = stream.read(); at[key] = since()
            threads = [threading.Thread(target=drain, args=(key, stream)) for key, stream in (('output', child.stdout), ('errors', child.stderr))]
            for thread in threads: thread.start()
            child.stdin.write(said); child.stdin.close(); child.wait(); at['shell'] = since()
            for thread in threads: thread.join()
            time.sleep(max(0, 8 - (time.perf_counter() - began)))
            times.append([at['shell'], at['output'], at['errors'], 'whole' if got['output'] == said else 'BROKEN %d' % len(got['output']), open(mark).read().strip() if os.path.exists(mark) else '-', child.returncode, got['errors'].decode('utf8', 'replace')[:160]])
        print('HOLD2 PowerShell %s | %s | [shell, output, errors] ' % (version, name) + json.dumps(times), flush=True)
