# Runs Codex in a real terminal: waits for the first finished turn, asks a second question, waits again, then leaves. Usage: screen.py <facts file> <program> <args...>
import json, os, re, subprocess, sys, threading, time
out, argv = sys.argv[1], sys.argv[2:]
screen, lock = [], threading.Lock()
def stops():
    try: return sum(1 for l in open(out, encoding='utf8') if '"event":"Stop"' in l)
    except OSError: return 0
ANSWERS = [('\x1b[6n', '\x1b[1;1R'), ('\x1b[c', '\x1b[?62;22c'), ('\x1b[?u', '\x1b[?0u'), ('\x1b]10;?', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\'), ('\x1b]11;?', '\x1b]11;rgb:0000/0000/0000\x1b\\')]
if os.name == 'nt':
    import winpty
    p = winpty.PtyProcess.spawn(argv, dimensions=(40, 160), env=dict(os.environ), cwd=os.getcwd())
    write, read, alive = p.write, lambda: p.read(4096), p.isalive
    end = lambda: p.terminate(force=True)
else:
    import fcntl, pty, signal, struct, termios
    pid, fd = pty.fork()
    if pid == 0: os.execvpe(argv[0], argv, dict(os.environ))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
    write, read = lambda s: os.write(fd, s.encode()), lambda: os.read(fd, 4096).decode('utf8', 'replace')
    def alive():
        try: return os.waitpid(pid, os.WNOHANG)[0] == 0
        except ChildProcessError: return False
    end = lambda: os.kill(pid, signal.SIGKILL)
def reader():
    while True:
        try: text = read()
        except (OSError, EOFError): return
        if not text: time.sleep(.02); continue
        with lock: screen.append(text)
        for ask, answer in ANSWERS:
            if ask in text:
                try: write(answer)
                except OSError: return
threading.Thread(target=reader, daemon=True).start()
def wait(test, seconds):
    limit = time.time() + seconds
    while time.time() < limit:
        if test(): return True
        if not alive(): return False
        time.sleep(.2)
    return False
first = wait(lambda: stops() >= 1, 90); second = False
if first:
    time.sleep(1)
    if os.environ.get('PROBE_BETWEEN'): print('between: rc', subprocess.run(['/bin/bash', '-c', os.environ['PROBE_BETWEEN']]).returncode, flush=True)
    write('Synthetic question two.'); time.sleep(.6); write('\r'); second = wait(lambda: stops() >= 2, 60)
time.sleep(.5)
for _ in range(3):
    try: write('\x03')
    except OSError: break
    time.sleep(.7)
left = wait(lambda: not alive(), 15) or not alive()
if not left: end()
with lock: text = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', ''.join(screen))
print(json.dumps({'first': first, 'second': second, 'left by itself': left, 'screen': '' if second else text[-1800:]}))
