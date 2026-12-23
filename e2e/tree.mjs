// tree.mjs <Codex home> <out.json>: which program started each background server and its manager. Fixed words only, never arguments.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const [home, out] = process.argv.slice(2), rows = new Map(spawnSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\n')
  .map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)).filter(Boolean).map(([, pid, parent, args]) => [Number(pid), { parent: Number(parent), words: args.split(' ').filter(Boolean) }]));
const known = ['app-server', 'exec', 'e', 'resume', 'fork', '--no-daemon'], tell = row => row && { program: basename(row.words[0] ?? ''), word: known.includes(row.words[1]) ? row.words[1] : row.words.length > 1 ? 'text' : '' };
const own = [...rows.values()].filter(({ words }) => words[0]?.startsWith(home) && words[1] === 'app-server');
const by = match => own.filter(match).map(({ parent }) => tell(rows.get(parent)) ?? { program: 'ended', word: '' });
writeFileSync(out, JSON.stringify({ server: by(({ words }) => words.includes('--managed-daemon')), manager: by(({ words }) => words[2] === 'daemon' && words[3] === 'pid-update-loop') }));
