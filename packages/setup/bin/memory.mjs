#!/usr/bin/env node
import { main } from '../lib/setup.mjs';

const progress = {};
process.exitCode = await main(process.argv.slice(2), { progress });
if (!process.exitCode && progress.firstMessage) await (await import('../lib/first-message.mjs')).afterClaudeSetup(progress.firstMessage);
