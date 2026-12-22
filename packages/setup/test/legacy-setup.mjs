// Subprocess entry for tests whose starting point is a pre-upgrade v1 home.
import { main } from '../lib/setup.mjs';

process.exitCode = await main(process.argv.slice(2), { localFreshRoute: 'legacy' });
