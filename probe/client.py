"""Real Claude Code with the plugin, against the stand-ins: does the save of each turn arrive?

usage: client.py <claude.exe> <plugin folder> <case> [<case> ...]
A case is mode:turns[:option[+option]] ; mode = print | stream | screen
options: notrace, slow (memory server answers after 700 ms), quit (close the window right after the last answer),
         user=<folder name>, gap=<seconds between turns>, notoken (the token option is never filled in),
         signout (the user signs out of Claude Code after setting the plugin up), lock (a left-over lock whose
         process number belongs to another program), upgrade=<newer plugin folder> (one session, then update, then three sessions),
         clear (screen only: /clear after every answer, so that every question is its own conversation),
         signin (the user signs in to Claude Code again with the real command; needs sign_in.py), ended (the
         stored sign-in has ended and cannot be renewed), busy=<number of programs that keep the processor busy>,
         nocli (the claude command is not on the search path), tokenlost (with upgrade: the token is gone when
         the update arrives and is filled in again after the next session), realhome (use the real home folder),
         captureoff (the documented CAIRN_MEMORY_CAPTURE=off), bare (installed and never set up), plain (print
         mode with text output, shown as it is), setup (run Cairn's published setup command in a terminal before
         the conversation), then=<still newer plugin folder> (with upgrade: a second update after the first),
         codex (npm's Codex with a settings file is there too), fresh (nothing is installed: setup does all of it),
         program (stream only: the run says nothing about an editor, as with the Agent SDK)
mode steps: turns is the list of notes that must arrive, such as 1.2.4 (0 = none; 3@2 = under account 2; a|b = either), and
         do=<step>-<step>... are the steps, see run_steps."""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import stand_ins

HERE = pathlib.Path(__file__).resolve().parent
KEY = 'not-a-real-key-000000000000'
ID = 'cairn-memory@cairn-memory'
# The editor extension runs the client the same way as mode stream does, and says so. Without this it is a program's run.
EDITOR = {'CLAUDE_CODE_ENTRYPOINT': 'claude-vscode', 'ANTHROPIC_AUTH_TOKEN': KEY}  # it takes no API key from the environment
BASE = pathlib.Path(os.environ.get('PROBE_HOME', r'C:\probe'))


def environment(home, model, traces, trace, cli=True):
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(('GITHUB_', 'ACTIONS_', 'RUNNER_', 'CLAUDE', 'ANTHROPIC', 'NODE_OPTIONS')) and k.upper() != 'CI'}
    env.update({'USERPROFILE': str(home), 'HOME': str(home), 'APPDATA': str(home / 'AppData/Roaming'), 'LOCALAPPDATA': str(home / 'AppData/Local'),
                'TEMP': str(home / 'AppData/Local/Temp'), 'TMP': str(home / 'AppData/Local/Temp'),
                'ANTHROPIC_BASE_URL': f'http://127.0.0.1:{model}', 'ANTHROPIC_API_KEY': KEY,
                'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1', 'DISABLE_AUTOUPDATER': '1', 'ENABLE_CLAUDEAI_MCP_SERVERS': 'false'})
    if os.environ.get('PROBE_AUTHORITY'):
        env['NODE_EXTRA_CA_CERTS'] = os.environ['PROBE_AUTHORITY']
    if not cli:
        name = next(k for k in env if k.upper() == 'PATH')
        env[name] = os.pathsep.join(d for d in env[name].split(os.pathsep) if d and not any((pathlib.Path(d) / f).exists() for f in ('claude', 'claude.cmd', 'claude.exe', 'claude.ps1')))
    if trace:
        env.update({'NODE_OPTIONS': f'--require "{(HERE / "trace.cjs").as_posix()}"', 'PROBE_TRACE_DIR': str(traces)})
    return env


def claude(exe, env, cwd, *args, stdin=''):
    return subprocess.run([exe, *args], env=env, cwd=cwd, input=stdin, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)


def install(exe, env, work, plugin, memory, token=True, bare=False):
    out = []
    a = claude(exe, env, work, 'plugin', 'marketplace', 'add', str(plugin)); out.append(f'add {a.returncode}')
    b = claude(exe, env, work, 'plugin', 'install', ID, '--scope', 'user'); out.append(f'install {b.returncode}')
    c = claude(exe, env, work, 'plugin', 'configure', ID, '--json'); names = []
    try:
        d = json.loads(c.stdout); names = d['configured'] + d['unconfigured']
    except (ValueError, KeyError):
        out.append('configure --json unreadable')
    if bare:
        return ', '.join(out)
    values = {'api_endpoint': f'http://127.0.0.1:{memory}', **({'api_token': 'not-a-real-token'} if token else {})}
    if 'automatic_memory' in names:
        values['automatic_memory'] = 'true'
    d = claude(exe, env, work, 'plugin', 'configure', ID, '--values-stdin', stdin=json.dumps(values)); out.append(f'configure {d.returncode}')
    for r in (a, b, d):
        if r.returncode:
            print('   !', (r.stdout + r.stderr).strip()[-400:])
    return ', '.join(out)


def terminal(command, env, cwd):
    """A program in a terminal of its own: returns (write, text, alive, stop)."""
    seen = []
    if os.name == 'nt':
        import winpty
        if command[0].lower().endswith('.cmd'):
            command = ['cmd.exe', '/c', *command]
        p = winpty.PtyProcess.spawn(command, cwd=str(cwd), env=dict(env), dimensions=(50, 160))
        read, write, alive, stop = (lambda: p.read(65536)), p.write, p.isalive, lambda: p.close(force=True)
    else:
        import pty
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(cwd); os.execvpe(command[0], command, env)
        read = lambda: os.read(fd, 65536).decode('utf-8', 'replace')
        write = lambda s: os.write(fd, s.encode())
        ended = []

        def alive():
            if not ended:
                try:
                    if os.waitpid(pid, os.WNOHANG) != (0, 0):
                        ended.append(True)
                except ChildProcessError:
                    ended.append(True)
            return not ended
        stop = lambda: os.kill(pid, 9)

    def follow():
        while True:
            try:
                piece = read()
            except (EOFError, OSError):
                return
            if not piece and not alive():
                return
            seen.append(piece)
    threading.Thread(target=follow, daemon=True).start()
    return write, (lambda: re.sub(r'\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b.', '', ''.join(seen))), alive, stop


def run_setup(exe, env, work, *more):
    """The command that the notice names, against the stand-in Cairn. Two answers: cloud, and Enter for the rest."""
    print('   options before setup:', options_saved(exe, env, work))
    npx = shutil.which('npx') or 'npx'
    under_test = ['--package', os.environ['PROBE_SETUP'], 'cairn-memory'] if os.environ.get('PROBE_SETUP') else ['@cairn-ink/memory@0.7.7']
    write, text, alive, stop = terminal([npx, '-y', *under_test, 'setup', '--no-browser', '--lang', 'en', '--verbose', *more], env, work)
    end, answered = time.time() + 150, 0
    while time.time() < end and alive():
        time.sleep(1)
        said = text()
        last = said.rstrip().rsplit('\n', 1)[-1].strip()
        if len(said) > answered and re.search(r'[?:\])]$|\(1/2\)', last):
            write('2\r' if '1/2' in last else '\r'); answered = len(text()) + 3
    if alive():
        stop(); print('   ! setup did not end')
    print('   setup said:', re.sub(r'https?://\S+', '<link>', ' / '.join(x.strip() for x in text().splitlines() if x.strip() and not re.search('Waiting for you to click|Saving your sign-in|^npm notice', x.strip())))[-1700:])
    print('   options after setup: ', options_saved(exe, env, work))


def notice(text):
    """What the person can read of the plugin's own line, however the screen breaks it."""
    flat = re.sub(r'[\s│|]+', ' ', text)
    if not re.search("Cairn'ssign-inonthiscomputerisgone|Cairn'sautomaticmemoryisnotsetupyet", flat.replace(' ', '')):
        return 'no notice'
    found = re.search(r"Cairn's (sign-in on this|automatic memory is not).{0,330}", flat)
    return 'notice: ' + (flat[max(0, found.start() - 40):found.end()] if found else '(broken up)')


def options_saved(exe, env, work):
    r = claude(exe, env, work, 'plugin', 'configure', ID, '--json')
    try:
        d = json.loads(r.stdout)
        return f"set {','.join(sorted(d['configured'])) or 'nothing'}; not set {','.join(sorted(d['unconfigured'])) or 'nothing'}"
    except (ValueError, KeyError):
        return f'unreadable ({r.returncode})'


def sign_out(exe, env, work):
    """A made-up sign-in, then the real sign-out command. Names of what is stored, never values."""
    f = pathlib.Path(env['USERPROFILE']) / '.claude/.credentials.json'
    stored = json.loads(f.read_text(encoding='utf-8')) if f.exists() else {}
    before = sorted(stored)
    stored['claudeAiOauth'] = {'accessToken': 'not-a-real-token', 'refreshToken': 'not-a-real-token', 'expiresAt': int(time.time() * 1000) + 3600_000,
                               'scopes': ['user:inference', 'user:profile'], 'subscriptionType': 'pro'}
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(stored), encoding='utf-8')
    no_key = {k: v for k, v in env.items() if k != 'ANTHROPIC_API_KEY'}
    print('   options before the sign-out:', options_saved(exe, env, work))
    r = claude(exe, no_key, work, 'auth', 'logout')
    after = sorted(json.loads(f.read_text(encoding='utf-8'))) if f.exists() else ['(file is gone)']
    print(f'   signed out {r.returncode}: {(r.stdout + r.stderr).strip()[-200:]!r}')
    print(f'   stored before: {before}; after: {after}')
    print('   options after the sign-out: ', options_saved(exe, env, work))


def stored_names(env):
    f = pathlib.Path(env['USERPROFILE']) / '.claude/.credentials.json'
    return sorted(json.loads(f.read_text(encoding='utf-8'))) if f.exists() else ['(no file)']


def without_key(env):
    return {k: v for k, v in env.items() if k != 'ANTHROPIC_API_KEY'}


def sign_in_again(exe, env, work):
    """The real sign-in command. The stand-in sign-in service accepts the made-up code.
    BROWSER points at a small program that only writes down the link it is given."""
    print('   options before the sign-in:', options_saved(exe, env, work), '| stored:', stored_names(env))
    kept = work.parent / 'link.txt'
    kept.unlink(missing_ok=True)
    opener = work.parent / ('open_link.cmd' if os.name == 'nt' else 'open_link.sh')
    opener.write_text('@"%s" "%s" %%*\r\n' % (sys.executable, HERE / 'open_link.py') if os.name == 'nt' else
                      '#!/bin/sh\nexec "%s" "%s" "$@"\n' % (sys.executable, HERE / 'open_link.py'), encoding='utf-8')
    opener.chmod(0o755)
    p = subprocess.Popen([exe, 'auth', 'login'], env={**without_key(env), 'BROWSER': str(opener), 'PROBE_LINK': str(kept)}, cwd=work,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
    seen = []
    threading.Thread(target=lambda: [seen.append(c) for c in iter(lambda: p.stdout.read(1), '')], daemon=True).start()
    printed = lambda: re.search(r'https://\S+/authorize\?\S+', ''.join(seen))
    opened = wait_for(lambda: kept.exists() and kept.read_text(encoding='utf-8').strip(), 30)
    link = kept.read_text(encoding='utf-8').strip() if opened else (printed() or [''])[0]
    if not link:
        p.kill(); print('   ! no sign-in link:', repr(''.join(seen)[-300:])); return
    time.sleep(1)
    query = urllib.parse.urlsplit(link).query
    asked = urllib.parse.parse_qs(query)
    print(f'   link {"opened" if opened else "printed"}, with: {sorted(asked) or "one unnamed value"}')
    try:
        if 'redirect_uri' in asked and 'state' in asked and '//localhost' in asked['redirect_uri'][0]:
            urllib.request.urlopen(asked['redirect_uri'][0] + '?' + urllib.parse.urlencode({'code': 'made-up-code', 'state': asked['state'][0]}), timeout=20).read()
        else:
            p.stdin.write(f'made-up-code#{asked["state"][0] if "state" in asked else query}\n'); p.stdin.flush()
    except OSError as e:
        print('   ! callback:', type(e).__name__, getattr(e, 'code', ''))
    try:
        p.wait(60)
    except subprocess.TimeoutExpired:
        p.kill()
    said = re.sub(r'https?://\S+', '<link>', re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07', '', ''.join(seen)))
    print(f'   signed in {p.returncode}: {said.strip()[-200:]!r}')
    print('   options after the sign-in: ', options_saved(exe, env, work), '| stored:', stored_names(env))


def let_sign_in_end(exe, env, work):
    import sign_in
    f = pathlib.Path(env['USERPROFILE']) / '.claude/.credentials.json'
    stored = json.loads(f.read_text(encoding='utf-8')) if f.exists() else {}
    stored['claudeAiOauth'] = {'accessToken': 'not-a-real-token', 'refreshToken': 'not-a-real-token', 'expiresAt': int(time.time() * 1000) - 3600_000,
                               'scopes': ['user:inference', 'user:profile'], 'subscriptionType': 'pro'}
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(stored), encoding='utf-8')
    sign_in.SignIn.refuse_renewal = True
    r = claude(exe, without_key(env), work, '-p', prompt(0), '--output-format', 'json')
    sign_in.SignIn.refuse_renewal = False
    try:
        said = json.loads(r.stdout).get('result', '')
    except ValueError:
        said = r.stdout + r.stderr
    print(f'   a question with a sign-in that has ended: {r.returncode} {str(said).strip()[-160:]!r}')
    print('   options after that:', options_saved(exe, env, work), '| stored:', stored_names(env))


def leave_lock(env):
    data = next((pathlib.Path(env['USERPROFILE']) / '.claude/plugins/data').glob('*'), None) or pathlib.Path(env['USERPROFILE']) / '.claude/plugins/data/cairn-memory-cairn-memory'
    data.mkdir(parents=True, exist_ok=True)
    (data / 'control.lock').write_text(json.dumps({'pid': os.getpid(), 'token': '22222222-2222-4222-8222-222222222222'}), encoding='utf-8')


def wait_for(test, seconds, step=0.1):
    end = time.time() + seconds
    while time.time() < end:
        if test():
            return True
        time.sleep(step)
    return False


def prompt(n):
    return f'Synthetic note {n}: the blue kettle is on the second shelf. Please confirm.'


def run_print(exe, env, work, turns, opts):
    session = None
    if 'plain' in opts:
        for n in range(turns):
            r = claude(exe, env, work, '-p', prompt(n + 1))
            print(f'   print mode {r.returncode}: output {r.stdout.strip()!r}; errors {r.stderr.strip()[-300:]!r}')
            time.sleep(opts['gap'])
        return None
    for n in range(turns):
        args = ['-p', prompt(n + 1), '--output-format', 'json'] + (['--resume', session] if session else [])
        r = claude(exe, env, work, *args)
        try:
            session = json.loads(r.stdout)['session_id']
        except (ValueError, KeyError):
            print('   ! print mode', r.returncode, (r.stdout + r.stderr)[-400:])
        stand_ins.note('turn-end', n=n + 1)
        time.sleep(opts['gap'])
    return session


def run_stream(exe, env, work, turns, opts):
    p = subprocess.Popen([exe, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], env={**env, **({} if 'program' in opts else EDITOR)}, cwd=work,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
    results, session, tail = [], [], []

    def read():
        for line in p.stdout:
            tail.append(line[-300:])
            if re.search(r"Cairn's sign-in on this|Cairn's automatic memory is not", line):
                print('   in the stream:', line.strip()[:420])
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get('session_id'):
                session[:] = [m['session_id']]
            if m.get('type') == 'result':
                results.append(m); stand_ins.note('turn-end', n=len(results))
                if m.get('is_error'):
                    print('   ! the turn ended with an error:', str(m.get('result'))[:200])
    threading.Thread(target=read, daemon=True).start()
    for n in range(turns):
        p.stdin.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': prompt(n + 1)}]}}) + '\n'); p.stdin.flush()
        if not wait_for(lambda: len(results) > n, 90):
            print('   ! no result for turn', n + 1, ''.join(tail[-5:])[-600:]); break
        if n + 1 < turns or 'quit' not in opts:
            time.sleep(opts['gap'])
    p.stdin.close()
    try:
        p.wait(30)
    except subprocess.TimeoutExpired:
        p.kill(); print('   ! had to stop the client')
    stand_ins.note('client-ended')
    return session[0] if session else None


class Talk:
    """One client that is asked one question after another."""

    def __init__(self, exe, env, work, *more):
        self.p = subprocess.Popen([exe, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', *more], env={**env, **EDITOR}, cwd=work,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
        self.results, self.session, self.tail = 0, None, []
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.p.stdout:
            self.tail.append(line[-300:])
            try:
                m = json.loads(line)
            except ValueError:
                continue
            self.session = m.get('session_id') or self.session
            if m.get('type') == 'result':
                stand_ins.note('turn-end'); self.results += 1

    def ask(self, n, meanwhile=None):
        before, mark = self.results, stand_ins.now()
        self.p.stdin.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': prompt(n)}]}}) + '\n'); self.p.stdin.flush()
        if meanwhile:  # something happens while the model is still answering
            wait_for(lambda: stand_ins.since(mark, 'model'), 60); meanwhile()
        if not wait_for(lambda: self.results > before, 90):
            print('   ! no result for note', n, ''.join(self.tail[-5:])[-600:])

    def close(self):
        self.p.stdin.close()
        try:
            self.p.wait(30)
        except subprocess.TimeoutExpired:
            self.p.kill(); print('   ! had to stop the client')


def run_steps(exe, env, work, wanted, opts):
    """Steps: ask, ask/<step> (that step happens while the model answers), open (a new conversation), resume, fork, quit, wait,
    webpause, webresume, pause, resume_local, account2, down, up, off, on, update (to the plugin folder of the option next)."""
    plugin_hook = pathlib.Path(sys.argv[2]).resolve() / 'plugins/cairn-memory/scripts/hook.mjs'
    memory, state = stand_ins.Memory, {'talk': None, 'session': None, 'n': 0}
    memory.paused, memory.generation, memory.down = False, 0, False

    def local(action):
        data = next((pathlib.Path(env['USERPROFILE']) / '.claude/plugins/data').glob('*'))
        r = subprocess.run(['node', str(plugin_hook), action, '--plugin-data', str(data)], capture_output=True, text=True,
                           env={k: v for k, v in env.items() if k != 'NODE_OPTIONS'}, timeout=30)
        if r.returncode:
            print('   ! local', action, r.returncode, r.stderr.strip()[-200:])

    def start(*more):
        quit_()
        state['talk'] = Talk(exe, env, work, *more); time.sleep(3)

    def quit_():
        if state['talk']:
            state['talk'].close(); state['session'] = state['talk'].session; state['talk'] = None
            time.sleep(6)

    def web(paused):
        memory.generation += paused; memory.paused = bool(paused)

    def account2():
        r = claude(exe, env, work, 'plugin', 'configure', ID, '--values-stdin', stdin=json.dumps({'api_token': 'not-a-real-token-2'}))
        if r.returncode:
            print('   ! account2', r.returncode)

    def update():
        source = pathlib.Path(opts['market'])
        shutil.rmtree(source); shutil.copytree(pathlib.Path(opts['next']).resolve(), source, ignore=shutil.ignore_patterns('.git'))
        a = claude(exe, env, work, 'plugin', 'marketplace', 'update', 'cairn-memory'); b = claude(exe, env, work, 'plugin', 'update', ID)
        print(f'   update {a.returncode} {b.returncode}: {(b.stdout + b.stderr).strip()[-120:]!r}')

    steps = {'update': update, 'open': start, 'quit': quit_, 'wait': lambda: time.sleep(8), 'webpause': lambda: web(1), 'webresume': lambda: web(0),
             'pause': lambda: local('pause'), 'resume_local': lambda: local('resume'), 'account2': account2,
             'down': lambda: setattr(memory, 'down', True), 'up': lambda: setattr(memory, 'down', False),
             'off': lambda: env.update(CAIRN_MEMORY_CAPTURE='off'), 'on': lambda: env.pop('CAIRN_MEMORY_CAPTURE', None),
             'resume': lambda: start('--resume', state['session']), 'fork': lambda: start('--resume', state['session'], '--fork-session')}
    mark = stand_ins.now()
    for step in opts['do'].split('-'):
        name, _, meanwhile = step.partition('/')
        if name == 'ask':
            if not state['talk']:
                start()
            state['n'] += 1
            stand_ins.Model.delay = 3.0 if meanwhile else 0.0
            state['talk'].ask(state['n'], steps[meanwhile] if meanwhile else None)
            stand_ins.Model.delay = 0.0
            time.sleep(opts['gap'])
        else:
            steps[name]()
    time.sleep(opts['gap']); quit_()
    arrived = sorted({(n, e['account']) for e in stand_ins.since(mark, 'capture') for n in e['notes']})
    label = lambda n, account: str(n) if account == 1 else f'{n}@{account}'
    got = '.'.join(label(*x) for x in arrived) or '0'
    twice = [n for n in range(1, state['n'] + 1) if sum(e['notes'].count(n) for e in stand_ins.since(mark, 'capture')) > 1]
    print(f'   {"PASS" if got in str(wanted).split("|") and not twice else "FAIL"} notes that arrived: {got}; wanted: {wanted}; sent more than once: {twice or "none"}')


def run_screen(exe, env, work, turns, opts):
    import winpty
    home = pathlib.Path(env['USERPROFILE'])
    state = home / '.claude.json'
    known = json.loads(state.read_text(encoding='utf-8')) if state.exists() else {}
    known.update({'hasCompletedOnboarding': True, 'theme': 'dark', 'customApiKeyResponses': {'approved': [KEY[-20:]], 'rejected': []}})
    for p in {str(work), str(work).replace('\\', '/')}:
        known.setdefault('projects', {})[p] = {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True}
    state.write_text(json.dumps(known), encoding='utf-8')
    p = winpty.PtyProcess.spawn([exe], cwd=str(work), env={k: v for k, v in env.items()}, dimensions=(40, 140))
    seen = []

    def read():
        while True:
            try:
                seen.append(p.read(65536))
            except (EOFError, OSError):
                return
    threading.Thread(target=read, daemon=True).start()
    text = lambda: re.sub(r'\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b.', '', ''.join(seen))
    time.sleep(8)
    for n in range(turns):
        mark = stand_ins.now()
        p.write(prompt(n + 1)); time.sleep(0.7); p.write('\r')
        ok = wait_for(lambda: any(e['main'] for e in stand_ins.since(mark, 'model')), 40)
        if not ok:
            print('   ! no model call for turn', n + 1, '| screen:', text()[-700:].replace('\n', ' ')); break
        stand_ins.note('turn-end', n=n + 1)
        if n + 1 < turns or 'quit' not in opts:
            time.sleep(opts['gap'])
        if 'clear' in opts and n + 1 < turns:
            p.write('/clear'); time.sleep(0.7); p.write('\r'); time.sleep(3)
    if 'quit' in opts:
        time.sleep(0.3)
        p.close(force=True)
    else:
        p.write('/exit'); time.sleep(0.5); p.write('\r'); time.sleep(3)
        if p.isalive():
            p.close(force=True)
    stand_ins.note('client-ended')
    if {'notoken', 'bare', 'signout', 'setup', 'tokenlost'} & set(opts):
        print('   on the screen:', notice(text()))


def counts(events):
    count = lambda k: sum(1 for e in events if e['kind'] == k)
    names = [e['name'] for e in events if e['kind'] == 'event']
    return (f'session starts {names.count("plugin_started")} | recalls {count("recall")} | saves {count("capture")} '
            f'({"+".join(str(e["messages"]) for e in events if e["kind"] == "capture") or 0} messages) | pause reads {count("pause-read")}')


def read_traces(folder):
    out = []
    for f in sorted(folder.iterdir()):
        ev = []
        for line in f.read_text(errors='replace').splitlines():
            try:
                ev.append(json.loads(line))
            except ValueError:
                pass
        if not ev or ev[0]['event'] != 'start':
            continue
        s = ev[0]; last = ev[-1]
        name = 'launch-capture' if s['script'] == 'launch-capture' else s['action']
        end = next((e for e in ev if e['event'] == 'exit'), None)
        spawn = next((e for e in ev if e['event'] == 'spawn'), None)
        there = next((e['found'] for e in ev if e['event'] == 'conversation-file'), None) if name == 'recall' else None
        out.append({'name': name, 'names': s.get('names'), 'entry': s.get('entry'), 'program': s.get('program'),
                    'from': round(s['origin'] - stand_ins.T0 * 1000), 'read': spawn and spawn['at'],
                    'end': end and end['at'], 'code': end and end['code'], 'last': last['at'], 'there': there})
    return sorted(out, key=lambda r: r['from'])


def main():
    exe, plugin = sys.argv[1], pathlib.Path(sys.argv[2]).resolve()
    if any(o in case for case in sys.argv[3:] for o in ('signin', 'ended')):
        import sign_in
        BASE.mkdir(parents=True, exist_ok=True)
        os.environ['PROBE_AUTHORITY'] = str(sign_in.start(BASE))
    model, memory = stand_ins.start()
    version = subprocess.run([exe, '--version'], capture_output=True, text=True).stdout.strip()
    plug = json.loads((plugin / '.claude-plugin/marketplace.json').read_text(encoding='utf-8'))['plugins'][0]['version']
    print(f'client {version}; plugin {plug}', flush=True)
    for number, case in enumerate(sys.argv[3:]):
        mode, turns, *rest = case.split(':')
        flags = [x for x in (re.split('[+,]', rest[0]) if rest else []) if x]
        opts = {'gap': 4.0, **{x: True for x in flags if '=' not in x}, **dict(x.split('=', 1) for x in flags if '=' in x)}
        opts['gap'] = float(opts['gap'])
        home = pathlib.Path.home() if 'realhome' in opts else BASE / str(number) / opts.get('user', 'user')
        work, traces = (BASE / str(number) if 'realhome' in opts else home) / 'work', BASE / str(number) / 'traces'
        for d in (work, traces, home / 'AppData/Roaming', home / 'AppData/Local/Temp'):
            d.mkdir(parents=True, exist_ok=True)
        env = environment(home, model, traces, 'notrace' not in opts, 'nocli' not in opts)
        if 'captureoff' in opts:
            env['CAIRN_MEMORY_CAPTURE'] = 'off'
        if 'realhome' in opts:  # start like a new user of this machine
            claude(exe, env, work, 'auth', 'logout')
            shutil.rmtree(home / '.claude', ignore_errors=True)
            (home / '.claude.json').unlink(missing_ok=True)
        source = plugin
        if 'upgrade' in opts or 'next' in opts:
            source = opts['market'] = BASE / str(number) / 'market'
            shutil.copytree(plugin, source, ignore=shutil.ignore_patterns('.git'))
        if 'codex' in opts:  # as after its first use: npm's codex.cmd, and a settings file
            (home / '.codex').mkdir(exist_ok=True)
            (home / '.codex/config.toml').write_text('model_reasoning_effort = "medium"\n', encoding='utf-8')
            r = subprocess.run('codex mcp list --json', shell=True, capture_output=True, text=True, env=env, cwd=work)
            print(f'   codex mcp list --json: {r.returncode} {r.stdout.strip()[:60]!r}')
        print(f'\n=== {case}: {"nothing installed yet" if "fresh" in opts else install(exe, env, work, source, memory, "notoken" not in opts, "bare" in opts)}', flush=True)
        stand_ins.Memory.delay = 0.7 if 'slow' in opts else 0.0
        run = {'print': run_print, 'stream': run_stream, 'screen': run_screen, 'steps': run_steps}[mode]
        turns = turns if mode == 'steps' else int(turns)
        if 'signout' in opts:
            sign_out(exe, env, work)
        if 'signin' in opts:
            sign_in_again(exe, env, work)
        if 'ended' in opts:
            let_sign_in_end(exe, env, work)
        if 'lock' in opts:
            leave_lock(env)
        if 'setup' in opts:
            if 'signout' in opts:  # one conversation in between, as a person would have
                run(exe, env, work, 1, opts); time.sleep(4)
            run_setup(exe, env, work, *(['--endpoint', f'http://127.0.0.1:{memory}'] if 'fresh' in opts else []))
            if 'only' in opts:
                continue
        if 'upgrade' in opts:
            mark = stand_ins.now(); run(exe, env, work, turns, opts); time.sleep(8)
            print('   before the update:', counts(stand_ins.since(mark)))
            if 'tokenlost' in opts:
                sign_out(exe, env, work)
            shutil.rmtree(source); shutil.copytree(pathlib.Path(opts['upgrade']).resolve(), source, ignore=shutil.ignore_patterns('.git'))
            a = claude(exe, env, work, 'plugin', 'marketplace', 'update', 'cairn-memory'); b = claude(exe, env, work, 'plugin', 'update', ID)
            print(f'   update {a.returncode} {b.returncode}: {(b.stdout + b.stderr).strip()[-160:]!r}')
            for n in (1, 2):
                mark = stand_ins.now(); run(exe, env, work, turns, opts); time.sleep(12)
                print(f'   session {n} after the update:', counts(stand_ins.since(mark)), '|', options_saved(exe, env, work))
                if n == 1 and 'tokenlost' in opts:
                    r = claude(exe, env, work, 'plugin', 'configure', ID, '--values-stdin', stdin=json.dumps({'api_token': 'not-a-real-token'}))
                    print('   token filled in again:', r.returncode)
            if 'then' in opts:
                shutil.rmtree(source); shutil.copytree(pathlib.Path(opts['then']).resolve(), source, ignore=shutil.ignore_patterns('.git'))
                claude(exe, env, work, 'plugin', 'marketplace', 'update', 'cairn-memory'); b = claude(exe, env, work, 'plugin', 'update', ID)
                print(f'   second update {b.returncode}: {(b.stdout + b.stderr).strip()[-160:]!r}')
                mark = stand_ins.now(); run(exe, env, work, turns, opts); time.sleep(12)
                print('   session 1 after the second update:', counts(stand_ins.since(mark)), '|', options_saved(exe, env, work))
        load = [subprocess.Popen([sys.executable, '-c', 'while True: pass']) for _ in range(int(opts.get('busy', 0)))]
        mark = stand_ins.now()
        try:
            run(exe, env, work, turns, opts)
            time.sleep(20 if load else 8)
        finally:
            for x in load:
                x.kill()
        events = stand_ins.since(mark)
        print(f'RESULT {case} | turns {turns} | {counts(events)}')
        t = lambda v: f'{(v - mark) / 1000:.2f}'
        print('   arrived:', ' '.join(f'{t(e["t"])}:{e["kind"]}' + (f'({e.get("messages")})' if e['kind'] == 'capture' else f'({e.get("name")})' if e['kind'] == 'event' else '')
                                      for e in events if e['kind'] not in ('memory-other', 'model-other', 'model', 'sign-in') or e.get('main')))
        rows = read_traces(traces)
        if rows and number == 0:
            print('   a hook sees:', ', '.join(rows[-1]['names'] or []), '| entry', rows[-1]['entry'], '| program', rows[-1]['program'])
        for r in rows if mode != 'steps' else []:
            print(f'   hook {t(r["from"])} {r["name"]}:' + ('' if r['there'] is None else f' conversation file {"exists" if r["there"] else "does not exist yet"},') + (f' input read {r["read"]} ms,' if r['read'] is not None else '') +
                  (f' ended {r["end"]} ms code {r["code"]}' if r['end'] is not None else f' CUT OFF, last sign at {r["last"]} ms'))
        data = home / '.claude/plugins/data'
        names = sorted(str(x.relative_to(data)).replace('\\', '/') for x in data.rglob('*') if x.is_file()) if data.exists() else ['no data folder']
        print('   files:', ', '.join(n[-60:] for n in names[:14]), flush=True)


if __name__ == '__main__':
    main()
