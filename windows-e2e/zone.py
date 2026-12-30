# Two questions about the way the hook's shell starts the background program: a node.exe that came from the internet, and windows that show up.
import ctypes, json, os, shutil, subprocess, sys, tempfile, threading, time, winreg
from ctypes import wintypes
node = sys.argv[1]; folder = tempfile.mkdtemp(prefix='zone ', dir=os.environ['RUNNER_TEMP']); system32 = os.path.join(os.environ['SystemRoot'], 'System32')
user32 = ctypes.WinDLL('user32', use_last_error=True); kernel32 = ctypes.WinDLL('kernel32', use_last_error=True); each = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
def windows():
    found = {}
    def one(hwnd, _):
        if user32.IsWindowVisible(hwnd):
            name, title, rect, pid = ctypes.create_unicode_buffer(200), ctypes.create_unicode_buffer(200), wintypes.RECT(), wintypes.DWORD()
            user32.GetClassNameW(hwnd, name, 200); user32.GetWindowTextW(hwnd, title, 200); user32.GetWindowRect(hwnd, ctypes.byref(rect)); user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            found[hwnd] = (name.value, title.value[:60], rect.right - rect.left, rect.bottom - rect.top, pid.value)
        return True
    user32.EnumWindows(each(one), 0); return found
marked = os.path.join(folder, 'downloaded node.exe'); shutil.copy(node, marked)
with open(marked + ':Zone.Identifier', 'w') as stream: stream.write('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.invalid/node.zip\r\n')
unsigned = os.path.join(folder, 'unsigned node.exe'); shutil.copy(node, unsigned)
with open(unsigned, 'ab') as stream: stream.write(b'0' * 16)
with open(unsigned + ':Zone.Identifier', 'w') as stream: stream.write('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.invalid/node.zip\r\n')
mark = os.path.join(folder, 'mark.txt'); later = os.path.join(folder, 'later.mjs')
open(later, 'w').write("import { appendFileSync } from 'node:fs'; appendFileSync(%s, 'began'); setTimeout(() => {}, 3000);" % json.dumps(mark))
q = lambda text: "'" + text.replace("'", "''") + "'"
def line(program, style='Hidden', before='', shell='true'):
    return before + "$q=[string][char]34;try{$i=[Diagnostics.ProcessStartInfo]::new();$i.UseShellExecute=$" + shell + ";$i.WindowStyle='" + style + "';$i.FileName=" + q(program) + ";$i.Arguments=$q+" + q(later) + "+$q;[void][Diagnostics.Process]::Start($i)}catch{'FAILED '+$_.Exception.GetType().Name};exit 0"
forms = {'plain node, hidden': line(node), 'downloaded node': line(marked), 'CONTROL downloaded node, signature broken': line(unsigned),
         'downloaded node, signature broken, no zone check for this start': line(unsigned, before="$env:SEE_MASK_NOZONECHECKS='1';")}
def kill(name): subprocess.run([os.path.join(system32, 'taskkill.exe'), '/F', '/IM', name], capture_output=True)
def measure(version, shell, name, text, terminal):
    if os.path.exists(mark): os.remove(mark)
    before = set(windows()); seen = {}; stop = threading.Event()
    def watch():
        while not stop.is_set():
            for hwnd, what in windows().items():
                if hwnd not in before and hwnd not in seen: seen[hwnd] = (round((time.perf_counter() - began) * 1000), *what[:4])
            time.sleep(.004)
    began = time.perf_counter(); watcher = threading.Thread(target=watch); watcher.start()
    child = subprocess.Popen([shell, '-NoProfile', '-Command', text], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW); child.stdin.close()
    try: child.wait(12); took = '%d ms' % ((time.perf_counter() - began) * 1000)
    except subprocess.TimeoutExpired: took = 'STILL WAITING after 12 s'
    if took.startswith('STILL'): print('ZONE   on the screen: ' + json.dumps([what[:4] for hwnd, what in windows().items() if hwnd not in before], ensure_ascii=False))
    time.sleep(1.5); ran = os.path.exists(mark); stop.set(); watcher.join()
    if child.poll() is None: child.kill()
    said = b'' if took.startswith('STILL') else child.stdout.read(200)
    print('ZONE PowerShell %s | terminal %s | %s | shell %s | program ran %s | windows %s | %s' % (version, terminal, name, took, ran, json.dumps(list(seen.values()), ensure_ascii=False), said.decode('utf8', 'replace').strip()), flush=True)
    kill('downloaded node.exe'); kill('unsigned node.exe'); time.sleep(2.5)
session = wintypes.DWORD(); kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(session))
print('ZONE machine: session %d, screen %d x %d, windows now %d, administrator %s' % (session.value, user32.GetSystemMetrics(0), user32.GetSystemMetrics(1), len(windows()), bool(ctypes.windll.shell32.IsUserAnAdmin())))
wt = subprocess.run([os.path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoProfile', '-Command', "(Get-AppxPackage -Name 'Microsoft.WindowsTerminal*').PackageFullName"], capture_output=True, text=True).stdout.strip(); print('ZONE Windows Terminal: ' + (wt or 'not there'))
def look(root, path, name):
    try:
        with winreg.OpenKey(root, path) as key: return winreg.QueryValueEx(key, name)[0]
    except OSError: return None
zones = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Zones\\3'
print('ZONE asks about programs from the internet (0 no, 1 yes): person %s, machine %s; SmartScreen %s' % (look(winreg.HKEY_CURRENT_USER, zones, '1806'), look(winreg.HKEY_LOCAL_MACHINE, zones, '1806'), look(winreg.HKEY_LOCAL_MACHINE, 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer', 'SmartScreenEnabled')))
# As on a person's computer.
with winreg.CreateKey(winreg.HKEY_CURRENT_USER, zones) as key: winreg.SetValueEx(key, '1806', 0, winreg.REG_DWORD, 1)
def terminal(on):
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, 'Console\\%%Startup') as key:
        for name, value in (('DelegationConsole', '{2EACA947-7F5F-4CFA-BA87-8F7FBEEFBE69}'), ('DelegationTerminal', '{E12CFF52-A866-4C77-9A90-F570A7AA2C6B}')):
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value if on else '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}')
shells = (('5', os.path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')), ('7', os.path.join(os.environ['ProgramFiles'], 'PowerShell', '7', 'pwsh.exe')))
for on in (False,):
    terminal(on)
    for version, shell in shells:
        for name, text in forms.items():
            if on and 'downloaded' in name and 'no zone check' not in name: continue
            for _ in range(2): measure(version, shell, name, text, 'Windows Terminal' if on else 'old console')
