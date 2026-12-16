/** Read-only reconstruction of a verified workspace's document state.
 * The audit log commits to hashes, not document bytes. A trusted baseline and
 * an independently supplied content source are required for recovery.
 */
import { inspectEventChain, assertReplicaCheckpoint, sameReplicaCheckpoint } from './event-chain.mjs';
import { isSafeDocumentPath } from './registry.mjs';
import { bytesHash } from './vfs.mjs';
import { projectionHash } from './projections.mjs';

const HASH = /^sha256:[0-9a-f]{64}$/;
const MUTATIONS = new Set(['create', 'replace', 'patch', 'append', 'delete']);
function requireHash(hash) {
  if (typeof hash !== 'string' || hash.length !== 71 || !HASH.test(hash)) throw new Error('Invalid recovery content hash.');
}
function requirePath(path) {
  if (!isSafeDocumentPath(path) || path.split('/').some(part => part.startsWith('.'))) {
    throw new Error('Unsafe or reserved recovery document path.');
  }
}
function setEntry(entries, path, hash) {
  requirePath(path);
  requireHash(hash);
  entries.set(path, hash);
}
function assertPortablePaths(entries) {
  const files = new Set();
  const directories = new Set();
  for (const path of entries.keys()) {
    const parts = path.normalize('NFC').toLowerCase().split('/');
    const key = parts.join('/');
    if (files.has(key) || directories.has(key)) throw new Error('Recovery path collision.');
    files.add(key);
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (files.has(parent)) throw new Error('Recovery path collision.');
      directories.add(parent);
    }
  }
}

/** Baseline describes trusted document hashes immediately before v2 genesis.
 * expectedCheckpoint is a trusted observed head; a verified extension is allowed.
 */
export async function buildRecoveryPlan({ eventStore, workspaceId, resolveKey,
  expectedCheckpoint, baseline } = {}) {
  assertReplicaCheckpoint(expectedCheckpoint, workspaceId);
  if (!expectedCheckpoint || typeof resolveKey !== 'function' || !Array.isArray(baseline)) {
    throw new Error('Recovery requires a trusted head, public keys and an explicit genesis baseline.');
  }
  const entries = new Map();
  for (const item of baseline) {
    if (!item || entries.has(item.path)) throw new Error('Duplicate or invalid baseline document.');
    setEntry(entries, item.path, item.hash);
  }
  assertPortablePaths(entries);
  const opts = { workspaceId, resolveKey, expectedCheckpoint };
  const original = await eventStore.verify(opts);
  if (!original.ok || original.legacy) throw new Error('Recovery requires an intact signed v2 history without a legacy prefix.');
  const seen = new Set();
  async function* records() {
    for await (const item of eventStore.replay({ workspaceId })) {
      const event = item.event;
      yield item;
      if (seen.has(event.event_id)) throw new Error('Duplicate event identity in recovery history.');
      seen.add(event.event_id);
      if (event.action === 'event') continue;
      if (event.event_type !== 'ssss.mutation' || !MUTATIONS.has(event.action)) throw new Error('Unsupported recovery mutation.');
      const path = event.subject;
      requirePath(path);
      const previous = entries.get(path) ?? null;
      if (event.before_hash !== previous) throw new Error('Recovery before-hash mismatch: ' + path);
      if (event.action === 'create' ? previous !== null : previous === null) throw new Error('Recovery action conflicts with current state: ' + path);
      if (event.action === 'delete') {
        if (event.after_hash !== null) throw new Error('Invalid recovery delete hash.');
        entries.delete(path);
      } else setEntry(entries, path, event.after_hash);
    }
  }
  const replayed = await inspectEventChain(records(), opts);
  const stable = await eventStore.verify(opts);
  if (!replayed.ok || replayed.legacy || !stable.ok || stable.legacy ||
      !sameReplicaCheckpoint(original.checkpoint, replayed.checkpoint) ||
      !sameReplicaCheckpoint(original.checkpoint, stable.checkpoint)) {
    throw new Error('Recovery source changed or failed verification.');
  }
  assertPortablePaths(entries);
  const documents = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, hash]) => ({ path, hash }));
  const plan = { workspace_id: workspaceId, checkpoint: replayed.checkpoint, documents };
  return { ...plan, state_hash: projectionHash(plan) };
}

/** Resolve all final document bytes without modifying a vault. Only accept
 * a plan obtained from buildRecoveryPlan in the trusted host.
 */
export async function resolveRecoveryContents(plan, { resolveContent } = {}) {
  if (typeof resolveContent !== 'function') throw new Error('Recovery content resolver is required.');
  const { state_hash, ...body } = structuredClone(plan);
  if (projectionHash(body) !== state_hash) throw new Error('Recovery plan hash mismatch.');
  const entries = new Map();
  for (const { path, hash } of body.documents) {
    if (entries.has(path)) throw new Error('Duplicate recovery path.');
    setEntry(entries, path, hash);
  }
  assertPortablePaths(entries);
  const documents = [];
  for (const [path, hash] of entries) {
    const content = await resolveContent({ workspaceId: body.workspace_id, path, hash });
    if (!(content instanceof Uint8Array)) throw new Error('Missing recovery content: ' + path);
    const bytes = Buffer.from(content);
    if (bytesHash(bytes) !== hash) throw new Error('Recovery content hash mismatch: ' + path);
    documents.push({ path, hash, bytes });
  }
  return { ...body, state_hash, documents };
}
