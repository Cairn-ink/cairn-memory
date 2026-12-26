// On Ubuntu and similar systems every account has a group of its own, and new
// files can be written by that group (umask 0002). Such a file is as safe as one
// only its owner can write, but only while nobody else is in the group.
// Anything unknown means no.
import { lstatSync, readFileSync } from 'node:fs';

const limit = 1048576;
const number = /^(?:0|[1-9][0-9]*)$/u;
const live = {
  platform: process.platform, group: '/etc/group', passwd: '/etc/passwd', sources: '/etc/nsswitch.conf',
  directory: ['/var/lib/sss/pipes/nss', '/etc/sssd/sssd.conf'], owner: 0, user: () => ({ uid: process.geteuid(), real: process.getuid() }),
};

function systemFile(path, uid) {
  const before = lstatSync(path);
  if (!before.isFile() || before.uid !== uid || before.mode & 0o022 || !before.size || before.size > limit) throw new Error('unknown');
  const text = readFileSync(path, 'utf8');
  const after = lstatSync(path);
  if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      Buffer.byteLength(text) !== before.size || !text.endsWith('\n')) throw new Error('unknown');
  return text.slice(0, -1).split('\n');
}

function rows(path, uid, fields, numeric) {
  return systemFile(path, uid).map(line => {
    const row = line.split(':');
    if (row.length !== fields || !/^[a-z0-9_]/iu.test(row[0]) || numeric.some(index => !number.test(row[index]))) throw new Error('unknown');
    return row;
  });
}

function absent(path) {
  try { lstatSync(path); return false; } catch (error) { return error.code === 'ENOENT'; }
}

// Accounts can also come from a company directory, which these files do not show.
// Many systems name its service (sss) without using it. It is in use when it runs or is set up.
function localAccountsOnly({ sources, directory, owner }) {
  const seen = new Set();
  for (const line of systemFile(sources, owner)) {
    const [, name, value] = /^\s*(passwd|group|initgroups)\s*:([^#]*)/u.exec(line) ?? [];
    if (!name) continue;
    if (seen.has(name)) return false;
    seen.add(name);
    const list = value.trim().split(/\s+/u);
    if (!list.includes('files') || !list.every(source => ['files', 'systemd', 'sss'].includes(source))) return false;
    if (list.includes('sss') && !directory.every(absent)) return false;
  }
  return seen.has('passwd') && seen.has('group');
}

/** The group only this account is in, or undefined. */
export function findOwnGroup(system = live) {
  try {
    if (system.platform !== 'linux') return undefined;
    const { uid, real } = system.user();
    if (!uid || uid !== real || !localAccountsOnly(system)) return undefined;
    const accounts = rows(system.passwd, system.owner, 7, [2, 3]);
    const mine = accounts.filter(row => row[2] === String(uid));
    if (mine.length !== 1) return undefined;
    const [name, , , group] = mine[0];
    if (accounts.some(row => row !== mine[0] && (row[0] === name || row[3] === group))) return undefined;
    const groups = rows(system.group, system.owner, 4, [2]).filter(row => row[0] === name || row[2] === group);
    if (groups.length !== 1 || groups[0][0] !== name || groups[0][2] !== group) return undefined;
    if (groups[0][3].split(',').some(member => member && member !== name)) return undefined;
    return Number(group);
  } catch { return undefined; }
}

let own;
/** Whether somebody other than the owner can write what `info` describes. */
export function othersCanWrite(info) {
  const mode = Number(info.mode);
  if (mode & 0o002) return true;
  if (!(mode & 0o020)) return false;
  own ??= { group: findOwnGroup() };
  return own.group === undefined || Number(info.gid) !== own.group;
}
