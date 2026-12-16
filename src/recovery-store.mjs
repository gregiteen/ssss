/** Private, workspace-scoped content-addressed recovery snapshots. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHmac, hkdfSync, KeyObject } from 'node:crypto';
import * as crypto from 'node:crypto';
import { assertEventWorkspace, assertReplicaCheckpoint } from './event-chain.mjs';
import { bytesHash } from './vfs.mjs';
import { projectionHash } from './projections.mjs';
import { resolveRecoveryContents } from './state-recovery.mjs';
import { fsyncDirectory, writeFileSyncDurable } from './durable-fs.mjs';

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
function digest(hash) {
  if (typeof hash !== 'string' || hash.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(hash)) {
    throw new Error('Invalid recovery storage hash.');
  }
  return hash.slice(7);
}
function privateDirectory(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('Recovery directory must be private and not symlinked.');
  fsyncDirectory(path.dirname(dir));
  return dir;
}
function readRegular(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Recovery object must be a private regular file.');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
// Exclusive hard-link publication avoids both overwriting an existing object
// and exposing partially written bytes. The parent must be owner-controlled.
function publish(file, bytes, matches = existing => existing.equals(bytes)) {
  const temp = path.join(path.dirname(file), '.pending-' + randomUUID());
  try {
    writeFileSyncDurable(temp, bytes);
    try { fs.linkSync(temp, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!matches(readRegular(file))) throw new Error('Existing recovery object differs; refusing replacement.');
    fsyncDirectory(path.dirname(file));
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

const MAGIC = Buffer.from('SSSS-RECOVERY-1\n');
const KEM_SUITE = 'ML-KEM-1024/HKDF-SHA256/AES-256-GCM';
function requireKem(key, type) {
  if (typeof crypto.encapsulate !== 'function' || typeof crypto.decapsulate !== 'function') {
    throw new Error('Native ML-KEM support is required; no classical fallback.');
  }
  if (!(key instanceof KeyObject) || key.type !== type || key.asymmetricKeyType !== 'ml-kem-1024') {
    throw new Error('ML-KEM-1024 ' + type + ' key is required.');
  }
}
function wrapContext(workspaceId, ciphertext) {
  return Buffer.from(JSON.stringify(['ssss-recovery-key-v1', KEM_SUITE, workspaceId, ciphertext]));
}
function wrappingKey(secret, context) {
  // Hash the full transcript to keep HKDF info within the runtime limit.
  const info = crypto.createHash('sha256').update(context).digest();
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(32), info, 32));
}
/** Wrap a random backup key for an independently authenticated PQ recipient. */
export function wrapRecoveryKey(key, { workspaceId, publicKey } = {}) {
  assertEventWorkspace(workspaceId);
  requireKem(publicKey, 'public');
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('Recovery key must contain 32 bytes.');
  const { sharedKey, ciphertext } = crypto.encapsulate(publicKey);
  const kem = ciphertext.toString('base64url'), context = wrapContext(workspaceId, kem);
  const nonce = randomBytes(12), derived = wrappingKey(sharedKey, context);
  try {
    const cipher = createCipheriv('aes-256-gcm', derived, nonce);
    cipher.setAAD(context);
    const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
    return { version: 1, suite: KEM_SUITE, workspace_id: workspaceId, kem,
      nonce: nonce.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'),
      wrapped_key: encrypted.toString('base64url') };
  } finally { derived.fill(0); sharedKey.fill(0); }
}
function decodeField(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3)) throw new Error('Invalid recovery key envelope.');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== size || decoded.toString('base64url') !== value) throw new Error('Invalid recovery key envelope.');
  return decoded;
}
export function unwrapRecoveryKey(envelope, { workspaceId, privateKey } = {}) {
  assertEventWorkspace(workspaceId);
  requireKem(privateKey, 'private');
  if (envelope?.version !== 1 || envelope.suite !== KEM_SUITE || envelope.workspace_id !== workspaceId) throw new Error('Invalid recovery key envelope.');
  const kem = decodeField(envelope.kem, 1568);
  const nonce = decodeField(envelope.nonce, 12), tag = decodeField(envelope.tag, 16);
  const wrapped = decodeField(envelope.wrapped_key, 32);
  const secret = crypto.decapsulate(privateKey, kem), context = wrapContext(workspaceId, envelope.kem);
  const derived = wrappingKey(secret, context);
  try {
    const decipher = createDecipheriv('aes-256-gcm', derived, nonce);
    decipher.setAAD(context);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(wrapped), decipher.final()]);
  } catch { throw new Error('Recovery key authentication failed.'); }
  finally { derived.fill(0); secret.fill(0); }
}
function objectCodec(key, workspaceId) {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('Recovery encryption requires a 32-byte key.');
  const derive = purpose => Buffer.from(hkdfSync('sha256', key, Buffer.from(workspaceId), Buffer.from('ssss-recovery-v1:' + purpose), 32));
  const enc = derive('encryption'), names = derive('names');
  const aad = (kind, hash) => Buffer.from(JSON.stringify(['ssss-recovery-v1', workspaceId, kind, hash]));
  return {
    name: (kind, hash) => createHmac('sha256', names).update(aad(kind, hash)).digest('hex'),
    seal(kind, hash, bytes) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', enc, nonce);
      cipher.setAAD(aad(kind, hash));
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), encrypted]);
    },
    open(kind, hash, stored) {
      try {
        const offset = MAGIC.length;
        if (stored.length < offset + 28 || !stored.subarray(0, offset).equals(MAGIC)) throw new Error();
        const decipher = createDecipheriv('aes-256-gcm', enc, stored.subarray(offset, offset + 12));
        decipher.setAAD(aad(kind, hash));
        decipher.setAuthTag(stored.subarray(offset + 12, offset + 28));
        return Buffer.concat([decipher.update(stored.subarray(offset + 28)), decipher.final()]);
      } catch { throw new Error('Recovery object authentication failed.'); }
    }
  };
}

/** One private directory per workspace; the caller owns root access and keys. */
export class FileRecoveryStore {
  #workspaceId;
  #blobs;
  #snapshots;
  #codec;
  constructor(root, { workspaceId, encryptionKey, allowPlaintext = false } = {}) {
    assertEventWorkspace(workspaceId);
    if (typeof root !== 'string' || !root) throw new Error('Recovery storage root is required.');
    if (encryptionKey === undefined && allowPlaintext !== true) throw new Error('Recovery encryption key required; plaintext is explicit legacy mode only.');
    this.#codec = encryptionKey === undefined ? null : objectCodec(encryptionKey, workspaceId);
    const base = privateDirectory(path.resolve(root));
    const workspaceRoot = privateDirectory(path.join(base, workspaceId));
    const workspace = this.#codec ? privateDirectory(path.join(workspaceRoot, 'encrypted-v1')) : workspaceRoot;
    this.#workspaceId = workspaceId;
    this.#blobs = privateDirectory(path.join(workspace, 'blobs'));
    this.#snapshots = privateDirectory(path.join(workspace, 'snapshots'));
  }
  #object(kind, hash) {
    const id = digest(hash);
    const name = this.#codec ? this.#codec.name(kind, hash) : id;
    return path.join(kind === 'blob' ? this.#blobs : this.#snapshots, name + (kind === 'snapshot' ? '.json' : ''));
  }
  #read(kind, hash) {
    const stored = readRegular(this.#object(kind, hash));
    return this.#codec ? this.#codec.open(kind, hash, stored) : stored;
  }
  #publish(kind, hash, bytes) {
    const encoded = this.#codec ? this.#codec.seal(kind, hash, bytes) : bytes;
    publish(this.#object(kind, hash), encoded, existing => {
      const decoded = this.#codec ? this.#codec.open(kind, hash, existing) : existing;
      return decoded.equals(bytes);
    });
  }
  put(bytes, expectedHash) {
    if (!(bytes instanceof Uint8Array)) throw new Error('Recovery content must be bytes.');
    const content = Buffer.from(bytes);
    const hash = bytesHash(content);
    if (expectedHash !== undefined && expectedHash !== hash) throw new Error('Recovery content hash mismatch.');
    this.#publish('blob', hash, content);
    return hash;
  }
  get(hash) {
    const bytes = this.#read('blob', hash);
    if (bytesHash(bytes) !== hash) throw new Error('Stored recovery content hash mismatch.');
    return bytes;
  }
  #validatePlan(plan) {
    if (plan?.workspace_id !== this.#workspaceId) throw new Error('Recovery snapshot workspace mismatch.');
    assertReplicaCheckpoint(plan.checkpoint, this.#workspaceId);
    if (!plan.checkpoint) throw new Error('Recovery snapshot requires a checkpoint.');
    const { state_hash, ...body } = plan;
    if (projectionHash(body) !== state_hash) throw new Error('Recovery snapshot plan hash mismatch.');
    digest(state_hash);
  }
  /** Publish the manifest only after all referenced content is durable. */
  async capture(plan, { resolveContent } = {}) {
    const snapshot = structuredClone(plan);
    this.#validatePlan(snapshot);
    const recovered = await resolveRecoveryContents(snapshot, { resolveContent });
    for (const { bytes, hash } of recovered.documents) this.put(bytes, hash);
    const manifest = Buffer.from(JSON.stringify(snapshot) + '\n');
    this.#publish('snapshot', snapshot.state_hash, manifest);
    return { workspace_id: this.#workspaceId, state_hash: snapshot.state_hash, checkpoint: snapshot.checkpoint,
      documents: snapshot.documents.length };
  }
  /** Caller supplies the independently trusted snapshot hash. */
  async restore(stateHash) {
    const manifest = this.#read('snapshot', stateHash);
    const plan = JSON.parse(manifest.toString('utf8'));
    this.#validatePlan(plan);
    if (plan.state_hash !== stateHash) throw new Error('Recovery snapshot identity mismatch.');
    return resolveRecoveryContents(plan, { resolveContent: ({ hash }) => this.get(hash) });
  }
  /** Materialize a verified document snapshot into a NEW private directory.
   * A failed write leaves an incomplete directory, never a completion receipt.
   */
  async restoreToDirectory(stateHash, destination) {
    if (typeof destination !== 'string' || !destination) throw new Error('Restore destination is required.');
    const restored = await this.restore(stateHash);
    const target = path.resolve(destination);
    fs.mkdirSync(target, { mode: 0o700 });
    fsyncDirectory(path.dirname(target));
    for (const doc of restored.documents) {
      let dir = target;
      const parts = doc.path.split('/');
      for (const segment of parts.slice(0, -1)) dir = privateDirectory(path.join(dir, segment));
      const file = path.join(dir, parts.at(-1));
      writeFileSyncDurable(file, doc.bytes);
      if (bytesHash(readRegular(file)) !== doc.hash) throw new Error('Restored document hash mismatch.');
      fsyncDirectory(dir);
    }
    const receipt = { workspace_id: this.#workspaceId, state_hash: stateHash,
      checkpoint: restored.checkpoint, documents: restored.documents.length };
    publish(path.join(target, '.ssss-recovery-receipt.json'), Buffer.from(JSON.stringify(receipt) + '\n'));
    return receipt;
  }
}
