// Keyless walkthrough against the MCP server that setup registered for Claude Code:
// save, new process, find, read, inspect, correct, forget. Synthetic text only. recall_memory needs a model,
// so a keyless install answers it with model_not_configured; the walkthrough checks that answer too.
// Usage: node walk.mjs <report.json>. Needs @modelcontextprotocol/sdk@1 resolvable from this file.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const reportPath = process.argv[2];
const entry = JSON.parse(readFileSync(join(process.env.HOME, '.claude.json'), 'utf8')).mcpServers?.['cairn-local'];
const report = { node: process.versions.node, platform: process.platform, arch: process.arch, stages: [], status: 'failed' };
const nonce = randomUUID().slice(0, 8);
const first = `Synthetic walkthrough fact ${nonce}: the demo project color is teal.`;
const second = `Synthetic walkthrough fact ${nonce}: the demo project color is amber.`;

async function connect() {
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, ...(entry.env ?? {}) }, stderr: 'pipe' });
  const client = new Client({ name: 'cairn-published-walkthrough', version: '1' });
  await client.connect(transport);
  return client;
}
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.map(item => item.text ?? '').join('') ?? '';
  let value;
  try { value = JSON.parse(text); } catch { value = undefined; }
  return { isError: !!result.isError, text, value };
}
async function stage(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    report.stages.push({ name, ok: true, ms: Date.now() - started, ...(detail ? { detail } : {}) });
  } catch (error) {
    report.stages.push({ name, ok: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 2000) });
    throw error;
  }
}
const need = (condition, message) => { if (!condition) throw new Error(message); };

try {
  need(entry?.command && Array.isArray(entry.args), 'no cairn-local entry in ~/.claude.json');
  let id, revision;
  let client = await connect();
  await stage('list tools', async () => {
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    for (const tool of ['remember_memory', 'recall_memory', 'find_memory_candidates', 'read_memory_context',
      'inspect_memory', 'correct_memory', 'forget_memory']) need(names.includes(tool), `missing tool ${tool}`);
    return { tools: names };
  });
  await stage('save', async () => {
    const saved = await call(client, 'remember_memory', { content: first });
    need(saved.value?.ok === true, saved.text);
    ({ id, revision } = saved.value.value.memory);
    return { revision };
  });
  await client.close();

  client = await connect();
  const find = () => call(client, 'find_memory_candidates', { query: `${nonce} demo project color`, types: ['memory'], intent: 'current' });
  await stage('new process: find', async () => {
    const found = await find();
    need(found.value?.ok === true && found.text.includes(id), found.text);
  });
  await stage('keyless recall says no model', async () => {
    const recalled = await call(client, 'recall_memory', { query: `${nonce} demo project color` });
    need(recalled.value?.error?.code === 'model_not_configured', recalled.text);
  });
  await stage('read context', async () => {
    const read = await call(client, 'read_memory_context', { query: `${nonce} demo project color`, types: ['memory'], intent: 'current' });
    need(read.value?.ok === true && read.text.includes(first), read.text);
  });
  await stage('inspect', async () => {
    const inspected = await call(client, 'inspect_memory', { memoryId: id });
    need(inspected.value?.ok === true && inspected.text.includes(first), inspected.text);
  });
  await stage('correct', async () => {
    const corrected = await call(client, 'correct_memory', { memoryId: id, expectedRevision: revision, content: second });
    need(corrected.value?.ok === true, corrected.text);
    const inspected = await call(client, 'inspect_memory', { memoryId: id });
    need(inspected.value?.ok === true && inspected.text.includes(second), inspected.text);
    const read = await call(client, 'read_memory_context', { query: `${nonce} demo project color`, types: ['memory'], intent: 'current' });
    need(read.text.includes(second) && !read.text.includes(first), read.text);
    revision = corrected.value.value?.memory?.revision ?? revision + 1;
    return { revision };
  });
  await stage('forget', async () => {
    const forgotten = await call(client, 'forget_memory', { memoryId: id, expectedRevision: revision });
    need(forgotten.value?.ok === true, forgotten.text);
    const found = await find();
    need(found.value?.ok === true && !found.text.includes(id), found.text);
    const read = await call(client, 'read_memory_context', { query: `${nonce} demo project color`, types: ['memory'], intent: 'current' });
    need(!read.text.includes(nonce), read.text);
  });
  await client.close();
  report.status = 'passed';
} catch (error) {
  report.error = String(error?.message ?? error).slice(0, 2000);
} finally {
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, stages: report.stages.map(s => `${s.name}:${s.ok ? 'ok' : 'FAIL'}:${s.ms}ms`) }));
  process.exit(report.status === 'passed' ? 0 : 1);
}
