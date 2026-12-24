# Uses a program in a real Windows terminal, as a person does.
# term.py answer <program> <args...>             answers each question with y, or with n when it holds ANSWER_NO_TO; prints the screen, ends with the program's code
# term.py talk <JSON list of questions> <program> <args...>   types each question after the answer before it is on the screen
import json, os, re, sys, threading, time
import winpty
what, argv = sys.argv[1], sys.argv[2:]
questions = json.loads(argv.pop(0)) if what == 'talk' else []
screen, lock = [], threading.Lock()
REPLIES = [('\x1b[6n', '\x1b[1;1R'), ('\x1b[c', '\x1b[?62;22c'), ('\x1b[?u', '\x1b[?0u'), ('\x1b]10;?', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\'), ('\x1b]11;?', '\x1b]11;rgb:0000/0000/0000\x1b\\')]
p = winpty.PtyProcess.spawn(argv, dimensions=(50, 220), env=dict(os.environ), cwd=os.getcwd())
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
    # Windows moves the cursor where another system writes a new line.
    text = re.sub(r'\x1b\[\d*(?:;\d*)?H', '\n', text)
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[=>]', '', text).replace('\r', '')
def wait(test, seconds):
    limit = time.time() + seconds
    while time.time() < limit:
        if test(): return True
        if not p.isalive(): return False
        time.sleep(.2)
    return False
if what == 'answer':
    size, still, answered, limit = 0, time.time(), 0, time.time() + 400
    while p.isalive() and time.time() < limit:
        text = seen()
        if len(text) != size: size, still = len(text), time.time()
        line = text.rstrip().rsplit('\n', 1)[-1].strip()
        if answered < 8 and time.time() - still > 1.5 and re.search(r'[?:\])>：]$', line):
            refused = os.environ.get('ANSWER_NO_TO')
            p.write('n\r' if refused and refused in line else 'y\r'); answered += 1; still = time.time()
        time.sleep(.2)
    if p.isalive(): p.terminate(force=True)
    time.sleep(.5); sys.stdout.reconfigure(encoding='utf-8'); print(seen(), flush=True)
    os._exit(p.exitstatus if p.exitstatus is not None else 99)
answers = lambda: len(set(re.findall(r'Lantern\s*answer\s*(\d+)', seen())))
if os.environ.get('TALK_TYPED'):
    # A person types when the screen stands still.
    size, still, limit = 0, time.time(), time.time() + 60
    while time.time() < limit and p.isalive() and not (size and time.time() - still > 3):
        now = len(seen())
        if now != size: size, still = now, time.time()
        time.sleep(.2)
told, count, times = [], answers(), []
for index, question in enumerate(questions):
    if index or os.environ.get('TALK_TYPED'):
        p.write(question); time.sleep(.6); p.write('\r')
    began = time.time()
    if not wait(lambda: answers() > count, 120): break
    count = answers(); told.append(question); times.append(round(time.time() - began, 1))
    time.sleep(float(os.environ.get('TALK_PAUSE', '15')))
for _ in range(3):
    try: p.write('\x03')
    except (OSError, EOFError): break
    time.sleep(.7)
left = wait(lambda: not p.isalive(), 15) or not p.isalive()
if not left: p.terminate(force=True)
text = re.sub(r'\s+', ' ', re.sub(r'[\u2800-\u28ff\u2500-\u259f]+|\x1b.', ' ', seen()))
sys.stdout.reconfigure(encoding='utf-8')
print(json.dumps({'answered': len(told), 'seconds': times, 'left by itself': left, 'screen': '' if len(told) == len(questions) else text[-900:],
  'hook lines': re.findall(r'[^.•]{0,60}[Hh]ooks?[^.•]{0,100}', text)[:4]}, ensure_ascii=True), flush=True)
os._exit(0)
