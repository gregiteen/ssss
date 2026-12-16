/** Maintenance for the reference event-store adapter. */
import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey } from 'node:crypto';
import { JsonlEventStore, compareEventReplicas, postQuantumEventResolver } from '../src/events.mjs';
import { recoverLegacyTail } from '../src/event-recovery.mjs';
import { die, parseArgs, usage, wantsHelp } from './lib/cli.mjs';

export async function run(argv) {
  if (wantsHelp(argv) || argv.length === 0) {
    console.log(usage({
      summary: 'Verify or compare event chains, compute a Merkle root, maintain archive indexes, or recover an unsigned legacy suffix.',
      usage: 'ssss events <verify|compare|root|index|recover-legacy-tail> <vault> [options]',
      options: [
        ['--check', 'Index only. Report archive count, bytes and index status without writing.'],
        ['--apply', 'Recovery only. Commit a verified plan during owner-controlled maintenance with writers quiesced.'],
        ['--expected-fingerprint <sha256>', 'Recovery apply only. Exact source fingerprint from a prior plan.'],
        ['--backup-dir <new-dir>', 'Recovery apply only. New private directory outside the event log for originals and receipts.'],
        ['--workspace <id>', 'Select a workspace. Root defaults to default. Other commands cover the vault.'],
        ['--event-log-dir <dir>', 'Use a custom event directory. The default is <vault>/.events.'],
        ['--from <bound> --to <bound>', 'Root only. Use ISO time bounds [from, to) or inclusive sequence numbers.'],
        ['--public-key <id>=<PEM file>', 'Require valid signatures on v2 events. Repeat to supply multiple ML-DSA-87 or legacy Ed25519 public keys.'],
        ['--require-post-quantum', 'Require ML-DSA-87 on every event; reject legacy prefixes; requires --public-key.'],
        ['--checkpoint <json-file>', 'Verify a trusted prior checkpoint; requires explicit --workspace.'],
        ['--peer-vault <dir>', 'Compare only. Read-only comparison with another vault; requires explicit --workspace.'],
      ],
      examples: [
        'ssss events verify ./vault --workspace default',
        'ssss events root ./vault --from 2026-12-01 --to 2026-12-02',
        'ssss events index ./vault --check',
        'ssss events recover-legacy-tail ./vault --workspace default',
      ],
    }));
    return;
  }
  if (argv.some(arg => arg.startsWith('--require-post-quantum='))) die('Use the bare --require-post-quantum switch.');
  if (argv.some(arg => arg.startsWith('--apply='))) die('Use the bare --apply switch; assigned values are not accepted.');
  const { positionals, flags } = parseArgs(argv, { booleans: ['check', 'apply', 'require-post-quantum'], multi: ['public-key'] });
  const [verb, vault] = positionals;
  if (!['verify', 'compare', 'root', 'index', 'recover-legacy-tail'].includes(verb) || !vault || positionals.length !== 2) {
    die('Expected events <verify|compare|root|index|recover-legacy-tail> <vault>.');
  }
  const allowed = ['workspace', 'event-log-dir'];
  if (verb === 'index') allowed.push('check');
  else if (verb === 'recover-legacy-tail') allowed.push('apply', 'expected-fingerprint', 'backup-dir');
  else allowed.push('public-key', 'checkpoint', 'require-post-quantum');
  if (verb === 'root') allowed.push('from', 'to');
  if (verb === 'compare') allowed.push('peer-vault');
  for (const [flag, value] of Object.entries(flags)) {
    const values = Array.isArray(value) ? value : [value];
    if (!allowed.includes(flag) || values.some((item) => !item || String(item).startsWith('--'))) {
      die(`Invalid option --${flag}.`);
    }
  }
  try {
    if (!fs.statSync(vault, { throwIfNoEntry: false })?.isDirectory()) die('The vault directory must exist.');
    const root = flags['event-log-dir'] || path.join(vault, '.events');
    if (verb === 'recover-legacy-tail') {
      if (!flags.workspace) die('Recovery requires an explicit --workspace.');
      if (!flags.apply && (flags['expected-fingerprint'] || flags['backup-dir'])) die('Apply options require --apply.');
      const report = await recoverLegacyTail({ root, workspaceId: flags.workspace, apply: flags.apply,
        expectedFingerprint: flags['expected-fingerprint'], backupDir: flags['backup-dir'] });
      console.log(JSON.stringify(report));
      return;
    }
    const store = new JsonlEventStore(root, { createRoot: false });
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
      if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) die('Expected an ML-DSA-87 or Ed25519 public PEM key.');
      const key = createPublicKey(pem);
      if (!['ml-dsa-87', 'ed25519'].includes(key.asymmetricKeyType)) die('Expected an ML-DSA-87 or Ed25519 public PEM key.');
      keys.set(id, key);
    }
    if (flags.checkpoint && !flags.workspace) die('Checkpoint verification requires explicit --workspace.');
    const expectedCheckpoint = flags.checkpoint ? JSON.parse(fs.readFileSync(flags.checkpoint, 'utf8')) : undefined;
    if (flags['require-post-quantum'] && !keys.size) die('Post-quantum verification requires --public-key.');
    const resolver = keys.size ? (id) => keys.get(id) : undefined;
    const options = { workspaceId: flags.workspace, expectedCheckpoint, requirePostQuantum: flags['require-post-quantum'] === true, resolveKey: flags['require-post-quantum'] ? postQuantumEventResolver(resolver) : resolver };
    let report;
    if (verb === 'compare') {
      if (!flags.workspace || !flags['peer-vault']) die('Comparison requires --workspace and --peer-vault.');
      if (!fs.statSync(flags['peer-vault'], { throwIfNoEntry: false })?.isDirectory()) die('The peer vault directory must exist.');
      const peer = new JsonlEventStore(path.join(flags['peer-vault'], '.events'), { createRoot: false });
      report = await compareEventReplicas(store, peer, options);
    } else {
      report = verb === 'verify' ? await store.verify(options)
        : await store.merkleRoot({ ...options, from: flags.from, to: flags.to });
    }
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch (error) { die(error.message); }
}
