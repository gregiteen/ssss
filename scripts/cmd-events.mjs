/** Maintenance for the reference event-store adapter. */
import fs from 'node:fs';
import path from 'node:path';
import { JsonlEventStore } from '../src/events.mjs';
import { die, parseArgs, usage, wantsHelp } from './lib/cli.mjs';

export async function run(argv) {
  if (wantsHelp(argv) || argv.length === 0) {
    console.log(usage({
      summary: 'Build or verify indexes for closed event-log segments.',
      usage: 'ssss events index <vault> [--check] [--workspace <id>] [--event-log-dir <dir>]',
      options: [
        ['--check', 'Report archive count, bytes and index status without writing.'],
        ['--workspace <id>', 'Limit maintenance to this workspace. The default covers the vault.'],
        ['--event-log-dir <dir>', 'Use a custom event directory. The default is <vault>/.events.'],
      ],
    }));
    return;
  }
  const { positionals, flags } = parseArgs(argv, { booleans: ['check'] });
  const [verb, vault] = positionals;
  if (verb !== 'index' || !vault || positionals.length !== 2) die('Expected events index <vault>.');
  for (const [flag, value] of Object.entries(flags)) {
    if (!['check', 'workspace', 'event-log-dir'].includes(flag) || !value || String(value).startsWith('--')) {
      die(`Invalid option --${flag}.`);
    }
  }
  try {
    if (!fs.statSync(vault, { throwIfNoEntry: false })?.isDirectory()) die('The vault directory must exist.');
    const store = new JsonlEventStore(flags['event-log-dir'] || path.join(vault, '.events'), { createRoot: false });
    const report = store.maintainArchiveIndexes({ workspaceId: flags.workspace, check: flags.check });
    console.log(JSON.stringify(report));
    if (!report.current) process.exitCode = 1;
  } catch (error) { die(error.message); }
}
