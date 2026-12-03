/** Maintenance for the reference event-store adapter. */
import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey } from 'node:crypto';
import { JsonlEventStore } from '../src/events.mjs';
import { die, parseArgs, usage, wantsHelp } from './lib/cli.mjs';

export async function run(argv) {
  if (wantsHelp(argv) || argv.length === 0) {
    console.log(usage({
      summary: 'Verify event chains, compute a Merkle root, or maintain archive indexes.',
      usage: 'ssss events <verify|root|index> <vault> [options]',
      options: [
        ['--check', 'Index only. Report archive count, bytes and index status without writing.'],
        ['--workspace <id>', 'Select a workspace. Root defaults to default. Other commands cover the vault.'],
        ['--event-log-dir <dir>', 'Use a custom event directory. The default is <vault>/.events.'],
        ['--from <bound> --to <bound>', 'Root only. Use ISO time bounds [from, to) or inclusive sequence numbers.'],
        ['--public-key <id>=<PEM file>', 'Require valid signatures on v2 events. Repeat to supply multiple Ed25519 public keys.'],
      ],
      examples: [
        'ssss events verify ./vault --workspace default',
        'ssss events root ./vault --from 2026-12-01 --to 2026-12-02',
        'ssss events index ./vault --check',
      ],
    }));
    return;
  }
  const { positionals, flags } = parseArgs(argv, { booleans: ['check'], multi: ['public-key'] });
  const [verb, vault] = positionals;
  if (!['verify', 'root', 'index'].includes(verb) || !vault || positionals.length !== 2) {
    die('Expected events <verify|root|index> <vault>.');
  }
  const allowed = ['workspace', 'event-log-dir'];
  if (verb === 'index') allowed.push('check');
  else allowed.push('public-key');
  if (verb === 'root') allowed.push('from', 'to');
  for (const [flag, value] of Object.entries(flags)) {
    const values = Array.isArray(value) ? value : [value];
    if (!allowed.includes(flag) || values.some((item) => !item || String(item).startsWith('--'))) {
      die(`Invalid option --${flag}.`);
    }
  }
  try {
    if (!fs.statSync(vault, { throwIfNoEntry: false })?.isDirectory()) die('The vault directory must exist.');
    const store = new JsonlEventStore(flags['event-log-dir'] || path.join(vault, '.events'), { createRoot: false });
    if (verb === 'index') {
      const report = store.maintainArchiveIndexes({ workspaceId: flags.workspace, check: flags.check });
      console.log(JSON.stringify(report));
      if (!report.current) process.exitCode = 1;
      return;
    }
    const keys = new Map();
    for (const binding of flags['public-key'] ?? []) {
      const separator = binding.indexOf('=');
      const id = binding.slice(0, separator);
      if (separator <= 0 || keys.has(id)) die('Expected a unique --public-key <id>=<PEM file>.');
      const pem = fs.readFileSync(binding.slice(separator + 1), 'utf8');
      if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) die('Expected an Ed25519 public PEM key.');
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ed25519') die('Expected an Ed25519 public PEM key.');
      keys.set(id, key);
    }
    const options = { workspaceId: flags.workspace, resolveKey: keys.size ? (id) => keys.get(id) : undefined };
    const report = verb === 'verify' ? await store.verify(options)
      : await store.merkleRoot({ ...options, from: flags.from, to: flags.to });
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch (error) { die(error.message); }
}
