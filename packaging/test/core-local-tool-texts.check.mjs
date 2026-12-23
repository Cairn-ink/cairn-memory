import assert from 'node:assert/strict';
import test from 'node:test';
import { initialize, linkedCardTools, tools } from '../core-local/profile.mjs';

// Claude Code cuts a longer text off: at 2,048 characters before 2.1.296, at 4,096 since then.
test('Claude Code reads every text of the tools to its end', () => {
  for (const [name, text] of [['instructions', initialize.instructions],
    ...[...tools, ...linkedCardTools].map(({ name, description }) => [name, description])]) {
    assert.ok(text.length <= 2048, `${name}: ${text.length}`);
  }
});

// Codex shows its model only about the first 247 characters of the instructions.
test('the instructions begin with when to read memory', () => {
  const start = initialize.instructions.slice(0, 240);
  for (const text of ['call read_memory_context once', "before you start work in the user's project",
    'answer about them or earlier conversations', 'give advice']) assert.ok(start.includes(text), text);
});
