// A hook for a measurement: how long it takes to find the Codex above it. look-time.mjs <qualification.mjs of the installed runtime> <out>
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [file, out] = process.argv.slice(2), { detectRunningHost } = await import(pathToFileURL(file).href), began = performance.now(), host = await detectRunningHost();
appendFileSync(out, JSON.stringify([Math.round(performance.now() - began), Boolean(host)]) + '\n');
