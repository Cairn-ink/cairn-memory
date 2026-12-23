// next-version.mjs <packages/setup of a scratch copy> <version>: what a release cut changes, so that a test can go from one release to the next:
// the version, and the one before it in the list of installers whose local store can be upgraded.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [folder, version] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/u.test(version ?? '')) throw new Error('usage: next-version.mjs <packages/setup> <version>');
const change = (file, from, to) => { const path = join(folder, file), text = readFileSync(path, 'utf8'); if (text.split(from).length !== 2) throw new Error(`${file}: ${from} is there ${text.split(from).length - 1} times`); writeFileSync(path, text.replace(from, to)); };
const before = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version;
change('package.json', `"version": "${before}"`, `"version": "${version}"`);
if (!readFileSync(join(folder, 'lib/local-cutover-eligibility.mjs'), 'utf8').includes(`'${before}'`)) change('lib/local-cutover-eligibility.mjs', ', installerVersion]', `, '${before}', installerVersion]`);
for (const lock of ['package-lock.json', 'npm-shrinkwrap.json']) if (existsSync(join(folder, lock))) console.log('also there:', lock);
console.log(`${before} -> ${version}`);
