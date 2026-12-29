import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { messages } from '../lib/messages.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';
import { readJSON } from './local-cutover-fix-support.mjs';

// One installation for both tools, and conversations that run whatever entries the settings have.
const { version } = readJSON(new URL('../package.json', import.meta.url));
export const nothingToSay = `Cairn.ink Memory ${version} Local cutover active. Restart your MCP clients.`;
export const names = { claude: 'Claude Code', codex: 'Codex' };
export const flat = text => text.trim().replace(/\s+/gu, ' ');
export const blocked = (client, reason) => `${names[client]} local capture: blocked (${reason}).`;
const line = (key, client) => flat(messages[key].en.replace('{client}', names[client]));
const putBack = (client, off = false) => [`uninstall --local --client ${client}`, `setup --local ${off ? '--no-capture' : '--capture'} --client ${client}`];
// Runs them as a person does after the screen has named them.
export const follow = (f, client, off) => { for (const command of putBack(client, off)) f.run(command.replace('uninstall --local', 'uninstall --local --yes')); };
// What the screens say about entries: which file, what to correct in it first, and the commands.
export const back = (f, { missing = [], changed = [], conflicts = [], tools = [...missing, ...changed], off = [], started = false }) => [
  ...missing.flatMap(client => [blocked(client, 'configuration_changed'), line('local_capture_entries_missing', client), f.native[client]]),
  ...changed.flatMap(client => [line('local_cutover_entries_changed', client), f.native[client]]),
  ...conflicts.flatMap(client => [line('local_capture_entries_conflict', client), f.native[client]]),
  line('local_capture_entries_back'), ...[...started ? ['local-cutover --abort'] : [], ...tools.flatMap(client => putBack(client, off.includes(client))), ...changed.length ? ['setup --local'] : []].map(command => 'npx @cairn-ink/memory ' + command),
].join(' ');

export function installation(t, { legacy = false, first: scope = '' } = {}) {
  const { path } = createTestWorkspace(t, { prefix: 'status-tells-' }), parent = join(path, 'home');
  mkdirSync(parent, { mode: 0o700 });
  const f = fixture(parent, checkout, join(path, 'compile'));
  const run = command => { const { status, stdout, stderr } = invoke(f, command); assert.equal(status, 0, stdout + stderr); return flat(stdout); };
  function conversation(client) {
    const codex = client === 'codex', session = randomUUID(), folder = join(f.home, codex ? '.codex/sessions' : '.claude/projects/synthetic'), transcript = join(folder, session + '.jsonl');
    const fire = (event, extra) => {
      const settings = existsSync(f.native[client]) ? JSON.parse(readFileSync(f.native[client], 'utf8') || '{}') : {};
      for (const { command } of (settings.hooks?.[event] ?? []).flatMap(group => group.hooks)) {
        const input = JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: event, ...extra });
        const [program, args] = codex ? [join(f.bin, 'codex'), ['run-hook', command]] : ['/bin/sh', ['-c', command]];
        spawnSync(program, args, { env: f.env, input, timeout: 45000 });
      }
    };
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(transcript, codex ? JSON.stringify({ type: 'session_meta', payload: { id: session, cli_version: '0.162.0', history_mode: 'paginated',
      source: 'cli', originator: 'codex-tui' } }) + '\n' : '', { mode: 0o600 });
    fire('SessionStart', { source: 'startup' });
    return { say(text) {
      fire('UserPromptSubmit');
      const id = randomUUID(), timestamp = new Date().toISOString(), content = [{ type: 'text', text }];
      appendFileSync(transcript, JSON.stringify(codex ? { type: 'event_msg', timestamp, payload: { type: 'item_completed', thread_id: session, turn_id: id,
        item: { type: 'UserMessage', id, content } } } : { type: 'user', timestamp, uuid: id, promptSource: 'typed', message: { role: 'user', content } }) + '\n');
      fire('Stop');
      return saved().includes(text);
    } };
  }
  function saved() {
    const data = join(f.root, 'data');
    return readdirSync(data).filter(name => name.endsWith('.sqlite')).flatMap(name => {
      const db = new DatabaseSync(join(data, name), { readOnly: true });
      // The earlier engine keeps them in the other table.
      try { return ['SELECT content FROM cairn_raw_messages', 'SELECT CAST(sealed AS TEXT) AS content FROM raw_parts'].flatMap(sql => {
        try { return db.prepare(sql).all().map(row => row.content); } catch { return []; }
      }); }
      finally { db.close(); }
    }).join('\n');
  }
  const first = invoke(f, 'setup --local --capture' + scope, legacy);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  return { ...f, run, conversation, saved, sessions: join(f.root, 'capture/claude/state/sessions') };
}
