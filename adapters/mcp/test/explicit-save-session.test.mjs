import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseConfiguration } from '../cli.mjs';

const parse = id => parseConfiguration(['--db', resolve('test.sqlite'), '--owner', 'owner', '--session', id]);

test('explicit receipts reject the reserved session prefix', () => {
  for (const id of ['mcp-save:x', 'mcp-save:']) {
    assert.throws(() => parse(id), { message: 'invalid_mcp_configuration' });
  }
});

test('other session IDs pass through unchanged', () => {
  for (const id of ['mcp-savex', 'x-mcp-save:', 'ordinary', 'MCP-SAVE:x']) {
    assert.equal(parse(id).sessionId, id);
  }
});
