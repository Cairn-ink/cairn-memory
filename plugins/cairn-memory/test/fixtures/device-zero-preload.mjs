// What Node 22.12 to 22.16 and 24.0 to 24.1 do on new Windows versions: every
// path has device number 0, and an open file has the real one.
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { lstatSync } = fs, { lstat } = files;
fs.lstatSync = (...args) => Object.assign(lstatSync(...args), { dev: 0 });
files.lstat = async (...args) => Object.assign(await lstat(...args), { dev: 0 });
syncBuiltinESMExports();
