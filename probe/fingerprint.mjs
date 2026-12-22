// The format evidence of the installed Codex program on this system, next to the value for Linux. Usage: node fingerprint.mjs <checked-out repository> <codex program>
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
const [repo, codex, transcript] = process.argv.slice(2).map(value => resolve(value)), folder = join(repo, 'integrations', 'codex');
let code = readFileSync(join(folder, 'schema-evidence.mjs'), 'utf8').replaceAll('\r\n', '\n');
const change = (from, to) => { if (code.split(from).length !== 2) throw new Error('not found once: ' + from); code = code.replace(from, () => to); };
if (process.platform === 'win32') {
  change("|| (info.mode&0o777)!==0o700 || info.uid!==process.getuid()", '');
  change("const env={HOME:home,CODEX_HOME:home,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'};", "const env={SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,USERPROFILE:home,HOME:home,CODEX_HOME:home,PATH:process.env.PATH};");
  change("const bytes=await readFile(binary);", "const raw=await readFile(binary);const bytes=Buffer.from(raw.toString('latin1').replaceAll('\\r\\n','\\n'),'latin1');");
}
const file = join(folder, 'schema-evidence.probe.mjs'); writeFileSync(file, code);
const { collectEvidence } = await import(pathToFileURL(file)), { fingerprint } = await import(pathToFileURL(join(folder, 'qualification.mjs')));
const t = performance.now();
try { const r = await collectEvidence(codex, join(mkdtempSync(join(tmpdir(), 'format-')), 'probe')); console.log(`FINGERPRINT ${process.platform}-${process.arch} ${r.version} ${fingerprint(r.evidence)} in ${Math.round(performance.now() - t)} ms`); }
catch (error) { console.log(`FINGERPRINT ${process.platform}-${process.arch} failed: ${error.message}`); }
if (process.argv[4]) { const { openLocalSource } = await import(pathToFileURL(join(repo, 'integrations', 'client', 'raw', 'local-source-open.mjs')));
  const t2 = performance.now(); try { const h = await openLocalSource(transcript), s = await h.stat(); await h.close(); console.log(`OPEN ok ${s.size} bytes in ${Math.round((performance.now() - t2) * 10) / 10} ms`); } catch (error) { console.log(`OPEN refused: ${error.message}`); } }
