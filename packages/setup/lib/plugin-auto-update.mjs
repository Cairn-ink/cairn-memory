import { join, resolve } from 'node:path';
import { merge, read } from './handoff-install.mjs';
import { parseStrictJSON } from './local-descriptor.mjs';

const name = 'cairn-memory';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
// Claude Code updates no plugin while one of these is set.
const switches = ['DISABLE_AUTOUPDATER', 'DISABLE_UPDATES', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];
const stopped = env => object(env) && switches.some(key => env[key] && !['0', 'false'].includes(String(env[key])));

/** Turns on Claude Code's own updates for our plugin, unless the person has chosen before.
 * Claude Code writes true or false when its menu is used, and nothing until then.
 * @returns {Promise<'on' | 'off' | 'failed' | undefined>} the state to report, or undefined when there is nothing to say */
export async function turnOnPluginUpdates(env, { platform = process.platform, signal } = {}) {
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  if (stopped(env) || !env.CLAUDE_CONFIG_DIR && !home) return;
  const directory = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, '.claude');
  const path = join(directory, 'settings.json');
  try {
    const known = JSON.parse(await read(join(directory, 'plugins', 'known_marketplaces.json')) ?? '{}')[name];
    if (!object(known?.source)) return;
    const parse = text => {
      parseStrictJSON(text || '{}'); // A key that is there twice would lose one of its values.
      const settings = JSON.parse(text || '{}');
      const markets = settings?.extraKnownMarketplaces ?? {};
      const entry = object(markets) ? markets[name] ?? { source: known.source } : undefined;
      if (!object(settings) || !object(entry)) throw new Error();
      return { settings, markets, entry, choice: entry.autoUpdate ?? known.autoUpdate };
    };
    const state = async () => {
      const { settings, choice } = parse(await read(path));
      return stopped(settings.env) ? 'stopped' : choice;
    };
    let choice = await state();
    if (choice === undefined) {
      await merge(path, text => {
        const { settings, markets, entry, choice } = parse(text);
        // The menu can be used while setup runs. That choice stays.
        if (choice !== undefined) return text;
        settings.extraKnownMarketplaces = { ...markets, [name]: { ...entry, autoUpdate: true } };
        return JSON.stringify(settings, null, 2) + '\n';
      }, signal, new Map());
      choice = await state();
    }
    return choice === 'stopped' ? undefined : choice === true ? 'on' : choice === false ? 'off' : 'failed';
  } catch (error) {
    if (signal?.aborted) throw error;
    return 'failed';
  }
}
