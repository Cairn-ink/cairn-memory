// In place of the installed entry, only when nothing was saved: writes down where a hook stops. No text of a conversation.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [config, event, task] = process.argv.slice(2), log = join(dirname(dirname(config)), 'debug.jsonl'), { runtime } = JSON.parse(readFileSync(config, 'utf8'));
const say = (...what) => appendFileSync(log, JSON.stringify([event, Math.round(process.uptime() * 1000), ...what]) + '\n'), load = file => import(pathToFileURL(join(runtime, 'integrations', file)).href);
const step = async (name, work, tell = value => typeof value) => { try { const value = await work(); say(name, 'ok', tell(value)); return value; } catch (error) { say(name, 'FAILED', error.code ?? '', String(error.stack).slice(0, 700)); } };
const [own, checks, state, windows] = await Promise.all(['codex/installed.mjs', 'codex/qualification.mjs', 'client/private-state.mjs', 'codex/running-host-windows.mjs'].map(load));
await step('personal folder', () => state.trustPersonalFolder());
await step('installation', () => own.readInstallation ? own.readInstallation(config) : state.privateRead(config));
const host = await step('look', () => checks.detectRunningHost(), value => value && { ...value, identity: Boolean(value.identity) });
await step('parents', () => windows.detectWindowsHost({ identity: checks.binaryIdentity }), Boolean);
await step('bound', () => checks.boundBinary(host), Boolean);
await step('verdict', () => checks.cachedQualification(config, host), value => value?.status);
const output = await step('whole hook', () => own.runInstalled(config, event, process.stdin, { signal: new AbortController().signal, recallDeadline: 9000, task }), value => String(value).length);
if (output) process.stdout.write(output);
say('end'); process.exit(0);
