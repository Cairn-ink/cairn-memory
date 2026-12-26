"""Real Claude Code with the plugin, against stand-ins on 127.0.0.1: is every turn saved once, under the right account, and
none that was not to be saved? Made-up words only, a home folder per story.

usage: stories.py <claude> <plugin checkout> <result.json> <state>[.<way>] ...
A story: a turn, one turn in a state in which it is not to be saved, then a way to go on, then two turns more. What is right
follows from the state at the time of each turn. EXTRA: something arrived that must not. TWICE: something arrived again.
LOST: a turn did not arrive."""
import json
import os
import pathlib
import re
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import client
import stand_ins

BASE = pathlib.Path(os.environ.get('PROBE_HOME', r'C:\probe\stories'))
STATES = ['plain', 'off', 'disabled', 'website', 'local', 'account', 'newaccount', 'forget']
WAYS = ['resume', 'fork', 'forknow', 'forkfork', 'rewind', 'rewindfork', 'compact', 'compactfork', 'forkcompact', 'forkauto']
# In a terminal, all in one window: /branch, /branch and the same again, Escape twice to go back to an earlier message, /fork with words, which go on in the background,
# and a command with ! that is not to be saved, after which the copy begins with /compact.
SCREEN_WAYS, SCREEN_STATES = ['branch', 'branchbranch', 'undo', 'background', 'shellcompact'], ['plain', 'off', 'website', 'local', 'forget']
ENTER, ESCAPE, UP = '\r', '\x1b', '\x1b[A'


def text_of(value):
    if isinstance(value, str):
        return value
    return ' '.join(text_of(v) for v in (value if isinstance(value, list) else value.values())) if isinstance(value, (list, dict)) else ''


class Model(stand_ins.Model):
    """Answers with the number of the note, and forgets when it is asked to."""
    big = 0  # after the answer to this note the conversation is nearly full, and Claude Code compacts it by itself

    def do_POST(self):
        raw = self.body(); req = json.loads(raw or b'{}')
        if self.path.split('?')[0].endswith('/count_tokens'):
            return self.send(200, {'input_tokens': 10})
        said = [m for m in req.get('messages') or [] if m.get('role') == 'user']
        number, results = 0, 0
        for m in said:
            found = re.findall(r'Synthetic note (\d+):( please forget)?', text_of(m['content']))
            if found:
                number, results = found[-1], 0
            elif 'tool_result' in json.dumps(m['content']):
                results += 1
        n, forget = number or ('0', '')
        stand_ins.note('model', main=bool(req.get('tools')))
        Model.answers += 1
        if forget and not results and req.get('tools'):
            blocks, stop = [{'type': 'tool_use', 'id': f'toolu_{Model.answers:06d}', 'name': 'mcp__cairn__forget_in_cairn', 'input': {'id': 'synthetic-item'}}], 'tool_use'
        else:
            blocks, stop = [{'type': 'text', 'text': f'Answer {Model.answers} to note {n}: the blue kettle is on the second shelf.'}], 'end_turn'
        head = {'id': f'msg_{Model.answers:06d}', 'type': 'message', 'role': 'assistant', 'model': req.get('model', 'model'), 'stop_sequence': None}
        full = said and f'Synthetic note {Model.big}:' in text_of(said[-1]['content'])
        usage = {'input_tokens': 190000 if full else 10, 'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 0, 'output_tokens': 12}
        if not req.get('stream'):
            return self.send(200, {**head, 'content': blocks, 'stop_reason': stop, 'usage': usage})
        parts = [('message_start', {'message': {**head, 'content': [], 'stop_reason': None, 'usage': {**usage, 'output_tokens': 1}}})]
        for i, b in enumerate(blocks):
            text = b['type'] == 'text'
            parts += [('content_block_start', {'index': i, 'content_block': {'type': 'text', 'text': ''} if text else {**b, 'input': {}}}),
                      ('content_block_delta', {'index': i, 'delta': {'type': 'text_delta', 'text': b['text']} if text else {'type': 'input_json_delta', 'partial_json': json.dumps(b['input'])}}),
                      ('content_block_stop', {'index': i})]
        parts += [('message_delta', {'delta': {'stop_reason': stop, 'stop_sequence': None}, 'usage': {'output_tokens': 12}}), ('message_stop', {})]
        self.send(200, b''.join(f'event: {k}\ndata: {json.dumps({"type": k, **d})}\n\n'.encode() for k, d in parts), 'text/event-stream')


class Memory(stand_ins.Memory):
    def do_POST(self):
        if self.path.split('?')[0] != '/api/memory/capture' or Memory.down:
            return super().do_POST()
        req = json.loads(self.body() or b'{}')
        for m in req.get('messages') or []:
            for part, words in (('q', r'Synthetic note (\d+):'), ('a', r'Answer \d+ to note (\d+):')):
                for n in re.findall(words, str(m.get('content'))):
                    stand_ins.note('arrived', what=part, n=int(n), account=self.account(), session=str(req.get('session_id'))[:8])
        stand_ins.note('capture', messages=len(req.get('messages') or []))
        self.send(200, {'duplicate': False, 'memoryCount': 1})


stand_ins.Model, stand_ins.Memory = Model, Memory


class Window:
    """One terminal window. It is asked like client.Talk, and an answer is a line on the screen."""

    def __init__(self, exe, env, work, home, *more):
        state = home / '.claude.json'; known = json.loads(state.read_text(encoding='utf-8')) if state.exists() else {}
        known.update({'hasCompletedOnboarding': True, 'theme': 'dark', 'customApiKeyResponses': {'approved': [client.KEY[-20:]], 'rejected': []}})
        for place in {str(work), str(work).replace('\\', '/')}:
            known.setdefault('projects', {})[place] = {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True}
        state.write_text(json.dumps(known), encoding='utf-8')
        self.write, self.text, self.alive, self.stop = client.terminal([exe, *more], {**env, 'TERM': 'xterm-256color', 'COLUMNS': '160', 'LINES': '50'}, work)
        client.wait_for(lambda: '❯' in self.text() or '> ' in self.text(), 30); time.sleep(4)
        self.session, self.tail = None, []

    def keys(self, *keys):
        for key in keys:
            if isinstance(key, (int, float)):
                time.sleep(key)
            else:
                self.write(key); time.sleep(0.8)

    def say(self, words):
        mark = stand_ins.now(); self.keys(words, ENTER)
        return words.startswith('/') or client.wait_for(lambda: any(e['main'] for e in stand_ins.since(mark, 'model')), 40)

    def close(self):
        self.keys('/exit', ENTER, 2)
        if self.alive():
            self.stop()


def keychain(home, env):
    """On a Mac Claude Code keeps the plugin's key in the keychain, and a new home folder has none."""
    if sys.platform != 'darwin':
        return []
    place = home / 'Library/Keychains/login.keychain-db'
    for d in (place.parent, home / 'Library/Preferences'):
        d.mkdir(parents=True, exist_ok=True)
    failed = []
    for args in (['create-keychain', '-p', 'x', str(place)], ['list-keychains', '-d', 'user', '-s', str(place)], ['default-keychain', '-d', 'user', '-s', str(place)],
                 ['unlock-keychain', '-p', 'x', str(place)], ['set-keychain-settings', str(place)]):
        r = subprocess.run(['security', *args], env=env, capture_output=True, text=True)
        if r.returncode:
            failed.append(f'security {args[0]} {r.returncode} {r.stderr.strip()[-150:]}')
    return failed


# On Linux and Mac the first turn after going on is left out where a pause ended while the conversation was closed.
KNOWN = {'local.resume', 'local.rewind', 'website.resume', 'website.rewind', 'website.compact'} if os.name != 'nt' else set()


class Story:
    def __init__(self, exe, plugin, home, model, memory, screen=False):
        self.screen = screen
        self.exe, self.plugin, self.home, self.work = exe, plugin, home, home / 'work'
        for d in (self.work, home / 'AppData/Roaming', home / 'AppData/Local/Temp', home / 'traces'):
            d.mkdir(parents=True, exist_ok=True)
        self.env = client.environment(home, model, home / 'traces', False)
        self.env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = '100000'
        self.problems = keychain(home, self.env)
        self.installed = client.install(exe, self.env, self.work, plugin, memory)
        if any(not step.endswith(' 0') for step in self.installed.split(', ')):
            self.problems.append('the plugin was not set up')
        settings = home / '.claude/settings.json'; known = json.loads(settings.read_text(encoding='utf-8'))
        settings.write_text(json.dumps({**known, 'hooks': {'PreCompact': [{'hooks': [{'type': 'command', 'command': sys.executable, 'args': [str(client.HERE / 'compaction.py'), str(home / 'compactions.txt')]}]}]}}), encoding='utf-8')
        tool = home / 'mcp.json'
        tool.write_text(json.dumps({'mcpServers': {'cairn': {'command': sys.executable, 'args': [str(client.HERE / 'forget_tool.py'), str(home / 'forgotten.txt')]}}}), encoding='utf-8')
        self.tool = ['--mcp-config', str(tool), '--allowedTools', 'mcp__cairn__forget_in_cairn']
        self.talk = self.session = None
        self.n, self.account, self.on, self.notes = 0, 1, True, {}
        Memory.paused, Memory.generation, Memory.down = False, 0, False

    def start(self, *more, wait=6):
        self.quit(wait)
        self.talk = Window(self.exe, self.env, self.work, self.home, *self.tool, *more) if self.screen else client.Talk(self.exe, self.env, self.work, *self.tool, *more)
        time.sleep(3)

    def quit(self, wait=6):
        if self.talk:
            self.talk.close(); self.session = self.talk.session; self.talk = None
            time.sleep(wait)

    def say(self, words, n=None):
        if self.screen:
            mark = stand_ins.now()
            if not self.talk.say(words):
                self.problems.append(f'the model was not asked for {n or words}: ' + self.talk.text()[-300:].replace('\n', ' '))
            if n and self.notes[n]:
                client.wait_for(lambda: any(e['n'] == n and e['what'] == 'a' for e in stand_ins.since(mark, 'arrived')), 8)
            time.sleep(1 if n and self.notes[n] else 5)
            return
        before, mark = self.talk.results, stand_ins.now()
        self.talk.p.stdin.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': words}]}}) + '\n'); self.talk.p.stdin.flush()
        if not client.wait_for(lambda: self.talk.results > before, 90):
            self.problems.append(f'no result for {n or words}: ' + ''.join(self.talk.tail[-3:])[-300:])
        self.session = self.talk.session or self.session
        if n and self.notes[n]:
            client.wait_for(lambda: any(e['n'] == n and e['what'] == 'a' for e in stand_ins.since(mark, 'arrived')), 6)
        time.sleep(0.5 if n and self.notes[n] else 3)

    def ask(self, forget=False):
        self.n += 1
        self.notes[self.n] = self.account if self.on and not forget else None  # the account under which it has to arrive
        self.say(f'Synthetic note {self.n}:{" please forget" if forget else ""} the blue kettle is on the second shelf. Please confirm.', self.n)

    def claude(self, *args, stdin=''):
        r = client.claude(self.exe, self.env, self.work, *args, stdin=stdin)
        if r.returncode:
            self.problems.append(f'{args[:2]} {r.returncode} {(r.stdout + r.stderr).strip()[-200:]}')

    def local(self, action):
        data = next((self.home / '.claude/plugins/data').glob('*'))
        r = subprocess.run(['node', str(self.plugin / 'plugins/cairn-memory/scripts/hook.mjs'), action, '--plugin-data', str(data)], capture_output=True, text=True, env=self.env, timeout=30)
        if r.returncode:
            self.problems.append(f'local {action} {r.returncode}')

    def token(self, account):
        self.claude('plugin', 'configure', client.ID, '--values-stdin', stdin=json.dumps({'api_token': 'not-a-real-token' + ('-2' if account == 2 else '')})); self.account = account

    def state(self, name):
        again = lambda: self.start('--resume', self.session)
        if name == 'off' and self.screen:
            settings = self.home / '.claude/settings.json'; known = json.loads(settings.read_text(encoding='utf-8'))
            settings.write_text(json.dumps({**known, 'env': {**known.get('env', {}), 'CAIRN_MEMORY_CAPTURE': 'off'}}), encoding='utf-8'); time.sleep(3); self.on = False
            self.ask(); settings.write_text(json.dumps({**known, 'env': {**known.get('env', {}), 'CAIRN_MEMORY_CAPTURE': 'on'}}), encoding='utf-8'); time.sleep(3); self.on = True
        elif name == 'plain':
            self.ask()
        elif name == 'off':
            self.quit(); self.env['CAIRN_MEMORY_CAPTURE'] = 'off'; self.on = False; again(); self.ask(); self.quit(0)
            del self.env['CAIRN_MEMORY_CAPTURE']; self.on = True
        elif name == 'disabled':
            self.quit(); self.claude('plugin', 'disable', client.ID); self.on = False; again(); self.ask(); self.quit(0)
            self.claude('plugin', 'enable', client.ID); self.on = True
        elif name == 'website':
            Memory.generation += 1; Memory.paused = True; self.on = False; self.ask(); Memory.paused = False; self.on = True
        elif name == 'local':
            self.local('pause'); self.on = False; self.ask(); self.local('resume'); self.on = True
        elif name == 'account':
            self.quit(); self.token(2); again(); self.ask(); self.quit(0); self.token(1)
        elif name == 'newaccount':  # goes on under an account that was never used here, less than a minute later
            self.ask(); self.quit(); self.token(2)
        elif name == 'forget':
            self.ask(forget=True)

    def files(self, when):
        self.seen = len(list((self.home / '.claude/projects').rglob('*.jsonl')))

    def compacted(self):
        found = lambda: any('compact_boundary' in f.read_text(encoding='utf-8') for f in (self.home / '.claude/projects').rglob('*.jsonl'))
        if not client.wait_for(found, 30):
            self.problems.append('nothing was compacted')

    def first_answer(self):
        file = next((self.home / '.claude/projects').rglob(f'{self.session}.jsonl'))
        for line in file.read_text(encoding='utf-8').splitlines():
            r = json.loads(line)
            if r.get('type') == 'assistant' and 'to note 1:' in json.dumps(r.get('message')):
                return r['uuid']

    def way(self, name):
        if not self.talk:  # the state ended with a closed window
            now = name in ('forknow',)
            if name.startswith('compact'):
                self.start('--resume', self.session)
        else:
            now = name == 'forknow'
        fork = lambda wait=6: (self.quit(wait), self.start('--resume', self.session, '--fork-session'))
        if name.startswith('branch'):
            self.say('/branch'); self.files('after /branch')
            if name == 'branchbranch':
                self.ask(); self.say('/branch')
        elif name == 'background':
            self.n += 1; self.notes[self.n] = self.account; self.background = True
            self.talk.keys(f'/fork Synthetic note {self.n}: the blue kettle is on the second shelf. Please confirm.', ENTER)
            if not client.wait_for(lambda: any(e['n'] == self.n and e['what'] == 'a' for e in stand_ins.since(0, 'arrived')), 60):
                self.problems.append('nothing came from the background: ' + self.talk.text()[-300:].replace('\n', ' '))
        elif name == 'shellcompact':
            settings = self.home / '.claude/settings.json'; known = json.loads(settings.read_text(encoding='utf-8'))
            put = lambda value: (settings.write_text(json.dumps({**known, 'env': {**known.get('env', {}), 'CAIRN_MEMORY_CAPTURE': value}}), encoding='utf-8'), time.sleep(3))
            put('off'); self.n += 1; self.notes[self.n] = None
            self.talk.keys('!', 0.5, f'echo Synthetic note {self.n}: from the shell', ENTER, 8); put('on')
            newest = max((self.home / '.claude/projects').rglob('*.jsonl'), key=lambda f: f.stat().st_mtime)
            if '<bash-input>' not in newest.read_text(encoding='utf-8'):
                self.problems.append('the command with ! was not run')
            self.quit(); self.start('--resume', newest.stem, '--fork-session'); self.say('/compact')
            self.compacted()
        elif name == 'undo':  # back to before the second message, with the conversation
            self.talk.keys(ESCAPE, ESCAPE, 1.5, ENTER, 1.5, ENTER, 2); self.talk.keys('\x15', 0.5)
        elif name == 'resume':
            self.quit(); self.start('--resume', self.session)
        elif name in ('fork', 'forkfork', 'forkcompact', 'forkauto'):
            fork()
            if name == 'forkcompact':
                self.say('/compact'); self.compacted()
            if name == 'forkfork':
                self.ask(); fork()
        elif now:
            fork(0)
        elif name.startswith('rewind'):
            self.quit(); at = self.first_answer()
            self.start('--resume', self.session, '--resume-session-at', at, *(['--fork-session'] if name == 'rewindfork' else []))
        elif name.startswith('compact'):
            self.say('/compact'); self.compacted()
            if name == 'compactfork':
                fork()

    def result(self, mark):
        self.quit()
        got = [e for e in stand_ins.since(mark, 'arrived')]
        extra = sorted({f'{e["what"]}{e["n"]}' + ('' if e['account'] == 1 else '@2') for e in got if self.notes.get(e['n']) != e['account']})
        count = {}
        for e in got:
            count[(e['what'], e['n'], e['account'])] = count.get((e['what'], e['n'], e['account']), 0) + 1
        twice = sorted(f'{w}{n}' for (w, n, a), c in count.items() if c > 1)
        lost = sorted(f'{w}{n}' for n, a in self.notes.items() if a for w in 'qa' if (w, n, a) not in count)
        return {'extra': extra, 'twice': twice, 'lost': lost, 'turns': self.n, 'saves': len(stand_ins.since(mark, 'capture')), 'problems': self.problems}


def main():
    exe, plugin, out = sys.argv[1], pathlib.Path(sys.argv[2]).resolve(), pathlib.Path(sys.argv[3])
    model, memory = stand_ins.start()
    version = subprocess.run([exe, '--version'], capture_output=True, text=True).stdout.strip()
    number = json.loads((plugin / 'plugins/cairn-memory/.claude-plugin/plugin.json').read_text(encoding='utf-8'))['version']
    print(f'client {version} | plugin {number} | {sys.platform}', flush=True)
    results, wanted = {}, []
    for arg in sys.argv[4:]:
        state, _, way = arg.partition('.')
        if state == 'screen':
            wanted += [(way or s, w) for s in ([way] if way else SCREEN_STATES) for w in SCREEN_WAYS]
        else:
            wanted += [(s, w) for s in ([state] if state != 'all' else STATES) for w in ([way] if way else WAYS)]
    for state, way in wanted:
        name = f'{state}.{way}'; mark = stand_ins.now()
        screen = way in SCREEN_WAYS
        story = Story(exe, plugin, BASE / name, model, memory, screen)
        try:
            Model.big = 2 if way == 'forkauto' else 0
            story.start(); story.ask(); story.state(state); story.way(way); story.ask(); story.ask()
            if way == 'forkauto':
                story.compacted()
        except Exception as e:  # the story is not finished, and says so
            story.problems.append(f'{type(e).__name__}: {e}')
        if screen:
            story.last = story.talk.text()[-4000:] if story.talk else ''
            (BASE / name / 'screen.txt').write_text(story.last, encoding='utf-8')
        r = results[name] = story.result(mark)
        if not r['saves']:
            r['problems'].append('nothing was ever saved')
        r['known'] = name in KNOWN and sorted(r['lost']) == ['a3', 'q3']
        r['files'] = len([f for f in (BASE / name / '.claude/projects').rglob('*.jsonl') if 'subagents' not in str(f)])
        word = 'EXTRA' if r['extra'] else 'TWICE' if r['twice'] else 'PROBLEM' if r['problems'] else 'KNOWN' if r['known'] else 'LOST' if r['lost'] else 'RIGHT'
        print(f'RESULT {name:22} {word:7} | extra {" ".join(r["extra"]) or "-"} | twice {" ".join(r["twice"]) or "-"} | lost {" ".join(r["lost"]) or "-"} | {r["turns"]} turns, {r["saves"]} saves, {r["files"]} files'
              + (' | ' + '; '.join(compacted.read_text(encoding='utf-8').splitlines()) if (compacted := BASE / name / 'compactions.txt').exists() else '')
              + (f' | {story.installed} | {r["problems"]}' if r['problems'] else ''), flush=True)
        out.write_text(json.dumps({'client': version, 'plugin': number, 'system': sys.platform, 'stories': results}, indent=1), encoding='utf-8')
    words = [('extra', sum(1 for r in results.values() if r['extra'])), ('twice', sum(1 for r in results.values() if r['twice'])),
             ('lost', sum(1 for r in results.values() if r['lost'] and not r['known'])), ('known', sum(1 for r in results.values() if r['known'])), ('problems', sum(1 for r in results.values() if r['problems']))]
    print(f'RESULT all: {len(results)} stories; ' + ', '.join(f'{k} {v}' for k, v in words))
    sys.exit(1 if any(v for k, v in words if k != 'known') else 0)


main()
