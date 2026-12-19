import { lstatSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

export const home = () => join(homedir(), '.cairn-handoff');
export const clientOK = client => ['claude', 'codex'].includes(client);
export function check(condition) {
  if (!condition) throw new Error('Unavailable Cairn handoff');
}

export function privatePath(path, folder = false) {
  const stat = lstatSync(path);
  check(folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1);
  if (process.platform !== 'win32') check(stat.uid === process.getuid() && !(stat.mode & 0o077));
}

// Keep raw opens and closes outside the process that holds SQLite locks.
// Only first use needs a child. A concurrent creator may win the race.
const createEmptyFile = `
  import { openSync, closeSync } from 'node:fs';
  try { closeSync(openSync(process.argv[1], 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') process.exitCode = 1; }
`;

// Two databases keep the slow OAuth refresh lock out of the prompt hook.
// There is no message body, transcript, or filesystem path in the receipt log.
function open(name, create = true) {
  const path = join(home(), name);
  if (create) mkdirSync(home(), { mode: 0o700, recursive: true });
  privatePath(home(), true);
  try { privatePath(path); }
  catch (e) {
    if (!create || e.code !== 'ENOENT') throw e;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', createEmptyFile, '--', path],
      { windowsHide: true, stdio: 'ignore', timeout: 5000, env: {} });
    check(!child.error && child.status === 0);
    privatePath(path);
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1250; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF');
  return db;
}

export function readGrant(client) {
  try {
    const db = open('auth.sqlite', false);
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth'").get()) return;
      const row = db.prepare('SELECT data FROM auth WHERE id=1').get();
      if (!row) return;
      const saved = JSON.parse(row.data);
      check(/^[a-f0-9]{64}$/.test(saved.key));
      if (!client || (clientOK(client) && saved.clients.includes(client))) return saved;
    } finally { db.close(); }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// An OAuth issuer can rotate refresh tokens. Serialize across MCP processes
// and hooks, rereading the credential only after acquiring the write lock.
export async function updateGrant(fn) {
  const db = open('auth.sqlite');
  try {
    db.exec('PRAGMA busy_timeout=11000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS auth(id INTEGER PRIMARY KEY, data TEXT)');
    const row = db.prepare('SELECT data FROM auth WHERE id=1').get();
    const next = await fn(row && JSON.parse(row.data));
    db.prepare('INSERT OR REPLACE INTO auth(id,data) VALUES(1,?)').run(JSON.stringify(next));
    db.exec('COMMIT');
    return next;
  } finally { db.close(); }
}

export function scope(grant, client, session) {
  check(clientOK(client) && grant.clients.includes(client) && typeof session === 'string' &&
    /^[a-zA-Z0-9_.:-]{1,200}$/.test(session));
  return createHmac('sha256', Buffer.from(grant.key, 'hex')).update(client + '\0' + session).digest('hex');
}

export function receipts(fn) {
  const db = open('receipts.sqlite');
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS calls(use_id TEXT PRIMARY KEY, thread TEXT, tool TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS receipts(
        thread TEXT, id TEXT, request TEXT, expires INTEGER, seen INTEGER DEFAULT 0,
        monitor TEXT UNIQUE, stopped INTEGER DEFAULT 0, next_poll INTEGER DEFAULT 0, PRIMARY KEY(thread,id)
      );`);
    const now = Date.now();
    db.prepare('DELETE FROM calls WHERE expires<=?').run(now);
    db.prepare('DELETE FROM receipts WHERE expires<=?').run(now);
    const value = fn({
      // Share a 36/min background budget across assistants on this installation.
      // Explicit tool calls do not spend that budget.
      canPoll() {
        db.exec('CREATE TABLE IF NOT EXISTS checks(at INTEGER)');
        db.prepare('DELETE FROM checks WHERE at<=?').run(now - 60000);
        if (db.prepare('SELECT count(*) AS n FROM checks').get().n >= 36) return false;
        db.prepare('INSERT INTO checks VALUES(?)').run(now);
        return true;
      },
      // A Claude MCP worker can outlive /clear or /branch. Match the specific
      // tool invocation against the host hook's session instead of startup env.
      before(use, thread, tool) {
        // Never let ambiguous overlapping tool-use IDs pick the first chat.
        db.prepare(`INSERT INTO calls VALUES(?,?,?,?)
          ON CONFLICT(use_id) DO UPDATE SET thread=NULL`).run(use, thread, tool, now + 600_000);
      },
      consume(use, tool) {
        const row = db.prepare('DELETE FROM calls WHERE use_id=? AND tool=? RETURNING thread').get(use, tool);
        check(row?.thread);
        return row.thread;
      },
      save(thread, task, request, background) {
        const monitor = background ? randomUUID() : null;
        return db.prepare(`INSERT INTO receipts(thread,id,request,expires,monitor)
          VALUES(?,?,?,?,?) ON CONFLICT(thread,id) DO UPDATE SET
          monitor=COALESCE(receipts.monitor,excluded.monitor)
          RETURNING monitor`).get(thread, task.id, request, Date.parse(task.expiresAt), monitor).monitor;
      },
      task(monitor) {
        return db.prepare('SELECT * FROM receipts WHERE monitor=?').get(monitor);
      },
      find(thread, id) {
        return db.prepare('SELECT * FROM receipts WHERE thread=? AND id=?').get(thread, id);
      },
      // A background send initially exposes only the monitor. It still names
      // the assignment in its original thread after monitoring is stopped.
      resolve(thread, id) {
        const matches = db.prepare(`SELECT id FROM receipts
          WHERE thread=? AND (id=? OR monitor=?) LIMIT 2`).all(thread, id, id);
        return matches.length === 1 ? matches[0].id : undefined;
      },
      stop(monitor) {
        db.prepare('UPDATE receipts SET stopped=1 WHERE monitor=?').run(monitor);
      },
      seen(thread, id) {
        db.prepare('UPDATE receipts SET seen=1 WHERE thread=? AND id=?').run(thread, id);
      },
      byRequest(thread, request) {
        return db.prepare('SELECT * FROM receipts WHERE thread=? AND request=? AND seen=0').get(thread, request);
      },
      next(thread) {
        // Rotate through stalled tasks so a slow assistant cannot hide other replies.
        const row = db.prepare('SELECT * FROM receipts WHERE thread=? AND seen=0 AND stopped=0 ORDER BY next_poll, rowid LIMIT 1').get(thread);
        if (row) db.prepare('UPDATE receipts SET next_poll=? WHERE thread=? AND id=?').run(now, thread, row.id);
        return row;
      }
    });
    db.exec('COMMIT');
    return value;
  } finally { db.close(); }
}
