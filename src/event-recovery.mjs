/** Explicit offline maintenance for a legacy v1 suffix after an intact v2 chain.
 * Never relaxes the normal verifier or represents legacy events as authenticated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { assertEventWorkspace, sha256 } from './event-chain.mjs';
import { JsonlEventStore } from './events.mjs';
import { withFileLock } from './file-lock.mjs';
import { fsyncDirectory, writeFileSyncDurable } from './durable-fs.mjs';

const chainFields = ['seq', 'prev_hash', 'event_hash', 'signature', 'migration_provenance'];
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function requireCondition(ok, message) { if (!ok) throw new Error(message); }
function capture(root, workspaceId) {
  const active = `${workspaceId}.jsonl`;
  const prefix = `${workspaceId}.`;
  const names = fs.readdirSync(root).filter(name => name === active ||
    (name.startsWith(prefix) && /^\d+\.jsonl(?:\.index\.json)?$/.test(name.slice(prefix.length)))).sort();
  requireCondition(names.includes(active), 'Active event log is missing.');
  const files = names.map(name => {
    const file = path.join(root, name);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      requireCondition(stat.isFile(), 'Recovery requires regular event files.');
      const bytes = fs.readFileSync(fd);
      const after = fs.fstatSync(fd);
      requireCondition(stat.size === after.size && stat.mtimeMs === after.mtimeMs && bytes.length === stat.size,
        'Event log changed during recovery snapshot.');
      if (name.endsWith('.jsonl') && bytes.length) {
        const firstEnd = bytes.indexOf(10);
        const first = JSON.parse(decoder.decode(firstEnd < 0 ? bytes : bytes.subarray(0, firstEnd)));
        requireCondition(first.workspace_id === workspaceId, 'Ambiguous numbered workspace; recovery refused.');
      }
      return { name, bytes, info: { name, bytes: bytes.length, sha256: sha256(bytes),
        mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid, mtime: stat.mtime.toISOString() } };
    } finally { fs.closeSync(fd); }
  });
  const manifest = files.map(file => file.info);
  return { files, manifest, fingerprint: sha256(JSON.stringify(manifest)) };
}
function copySnapshot(snapshot, dest) {
  for (const {name, bytes} of snapshot.files) writeFileSyncDurable(path.join(dest, name), bytes);
  fsyncDirectory(dest);
}
function saveJson(file, data) {
  writeFileSyncDurable(file, JSON.stringify(data, null, 2) + '\n');
}

/** Plan by default. Apply only during owner-controlled maintenance, after writers are quiesced. */
export async function recoverLegacyTail({root, workspaceId, apply = false, expectedFingerprint, backupDir}) {
  assertEventWorkspace(workspaceId);
  root = fs.realpathSync(root);
  requireCondition(fs.statSync(root).isDirectory(), 'Event directory is missing.');
  requireCondition(!apply || (/^[a-f0-9]{64}$/.test(expectedFingerprint || '') && backupDir),
    'Apply requires the exact plan fingerprint and a new backup directory.');
  const active = `${workspaceId}.jsonl`;
  const live = path.join(root, active);
  return withFileLock(`${live}.lock`, async () => {
    const snapshot = capture(root, workspaceId);
    if (apply) requireCondition(snapshot.fingerprint === expectedFingerprint, 'Source fingerprint changed; re-plan recovery.');
    const trial = fs.mkdtempSync(path.join(os.tmpdir(), 'ssss-legacy-recovery-'));
    try {
      copySnapshot(snapshot, trial);
      const verify = () => new JsonlEventStore(trial, {createRoot: false}).verify({workspaceId});
      const before = await verify();
      requireCondition(!before.ok && before.first_break?.code === 'legacy_after_chain_start' &&
        before.first_break.file === active && before.signed === 0,
        'Only an unsigned v2 chain followed by a legacy suffix in the active log is recoverable.');
      const original = snapshot.files.find(file => file.name === active);
      const lines = decoder.decode(original.bytes).split('\n');
      requireCondition(lines.pop() === '', 'Unterminated legacy suffix; recovery refused.');
      const index = before.first_break.line - 1;
      const suffix = lines.slice(index);
      const prefixBytes = Buffer.from(lines.slice(0,index).join('\n') + '\n');
      requireCondition(index > 0 && suffix.length > 0 && original.bytes.subarray(0,prefixBytes.length).equals(prefixBytes),
        'Invalid original event prefix.');
      const records = suffix.map((line) => JSON.parse(line));
      requireCondition(records.every(e => e.schema_version === 1 && e.workspace_id === workspaceId &&
        typeof e.event_id === 'string' && e.event_id && !chainFields.some(key => Object.hasOwn(e,key))),
        'Recovery only accepts a complete legacy-only suffix without chain or provenance fields.');
      const trialFile = path.join(trial,active);
      fs.writeFileSync(trialFile,prefixBytes);
      const store = new JsonlEventStore(trial,{createRoot:false,maxBytes:0});
      const prefix = await store.verify({workspaceId});
      requireCondition(prefix.ok && prefix.events === before.events && prefix.signed === 0 &&
        prefix.events > prefix.legacy,'Original v2 prefix does not verify.');
      const recoveredAt = new Date().toISOString();
      const recovered = [];
      for (const [i, originalEvent] of records.entries()) {
        const provenance = {
          kind:'legacy_tail_recovery', original_schema_version:1,
          original_record_sha256:sha256(Buffer.from(suffix[i]+'\n')),
          original_snapshot_sha256:snapshot.fingerprint, original_file:active,
          original_line:index+i+1, recovered_at:recoveredAt, historical_authentication:'unverified',
        };
        const event = await store.append({...originalEvent,migration_provenance:provenance});
        const {schema_version, seq, prev_hash, event_hash, migration_provenance, ...body} = event;
        const {schema_version: originalVersion,...originalBody} = originalEvent;
        requireCondition(schema_version === 2 && isDeepStrictEqual(body,originalBody) &&
          isDeepStrictEqual(migration_provenance,provenance) && seq === prefix.events-prefix.legacy+i+1,
          'Recovered event did not preserve its original contents.');
        recovered.push({event_id:event.event_id,seq,original_record_sha256:provenance.original_record_sha256,event_hash});
      }
      const after = await verify();
      const replacement = fs.readFileSync(trialFile);
      requireCondition(after.ok && after.events === before.events+records.length &&
        after.legacy === before.legacy && after.signed === 0 &&
        replacement.subarray(0,prefixBytes.length).equals(prefixBytes),'Recovered history failed verification.');
      requireCondition(capture(root,workspaceId).fingerprint === snapshot.fingerprint,'Live snapshot changed during trial.');
      const report = {ok:true, applied:false, workspace_id:workspaceId, source_fingerprint:snapshot.fingerprint,
        before,after,recovered,original_files:snapshot.manifest,preserved_active_prefix_bytes:prefixBytes.length,
        replacement_sha256:sha256(replacement),historical_authentication:'unverified'};
      if (!apply) return report;
      // Backup must be new, private, and outside the event directory.
      const backup = path.join(fs.realpathSync(path.dirname(path.resolve(backupDir))),path.basename(backupDir));
      requireCondition(backup !== root && !backup.startsWith(root+path.sep),'Backup must be outside the event directory.');
      fs.mkdirSync(backup,{mode:0o700});
      copySnapshot(snapshot,backup);
      saveJson(path.join(backup,'recovery-plan.json'),report);
      fsyncDirectory(backup);
      fsyncDirectory(path.dirname(backup));
      for (const file of snapshot.files) requireCondition(sha256(fs.readFileSync(path.join(backup,file.name))) === file.info.sha256,
        'Original backup hash mismatch.');
      // Only the malformed active log is replaced; all valid original bytes remain
      // in the backup. Publish atomically under the normal event append lock.
      const temp = path.join(root,`.${active}.recovery-${randomUUID()}.tmp`);
      try {
        writeFileSyncDurable(temp,replacement,original.info.mode);
        fs.chmodSync(temp,original.info.mode);
        requireCondition(capture(root,workspaceId).fingerprint === snapshot.fingerprint,'Live snapshot changed before commit.');
        fs.renameSync(temp,live);
        fsyncDirectory(root);
      } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      const verified = await new JsonlEventStore(root,{createRoot:false}).verify({workspaceId});
      requireCondition(verified.ok && verified.events === after.events && sha256(fs.readFileSync(live)) === report.replacement_sha256,
        'Post-commit verification failed; preserve backup and investigate.');
      const receipt = {...report, applied:true, backup, verified, committed_at:new Date().toISOString()};
      saveJson(path.join(backup,'recovery-receipt.json'),receipt);
      fsyncDirectory(backup);
      return receipt;
    } finally { fs.rmSync(trial,{recursive:true,force:true}); }
  });
}
