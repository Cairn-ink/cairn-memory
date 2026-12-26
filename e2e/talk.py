# Uses Codex in a real terminal as a person does. Usage: talk.py <JSON list of questions> <program> <args...>
# Every question is typed after the previous answer is on the screen. TALK_BETWEEN runs after the first answer.
import fcntl, json, os, pty, re, signal, struct, subprocess, sys, termios, threading, time
questions, argv = json.loads(sys.argv[1]), sys.argv[2:]
screen, lock = [], threading.Lock()
REPLIES = [('\x1b[6n', '\x1b[1;1R'), ('\x1b[c', '\x1b[?62;22c'), ('\x1b[?u', '\x1b[?0u'), ('\x1b]10;?', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\'), ('\x1b]11;?', '\x1b]11;rgb:0000/0000/0000\x1b\\')]
pid, fd = pty.fork()
if pid == 0: os.execvpe(argv[0], argv, dict(os.environ))
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
def alive():
    try: return os.waitpid(pid, os.WNOHANG)[0] == 0
    except ChildProcessError: return False
def reader():
    while True:
        try: text = os.read(fd, 4096).decode('utf8', 'replace')
        except OSError: return
        if not text: time.sleep(.02); continue
        with lock: screen.append(text)
        for ask, answer in REPLIES:
            if ask in text:
                try: os.write(fd, answer.encode())
                except OSError: return
threading.Thread(target=reader, daemon=True).start()
def seen():
    with lock: text = ''.join(screen)
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', text)
def wait(test, seconds):
    limit = time.time() + seconds
    while time.time() < limit:
        if test(): return True
        if not alive(): return False
        time.sleep(.2)
    return False
# The screen is drawn piece by piece, so an answer is known by its number.
answers = lambda: len(set(re.findall(r'Lantern\s*answer\s*(\d+)', seen())))
if os.environ.get('TALK_TYPED'):
    # A person types when the screen stands still.
    size, still, limit = 0, time.time(), time.time() + 40
    while time.time() < limit and alive() and not (size and time.time() - still > 2):
        now = len(seen())
        if now != size: size, still = now, time.time()
        time.sleep(.2)
told, count = [], answers()
for index, question in enumerate(questions):
    if index or os.environ.get('TALK_TYPED'):
        os.write(fd, question.encode()); time.sleep(.6); os.write(fd, b'\r')
    if not wait(lambda: answers() > count, float(os.environ.get('TALK_LIMIT', '90'))): break
    count = answers(); told.append(question)
    time.sleep(float(os.environ.get('TALK_PAUSE', '6')))
    if index == 0 and os.environ.get('TALK_BETWEEN'): print('between: rc', subprocess.run(['/bin/bash', '-c', os.environ['TALK_BETWEEN']]).returncode, flush=True)
for _ in range(3):
    try: os.write(fd, b'\x03')
    except OSError: break
    time.sleep(.7)
left = wait(lambda: not alive(), 15) or not alive()
if not left: os.kill(pid, signal.SIGKILL)
# Without the drawing that Codex shows while it starts.
text = re.sub(r'\s+', ' ', re.sub(r'[\u2800-\u28ff\u2500-\u259f]+|\x1b.', ' ', seen()))
print(json.dumps({'answered': len(told), 'left by itself': left, 'screen': '' if len(told) == len(questions) else text[-900:]}, ensure_ascii=False))
