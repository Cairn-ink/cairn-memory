import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkout, commands, header, key, orders, run } from '../../packages/setup/test/capture-decision-model.mjs';

const { values } = parseArgs({ options: {
  known: { type: 'boolean' }, singles: { type: 'boolean' },
  state: { type: 'string' }, tools: { type: 'string' }, list: { type: 'boolean' },
  installer: { type: 'string' }, out: { type: 'string' }, minutes: { type: 'string' },
} });
if (values.state !== undefined && !/^(?:[1-9]|1[0-3])$/.test(values.state)) throw Error('Expected --state 1 through 13');
if (values.tools !== undefined && !/^[12]$/.test(values.tools)) throw Error('Expected --tools 1 or 2');
const minutes = values.minutes === undefined ? Infinity : Number(values.minutes);
if (!(minutes > 0)) throw Error('Expected positive --minutes');
const selection = orders({ known: values.known, singles: values.singles, state: Number(values.state), tools: Number(values.tools) });
if (!selection.length) throw Error('No such tool count for this state');
console.error('Orders generated and checked against tables: ' + selection.length);
// Include the bundled runtime and archives, even in a shallow or dirty checkout.
function fingerprint(root) {
  const hash = createHash('sha256');
  function visit(relative) {
    const entries = readdirSync(join(root, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (/held|sealed|untouched|withheld|a89/i.test(entry.name) || entry.name === 'node_modules' ||
          /^\.env(?:\.|$)|^\.npmrc$/.test(entry.name)) continue;
      const path = join(relative, entry.name);
      // The model is supplied by this runner, never loaded from --installer.
      if (path === 'packages/setup/test/capture-decision-model.mjs') continue;
      if (entry.isDirectory()) visit(path);
      else {
        if (!entry.isFile()) throw Error('Unexpected installer entry ' + path);
        const data = readFileSync(join(root, path));
        hash.update(JSON.stringify([path, data.length])).update(data);
      }
    }
  }
  visit('packages/setup');
  visit('packaging');
  return hash.digest('hex');
}

if (values.list) {
  for (const {state, tools, first, second} of selection) {
    console.log([state, tools, commands[first], commands[second] ?? ''].join('\t'));
  }
} else {
  const installer = values.installer ? resolve(values.installer) : checkout;
  const completed = new Map();
  let emit;
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    const file = join(values.out, 'results.tsv');
    const identity = ['# installer-sha256', fingerprint(installer), 'node', process.version].join('\t');
    if (!existsSync(file)) writeFileSync(file, identity + '\n' + header + '\n', { flag: 'wx' });
    const [metadata, columns, ...lines] = readFileSync(file, 'utf8').trimEnd().split('\n');
    if (metadata !== identity) throw Error('Installer or Node version differs from results.tsv');
    if (columns !== header) throw Error('Wrong results format');
    for (const line of lines) {
      const [state, tools, first, second, exits, result, coverage, same, ms] = line.split('\t');
      const id = key({ state, tools, first, second });
      if (completed.has(id) || !['run', 'unchanged'].includes(coverage) || !result ||
          !/^\d+$/.test(ms) || !['yes', 'no', '-'].includes(same) ||
          !(second ? /^\d+,\d+$/ : /^\d+$/).test(exits)) throw Error('Invalid result ' + id);
      completed.set(id, { history: exits.split(','), issues: result === 'passed' ? [] : result.split(';'), coverage, same });
    }
    emit = line => appendFileSync(file, line + '\n');
  }
  process.exitCode = await run(selection, { completed, minutes, emit, installer });
}
