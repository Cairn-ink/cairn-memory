# What a person reads in a Windows terminal: opens a shell, sets the code page, types the command. screens.py <packed installer.tgz> <label>
import os, re, sys, threading, time
import winpty
tgz, label = sys.argv[1:3]
sys.stdout.reconfigure(encoding='utf-8')
REPLIES = [('\x1b[6n', '\x1b[1;1R'), ('\x1b[c', '\x1b[?62;22c')]
def shell(name, argv, join, pages):
    screen, lock = [], threading.Lock()
    p = winpty.PtyProcess.spawn(argv, dimensions=(50, 200), env=dict(os.environ), cwd=os.path.expanduser('~'))
    def reader():
        while True:
            try: text = p.read(4096)
            except (OSError, EOFError): return
            if not text: time.sleep(.02); continue
            with lock: screen.append(text)
            for ask, answer in REPLIES:
                if ask in text:
                    try: p.write(answer)
                    except (OSError, EOFError): return
    threading.Thread(target=reader, daemon=True).start()
    def seen():
        with lock: text = ''.join(screen)
        text = re.sub(r'\x1b\[\d*(?:;\d*)?H', '\n', text)
        return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[=>]', '', text).replace('\r', '')
    number = 0
    def command(text, seconds=240):
        nonlocal number
        number += 1; start = len(seen()); p.write(join(text, number) + '\r'); limit = time.time() + seconds
        while time.time() < limit and p.isalive():
            if f'READY{number}END' in seen()[start:]: break
            time.sleep(.3)
        else: print(f'SCREEN {label} {name}: no end for {text[:40]}')
        time.sleep(.5); return seen()[start:]
    time.sleep(8)
    run = f'npx --yes --package "{tgz}" cairn-memory '
    command(run + '--help')  # the first time npx unpacks it
    for page in pages:
        command(page)
        for what, args, right in (('status zh', 'status --lang zh', '記憶'), ('status en', 'status --lang en', 'memory'), ('setup zh', 'setup --cloud --endpoint http://127.0.0.1:9 --no-browser --client codex --lang zh', '記憶')):
            text = command(run + args); body = text.split('\n', 1)[-1] if '\n' in text else text
            signs = [sign for sign in '✓✗…·' if sign in body]; odd = len(re.findall(r'[\u2500-\u259f\u0370-\u03ff\ue000-\uf8ff\ufffd]', body))
            print(f'SCREEN {label} | {name} | {page} | {what} | {"right" if right in body and not odd else "WRONG"} | signs {"".join(signs)} | odd {odd} | {re.sub(chr(92) + "s+", " ", body)[-420:]}', flush=True)
    p.terminate(force=True)
power = lambda text, n: f'{text}; echo ("READY{n}"+"END")'
utf8 = '[Console]::OutputEncoding = [Text.Encoding]::UTF8'
shell('PowerShell 5.1', ['powershell.exe', '-NoLogo', '-NoProfile'], power, ['[Console]::OutputEncoding', utf8])
shell('PowerShell 7', ['pwsh.exe', '-NoLogo', '-NoProfile'], power, ['[Console]::OutputEncoding', utf8])
shell('cmd', ['cmd.exe'], lambda text, n: f'{text} & echo READY{n}^END', ['chcp 65001'])
os._exit(0)
