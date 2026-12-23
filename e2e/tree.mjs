// tree.mjs <Codex home> <out.json>: which program started the manager of each background server. Fixed words only, never arguments.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const [home, out] = process.argv.slice(2), rows = new Map(spawnSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\n')
  .map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)).filter(Boolean).map(([, pid, parent, args]) => [Number(pid), { parent: Number(parent), words: args.split(' ').filter(Boolean) }]));
const known = ['app-server', 'exec', 'e', 'resume', 'fork', '--no-daemon'], tell = row => row && { program: basename(row.words[0] ?? ''), word: known.includes(row.words[1]) ? row.words[1] : row.words.length > 1 ? 'text' : '' };
const managers = [...rows.values()].filter(({ words }) => words[0]?.startsWith(home) && words.slice(1, 4).join(' ') === 'app-server daemon pid-update-loop');
writeFileSync(out, JSON.stringify(managers.map(({ parent }) => tell(rows.get(parent)) ?? { program: 'ended', word: '' })));
