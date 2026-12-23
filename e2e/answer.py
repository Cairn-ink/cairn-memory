"""Runs a command in a terminal of its own and answers each question with y, or with n when it holds ANSWER_NO_TO. Usage: answer.py <command> [arguments ...]

A question is a last line without a line break after which nothing comes for a second and a half. Prints what the terminal showed."""
import os, pty, re, select, sys, time

pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
shown, answered, quiet, end = b'', 0, time.monotonic(), time.monotonic() + 400
while time.monotonic() < end:
    ready, _, _ = select.select([terminal], [], [], 0.2)
    if ready:
        try:
            part = os.read(terminal, 65536)
        except OSError:
            break
        if not part:
            break
        shown += part
        quiet = time.monotonic()
        continue
    line = re.sub(rb'\x1b\[[0-9;?]*[a-zA-Z]', b'', shown).rsplit(b'\n', 1)[-1].strip()
    if line and re.search(rb'[?:\])>\xef\xbc\x9a]$', line) and time.monotonic() - quiet > 1.5 and answered < 8:
        refused = os.environ.get('ANSWER_NO_TO', '').encode()
        os.write(terminal, b'n\r' if refused and refused in line else b'y\r')
        answered += 1
        quiet = time.monotonic()
else:
    os.kill(pid, 9)
_, status = os.waitpid(pid, 0)
sys.stdout.write(re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', shown.decode('utf-8', 'replace')).replace('\r', ''))
sys.stdout.flush()
sys.exit(os.waitstatus_to_exitcode(status) if os.WIFEXITED(status) else 1)
