import { execFile, spawn } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

const mark = '@@cairn@@';
// What the plugin uses, and an old Node does not have. Setup itself needs a newer Node, which is often loaded only here.
const question = 'process.version + " " + (typeof fetch === "function" && typeof AbortSignal === "function" && typeof AbortSignal.any === "function")';

// The search path a new terminal and an editor get: the person's own shell, started with nothing of this one.
// npx may have loaded Node only here. The shell gets a session of its own, so it cannot take this terminal,
// and everything it started ends with it.
function searchPath(env, shell, options, { limitMs, signal }) {
  return new Promise(done => {
    const { HOME, USER, LOGNAME } = env;
    const child = spawn(shell, [options, `echo ${mark}; /usr/bin/printenv PATH; echo ${mark}`], {
      cwd: HOME, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: Object.fromEntries(Object.entries({ HOME, USER, LOGNAME, SHELL: shell, TERM: 'dumb',
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }).filter(([, value]) => value)),
    });
    let text = '';
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* It has ended. */ }
      child.stdout.destroy();
      done(text.split(mark)[1]?.trim() || undefined);
    };
    const timer = setTimeout(end, limitMs);
    signal?.addEventListener('abort', end, { once: true });
    child.on('error', end);
    child.stdout.on('data', data => {
      text += data;
      if (text.split(mark).length > 2 || text.length > 1_000_000) end();
    });
    child.on('close', end);
  });
}

async function findNode(path) {
  for (const directory of path.split(delimiter).filter(isAbsolute)) {
    const file = join(directory, 'node');
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch { /* Not in this one. */ }
  }
}

// Only a clear answer counts: a program that says nothing here is left alone.
const oldVersion = (file, env, path, signal) => new Promise(done => {
  execFile(file, ['-p', question], { cwd: env.HOME, env: { HOME: env.HOME, PATH: path }, timeout: 5_000, killSignal: 'SIGKILL', signal },
    (error, text) => done(/^v(\d+\.\d+\.\d+) false\s*$/u.exec(error ? '' : text)?.[1]));
});

/** Where Claude Code will not find a Node that the plugin can use when it is opened anew: 'everywhere', or only in an 'editor'.
 * Its plugins start with the command `node`. Without it, or with an old one, nothing is saved or found, and nothing says so.
 * @returns {Promise<{ where: 'everywhere' | 'editor' | 'nowhere', version?: string } | undefined>} the version of an old Node,
 * undefined when the shell gives no answer */
export async function nodeMissing(env, { platform = process.platform, limitMs = 10_000, signal } = {}) {
  const shell = env.SHELL;
  if (platform === 'win32' || !shell || !isAbsolute(shell) || !env.HOME) return;
  // Editors and Mac terminals start a login shell, terminals on Linux do not. They can read different files.
  // What a login shell finds, a Linux desktop hands on to its terminals.
  let version;
  for (const [options, missing] of [['-ilc', 'nowhere'], ...platform === 'darwin' ? [] : [['-ic', 'editor']]]) {
    const path = await searchPath(env, shell, options, { limitMs, signal });
    if (!path) return;
    const file = await findNode(path);
    const old = file && await oldVersion(file, env, path, signal);
    if (file && !old) return { where: missing, version };
    version ??= old;
  }
  return { where: 'everywhere', version };
}

// A login bash reads only the first of these. Making an earlier one would switch off the one in use.
async function loginFile(env, platform) {
  const names = ['.bash_profile', '.bash_login', '.profile'];
  for (const name of names) if (env.HOME && await stat(join(env.HOME, name)).catch(() => undefined)) return '~/' + name;
  return '~/' + (platform === 'darwin' ? names[0] : names[2]);
}

/** One line that lets new terminals and editors find the Node that is running now, or the folder to add for a shell we do not know. */
export async function nodePathAdvice(env, { t, missing, platform = process.platform, execPath = process.execPath }) {
  const directory = dirname(execPath), shell = basename(env.SHELL ?? '');
  // The file can end without a line break. The folder has none of the characters that printf reads.
  const line = `printf '\\nexport PATH="${directory}:$PATH"\\n' `;
  if (/^[\p{L}\p{N} /._@+-]+$/u.test(directory)) {
    if (shell === 'fish') return `fish_add_path '${directory}'`;
    if (shell === 'zsh') return line + '>> ~/.zshrc';
    if (shell === 'bash') {
      const login = await loginFile(env, platform);
      return line + (platform === 'darwin' || missing === 'editor' ? '>> ' + login : '| tee -a ~/.bashrc ' + login);
    }
  }
  return t('node_path_folder', { directory });
}
