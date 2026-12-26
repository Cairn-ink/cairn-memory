import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { afterClaudeSetup } from '../lib/first-message.mjs';
import { translator } from '../lib/messages.mjs';
import { nodeMissing, nodePathAdvice } from '../lib/node-path.mjs';
import { terminalWriter } from '../lib/output.mjs';

const unix = { skip: process.platform === 'win32' && 'Windows terminals read the search path from the system' };
const t = translator('en');

// A shell of our own: `start` runs before the command, like a person's start file.
async function home(context, start, name = 'shell') {
  const folder = await mkdtemp(join(tmpdir(), 'node-path-'));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const shell = join(folder, name), bin = join(folder, 'with node');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  await writeFile(shell, `#!/bin/sh\noptions=$1\nBIN='${bin}'\n${start}\neval "$2"\n`);
  await chmod(shell, 0o755);
  return { folder, bin, env: { HOME: folder, SHELL: shell, PATH: `${bin}:/usr/bin:/bin` } };
}
// No folder of the system may answer for the start file.
const alone = 'PATH=/nowhere';

test('Node on the search path of a new terminal is found', unix, async context => {
  const { env } = await home(context, 'PATH="$BIN:/nowhere"');
  assert.equal((await nodeMissing(env, { platform: 'linux' })).where, 'nowhere');
});

test('Node that is only here is not found, whatever this program has on its own search path', unix, async context => {
  const { env } = await home(context, alone);
  assert.equal((await nodeMissing(env, { platform: 'linux' })).where, 'everywhere');
});

test('Node that loads when it is first typed is not found', unix, async context => {
  const { env } = await home(context, `${alone}\nnode() { PATH="$BIN:$PATH" command node "$@"; }`);
  assert.equal((await nodeMissing(env, { platform: 'linux' })).where, 'everywhere');
});

test('a login shell without Node is named: an editor and a Mac terminal start one', unix, async context => {
  for (const [kind, linux, mac] of [['-ilc', 'nowhere', 'nowhere'], ['-ic', 'editor', 'everywhere']]) {
    const { env } = await home(context, `${alone}\n[ "$options" = ${kind} ] && PATH="$BIN"`);
    assert.equal((await nodeMissing(env, { platform: 'linux' })).where, linux, kind);
    assert.equal((await nodeMissing(env, { platform: 'darwin' })).where, mac, kind);
  }
});

test('a folder called node and a file that cannot run do not count', unix, async context => {
  const { env, folder } = await home(context, 'PATH="$HOME/a:$HOME/b"');
  await mkdir(join(folder, 'a/node'), { recursive: true });
  await mkdir(join(folder, 'b'));
  await writeFile(join(folder, 'b/node'), '', { mode: 0o644 });
  assert.equal((await nodeMissing(env, { platform: 'linux' })).where, 'everywhere');
});

test('a Node that is too old for the plugin counts as missing, and its version is named', unix, async context => {
  const old = `mkdir -p "$HOME/old" "$HOME/odd"
printf '#!/bin/sh\\necho v16.20.2 false\\n' > "$HOME/old/node"; printf '#!/bin/sh\\nexit 1\\n' > "$HOME/odd/node"
chmod 755 "$HOME/old/node" "$HOME/odd/node"\n`;
  const at = async (start, platform = 'linux') => nodeMissing((await home(context, old + start)).env, { platform });
  assert.deepEqual(await at('PATH="$HOME/old:$BIN"'), { where: 'everywhere', version: '16.20.2' });
  assert.deepEqual(await at('PATH="$BIN:$HOME/old"'), { where: 'nowhere', version: undefined });
  const editor = '[ "$options" = -ic ] && PATH="$BIN" || PATH="$HOME/old"';
  assert.deepEqual(await at(editor), { where: 'editor', version: '16.20.2' });
  assert.deepEqual(await at(editor, 'darwin'), { where: 'everywhere', version: '16.20.2' });
  // The version alone says little: 18.16 and 20.2 have no AbortSignal.any, 18.17 and 20.3 do. This Node answers for itself.
  assert.deepEqual(await at('printf \'#!/bin/sh\\nshift; exec "%s" -p "delete AbortSignal.any; $1"\\n\' "$BIN/node" > "$HOME/old/node"; PATH="$HOME/old"'),
    { where: 'everywhere', version: process.version.slice(1) });
  // Another program of that name may refuse to answer here. That proves nothing.
  assert.equal((await at('PATH="$HOME/odd"')).where, 'nowhere');
});

test('what a start file prints, asks or changes does not matter', unix, async context => {
  const { env } = await home(context, 'echo "hello @@"; echo "PATH=/x"; read answer; PATH="$BIN"; cd /');
  assert.equal((await nodeMissing(env, { platform: 'linux' })).where, 'nowhere');
});

test('a shell that gives no answer says nothing, and nothing of it stays', unix, async context => {
  const { env, folder } = await home(context, '(sleep 2; touch "$HOME/late") &\nsleep 30');
  const from = performance.now();
  assert.equal(await nodeMissing(env, { limitMs: 500 }), undefined);
  assert.ok(performance.now() - from < 2_000);
  await pause(2_200);
  assert.equal(existsSync(join(folder, 'late')), false);
  const failing = await home(context, 'exit 3');
  assert.equal(await nodeMissing(failing.env), undefined);
  assert.equal(await nodeMissing({ ...failing.env, SHELL: join(failing.folder, 'gone') }), undefined);
});

test('the shell does not see this environment and has no terminal to take', unix, async context => {
  const { env, folder } = await home(context, 'env > "$HOME/seen"; [ -t 0 ] && touch "$HOME/terminal"; PATH="$BIN"');
  assert.equal((await nodeMissing({ ...env, OPENAI_API_KEY: 'synthetic', NVM_BIN: '/x' })).where, 'nowhere');
  const seen = await readFile(join(folder, 'seen'), 'utf8');
  assert.doesNotMatch(seen, /synthetic|NVM_BIN/u);
  assert.equal(existsSync(join(folder, 'terminal')), false);
});

test('Windows, a missing shell and a relative shell are left alone', async () => {
  assert.equal(await nodeMissing({ HOME: '/x', SHELL: '/bin/sh' }, { platform: 'win32' }), undefined);
  assert.equal(await nodeMissing({ HOME: '/x' }, { platform: 'linux' }), undefined);
  assert.equal(await nodeMissing({ HOME: '/x', SHELL: 'sh' }, { platform: 'linux' }), undefined);
});

test('the line to paste fits the shell', unix, async context => {
  const { folder: HOME } = await home(context, '');
  const line = (shell, platform = 'linux', { execPath = '/home/someone/.nvm/versions/node/v22.16.0/bin/node', missing = 'everywhere' } = {}) =>
    nodePathAdvice({ SHELL: shell, HOME }, { t, platform, execPath, missing });
  const folder = '/home/someone/.nvm/versions/node/v22.16.0/bin', add = `printf '\\nexport PATH="${folder}:$PATH"\\n' `;
  assert.equal(await line('/usr/bin/zsh'), add + '>> ~/.zshrc');
  assert.equal(await line('/bin/bash'), add + '| tee -a ~/.bashrc ~/.profile');
  assert.equal(await line('/bin/bash', 'linux', { missing: 'editor' }), add + '>> ~/.profile');
  assert.equal(await line('/bin/bash', 'darwin'), add + '>> ~/.bash_profile');
  // A login bash reads one file only, so the line goes into the one in use.
  for (const name of ['.profile', '.bash_login', '.bash_profile']) {
    await writeFile(join(HOME, name), '');
    assert.equal(await line('/bin/bash'), add + '| tee -a ~/.bashrc ~/' + name);
    assert.equal(await line('/bin/bash', 'darwin'), add + '>> ~/' + name);
  }
  assert.equal(await line('/usr/bin/fish'), `fish_add_path '${folder}'`);
  for (const other of ['/bin/tcsh', undefined]) assert.equal(await line(other), t('node_path_folder', { directory: folder }));
  // A folder name that a shell would read as code is only shown.
  for (const execPath of ['/a$(b)/node', '/a`b`/node', `/a'b/node`, '/a"b/node', '/a\nb/node'])
    assert.doesNotMatch(await line('/bin/bash', 'linux', { execPath }), />>|tee/u);
});

test('the pasted line makes both kinds of shell find Node', { skip: process.platform !== 'linux' && 'Start files differ' }, async context => {
  const { folder, bin, env } = await home(context, '');
  const person = { ...env, SHELL: '/bin/bash' };
  const paste = async missing => execFileSync('/bin/bash', ['-c', await nodePathAdvice(person, { t, missing, platform: 'linux', execPath: join(bin, 'node') })],
    { env: { HOME: folder, PATH: '/usr/bin:/bin' } });
  await writeFile(join(folder, '.bashrc'), 'export EDITOR=vim'); // No line break at the end.
  await paste('everywhere');
  const start = name => readFile(join(folder, name), 'utf8');
  assert.equal(await start('.bashrc'), `export EDITOR=vim\nexport PATH="${bin}:$PATH"\n`);
  assert.equal(await start('.profile'), `\nexport PATH="${bin}:$PATH"\n`);
  await rm(join(folder, '.bashrc'));
  await rm(join(folder, '.profile'));
  await paste('editor');
  await assert.rejects(start('.bashrc'));
  assert.equal(await start('.profile'), `\nexport PATH="${bin}:$PATH"\n`);
  assert.equal((await nodeMissing(person, { platform: 'linux' })).where, 'nowhere');
});

test('after setup, the line is shown only when Node is missing, and nothing waits without a terminal', unix, async context => {
  const editor = `${alone}\n[ "$options" = -ic ] && PATH="$BIN"`;
  for (const [start, note, end] of [[alone, /new terminals and editors cannot/u, /\| tee -a ~\/\.bashrc ~\/\.profile$/u],
    ['mkdir "$HOME/o"; printf "#!/bin/sh\\necho v16.20.2 false\\n" > "$HOME/o/node"; chmod 755 "$HOME/o/node"; PATH="$HOME/o"',
      /editors use Node 16\.20\.2, and Cairn needs 22\.16 or later/u, /\| tee -a/u],
    [editor, /editors such as VS Code cannot find Node/u, />> ~\/\.profile$/u], ['PATH="$BIN"'], ['exit 3']]) {
    const { env } = await home(context, start, 'bash');
    const lines = [];
    // The writer of setup breaks lines at 80 columns. The line to paste is longer and stays whole.
    await afterClaudeSetup({ write: terminalWriter(line => lines.push(line)), t, since: Date.now() },
      { env, platform: 'linux', interactive: false });
    if (!note) { assert.deepEqual(lines, []); continue; }
    assert.match(lines.join(' ').replace(/\s+/gu, ' '), note, start);
    assert.equal(lines.filter(line => /^printf '\\nexport PATH="[^"]+:\$PATH"\\n' /u.test(line) && end.test(line)).length, 1, start);
  }
});
