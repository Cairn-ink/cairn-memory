import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findOwnGroup, othersCanWrite } from '../own-group.mjs';

const posix = typeof process.getuid === 'function';
const files = {
  group: 'root:x:0:\nadm:x:4:syslog,ana\ndocker:x:110:ana\nana:x:1000:\nben:x:1001:\n',
  passwd: 'root:x:0:0:root:/root:/bin/bash\nana:x:1000:1000:Ana,,,:/home/ana:/bin/bash\nben:x:1001:1001::/home/ben:/bin/sh\n',
  sources: '# comment\npasswd:         files systemd sss\ngroup:          files systemd sss\nhosts: files dns [!UNAVAIL=return]\n',
};
function check(change = {}, prepare) {
  const root = mkdtempSync(join(tmpdir(), 'cairn-own-group-'));
  try {
    const system = { platform: 'linux', owner: process.getuid(), directory: [join(root, 'nss'), join(root, 'sssd.conf')],
      user: () => ({ uid: 1000, real: 1000, ...change.user }), ...change.system };
    for (const name of ['group', 'passwd', 'sources']) {
      system[name] = join(root, name);
      const text = change[name] === undefined ? files[name] : change[name];
      if (text !== null) { writeFileSync(system[name], text, { mode: 0o644 }); chmodSync(system[name], 0o644); }
    }
    prepare?.(system);
    return findOwnGroup(system);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a group with the name of its only account is its own', { skip: !posix }, () => {
  assert.equal(check(), 1000);
  assert.equal(check({ group: files.group.replace('ana:x:1000:', 'ana:x:1000:ana') }), 1000);
  assert.equal(check({ sources: 'passwd: files\ngroup: files\n' }), 1000);
});

const refused = {
  'another member': { group: files.group.replace('ana:x:1000:', 'ana:x:1000:ben') },
  'another member after the account itself': { group: files.group.replace('ana:x:1000:', 'ana:x:1000:ana,ben') },
  'another account with the same main group': { passwd: files.passwd.replace('ben:x:1001:1001', 'ben:x:1001:1000') },
  'a second account with the same number': { passwd: files.passwd + 'ann:x:1000:1002::/home/ann:/bin/sh\n' },
  'a group with another name': { group: files.group.replace('ana:x:1000:', 'team:x:1000:') },
  'a name that differs only in case': { group: files.group.replace('ana:x:1000:', 'Ana:x:1000:') },
  'docker as the main group': { passwd: files.passwd.replace('1000:1000', '1000:110') },
  'two rows with the same number': { group: files.group + 'other:x:1000:\n' },
  'two rows with the same name': { group: files.group + 'ana:x:1005:\n' },
  'no row for the group': { group: files.group.replace('ana:x:1000:\n', '') },
  'no row for the account': { passwd: files.passwd.replace(/ana:.*\n/u, '') },
  'a missing group file': { group: null },
  'a missing account file': { passwd: null },
  'an empty group file': { group: '' },
  'a file that ends in the middle of a row': { group: files.group.slice(0, -1) },
  'a row that cannot be read': { group: files.group + 'broken\n' },
  'a number written another way': { group: files.group + 'other:x:01000:\n' },
  'accounts from an old network service': { passwd: files.passwd + '+::::::\n' },
  'another source of accounts': { sources: 'passwd: files ldap\ngroup: files\n' },
  'a rule in the list of sources': { sources: 'passwd: files\ngroup: files [SUCCESS=merge] systemd\n' },
  'a missing list of sources': { sources: null },
  'root': { user: { uid: 0, real: 0 } },
  'a changed user': { user: { real: 1001 } },
  'a Mac': { system: { platform: 'darwin' } },
};
for (const [name, change] of Object.entries(refused))
  test('no own group: ' + name, { skip: !posix }, () => assert.equal(check(change), undefined));

test('no own group: system files that others can write, do not own, or replaced by a link', { skip: !posix }, () => {
  for (const name of ['group', 'passwd', 'sources']) {
    assert.equal(check({}, system => chmodSync(system[name], 0o664)), undefined);
    assert.equal(check({}, system => { const link = system[name] + '-link'; symlinkSync(system[name], link); system[name] = link; }), undefined);
  }
  assert.equal(check({ system: { owner: process.getuid() + 1 } }), undefined);
});

test('no own group: a company directory runs, is set up, or cannot be looked at', { skip: !posix }, () => {
  for (const index of [0, 1]) assert.equal(check({}, system => writeFileSync(system.directory[index], '')), undefined);
  assert.equal(check({}, system => { system.directory[1] = join(system.group, 'sssd.conf'); }), undefined);
  // Without its name in the list of sources, nothing asks it.
  assert.equal(check({ sources: 'passwd: files\ngroup: files\n' }, system => writeFileSync(system.directory[1], '')), 1000);
});

test('others can never write; a group can only when it is the own one', { skip: !posix }, () => {
  const { gid } = process.getgid ? { gid: process.getgid() } : {};
  assert.equal(othersCanWrite({ mode: 0o40755, gid }), false);
  assert.equal(othersCanWrite({ mode: 0o100600, gid }), false);
  assert.equal(othersCanWrite({ mode: 0o40777, gid }), true);
  assert.equal(othersCanWrite({ mode: 0o40757, gid }), true);
  assert.equal(othersCanWrite({ mode: 0o40775, gid: gid + 7 }), true);
  assert.equal(othersCanWrite({ mode: 0o40775n, gid: BigInt(gid + 7) }), true);
  const own = existsSync('/etc/group') ? findOwnGroup() : undefined;
  assert.equal(othersCanWrite({ mode: 0o40775, gid }), own !== gid);
  assert.equal(othersCanWrite({ mode: 0o40775n, gid: BigInt(gid) }), own !== gid);
});
