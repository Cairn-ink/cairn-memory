import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { nodeMissing, nodePathAdvice } from './node-path.mjs';
import { DEFAULT_ENDPOINT } from './constants.mjs';

const answers = { ok: 'first_message_ok', rejected: 'first_message_rejected' };

/** Waits until the plugin runs in Claude Code for the first time after setup, and says what it finds.
 * The plugin notes each start and each answer from Cairn in its own data folder. This only reads that note:
 * it sends nothing and starts nothing.
 * @returns {Promise<'ok' | 'rejected' | 'unreachable' | 'started' | 'nothing' | 'left'>} what was seen last */
export async function waitForFirstMessage(env, { write, t, signal, since = Date.now(), platform = process.platform,
  advice, now = Date.now, sleep = ms => pause(ms, undefined, { signal }), limitMs = 300_000, stepMs = 1_000 }) {
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  if (!env.CLAUDE_CONFIG_DIR && !home) return 'left';
  const directory = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, '.claude');
  const path = join(directory, 'plugins', 'data', 'cairn-memory-cairn-memory', 'credential-state.json');
  const note = async () => {
    try {
      const { observed_at: started, auth, endpoint } = JSON.parse(await readFile(path, 'utf8'));
      // An answer to a request from before setup proves nothing about the new sign-in.
      if (!(Date.parse(started) >= since)) return {};
      return { started: true, outcome: Date.parse(auth?.at) >= since ? auth.outcome : undefined, endpoint };
    } catch { return {}; } // Not there yet, or being replaced.
  };
  write(t('first_message_wait'));
  let last = 'nothing';
  for (const end = now() + limitMs; now() < end;) {
    if (signal?.aborted) return 'left';
    const { started, outcome, endpoint } = await note();
    if (Object.hasOwn(answers, outcome ?? '')) {
      write(t(answers[outcome]));
      // Without its address, signing in again would move a person who uses another server to cairn.ink.
      const other = endpoint !== DEFAULT_ENDPOINT && /^https?:\/\/[\w.:[\]-]+$/u.test(endpoint) ? ` --endpoint "${endpoint}"` : '';
      if (outcome === 'rejected') write.literal('npx @cairn-ink/memory@latest setup --client claude --reauthorize' + other);
      return outcome;
    }
    // The next message can still arrive, so these two are said once and the waiting goes on.
    const next = outcome === 'unreachable' ? 'unreachable' : started && last === 'nothing' ? 'started' : last;
    if (next !== last) write(t('first_message_' + next));
    last = next;
    try { await sleep(stepMs); } catch { return 'left'; }
  }
  if (last === 'started') write(t('first_message_silent'));
  if (last === 'nothing') {
    write(t('first_message_nothing'));
    write.literal(advice);
    write(t('first_message_nothing_more'));
  }
  return last;
}

/** What setup still does when Claude Code is ready: it checks that Claude Code will find Node, and at a
 * terminal it waits until the plugin really runs. */
export async function afterClaudeSetup({ write, t, since }, { env = process.env, platform = process.platform,
  interactive = process.stdin.isTTY && process.stdout.isTTY && !env.CI } = {}) {
  const leaving = new AbortController();
  const leave = () => leaving.abort();
  process.once('SIGINT', leave);
  try {
    const missing = await nodeMissing(env, { platform, signal: leaving.signal });
    const advice = await nodePathAdvice(env, { t, platform, missing: missing?.where });
    if (['everywhere', 'editor'].includes(missing?.where)) {
      const problem = missing.version ? t('node_path_old', { version: missing.version }) : t('node_path_none');
      write(t(missing.where === 'editor' ? 'node_path_editor' : 'node_path_missing', { problem }));
      write.literal(advice); // A line to paste must stay whole.
    }
    if (interactive && !leaving.signal.aborted) await waitForFirstMessage(env, { write, t, since, platform, advice, signal: leaving.signal });
  } finally { process.off('SIGINT', leave); }
}
