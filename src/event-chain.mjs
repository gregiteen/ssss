import crypto from 'node:crypto';

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const hashPattern = /^[a-f0-9]{64}$/;
const workspacePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const chainFields = ['seq', 'prev_hash', 'event_hash', 'signature'];
export const invalidTail = Object.freeze({ seq: null, hash: null });

export function assertEventWorkspace(workspaceId) {
  if (typeof workspaceId !== 'string' || !workspacePattern.test(workspaceId)) {
    throw new Error('Unsafe event workspace_id.');
  }
}

// Serialize sorted keys directly. JSON.stringify(object) reorders integer keys.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite event JSON number.');
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function eventDraft(input) {
  const event = JSON.parse(JSON.stringify(input));
  assertEventWorkspace(event?.workspace_id);
  if (typeof event.event_id !== 'string' || !event.event_id) throw new Error('Event event_id is required.');
  if (event.schema_version !== undefined && ![1, 2].includes(event.schema_version)) {
    throw new Error('Unsupported event schema_version.');
  }
  return event;
}

// Algorithm identifiers and exact wire sizes are part of the signed format.
const eventAlgorithms = Object.freeze({
  Ed25519: { keyType: 'ed25519', size: 64 },
  'ML-DSA-87': { keyType: 'ml-dsa-87', size: 4627 },
});

export function eventSigner(signing, { requirePostQuantum = false } = {}) {
  if (typeof requirePostQuantum !== 'boolean') throw new Error('Invalid post-quantum signing policy.');
  if (signing === undefined && !requirePostQuantum) return undefined;
  const { keyId, privateKey, publicKey, signBytes } = signing ?? {};
  if (typeof keyId !== 'string' || !keyId) throw new Error(requirePostQuantum ? 'Post-quantum event signing requires an ML-DSA-87 key and key ID.' : 'Event signing requires a key ID and signing key.');
  const external = signBytes !== undefined || publicKey !== undefined;
  if (external) {
    if (privateKey !== undefined || typeof signBytes !== 'function' || !(publicKey instanceof crypto.KeyObject) || publicKey.type !== 'public') {
      throw new Error('External event signing requires a trusted public KeyObject and signBytes callback, without a private key.');
    }
    const alg = Object.keys(eventAlgorithms).find(name => eventAlgorithms[name].keyType === publicKey.asymmetricKeyType);
    if (!alg || (requirePostQuantum && alg !== 'ML-DSA-87')) throw new Error('Post-quantum event signing requires ML-DSA-87.');
    return async event => {
      const bytes = signatureBytes(event, keyId, alg);
      // Give the provider a copy; verify against the original canonical input.
      const response = await signBytes(Buffer.from(bytes), Object.freeze({ keyId, alg, workspaceId: event.workspace_id, seq: event.seq }));
      if (!(response instanceof Uint8Array) || response.byteLength !== eventAlgorithms[alg].size) throw new Error('External event signer returned an invalid signature.');
      const signature = Buffer.from(response);
      if (!crypto.verify(null, bytes, publicKey, signature)) throw new Error('External event signer returned an invalid signature.');
      return { alg, key_id: keyId, value: signature.toString('base64url') };
    };
  }
  const alg = Object.keys(eventAlgorithms).find(name => eventAlgorithms[name].keyType === privateKey?.asymmetricKeyType);
  if (requirePostQuantum && alg !== 'ML-DSA-87') throw new Error('Post-quantum event signing requires an ML-DSA-87 private key.');
  if (!(privateKey instanceof crypto.KeyObject) || privateKey.type !== 'private' || !alg) {
    throw new Error('Event signing requires a key ID and an ML-DSA-87 or Ed25519 private KeyObject.');
  }
  return event => ({ alg, key_id: keyId,
    value: crypto.sign(null, signatureBytes(event, keyId, alg), privateKey).toString('base64url') });
}

function signatureBytes(event, keyId, alg) {
  return Buffer.from(canonicalJson({ ...event, signature: { alg, key_id: keyId } }));
}

export async function sealEvent(draft, previous, sign) {
  if (chainFields.some((field) => Object.hasOwn(draft, field))) {
    throw new Error('The event store assigns chain fields and signatures.');
  }
  const seq = (previous?.seq ?? 0) + 1;
  if (previous?.seq === null || !Number.isSafeInteger(seq)) throw new Error('Invalid event chain tail.');
  const event = { ...draft, schema_version: 2, seq, prev_hash: previous?.hash ?? null };
  if (sign) event.signature = await sign(event);
  event.event_hash = sha256(canonicalJson(event));
  return event;
}

function hasValidHash(event) {
  const { event_hash, ...body } = event;
  if (typeof event_hash !== 'string' || !hashPattern.test(event_hash)) return false;
  try { return sha256(canonicalJson(body)) === event_hash; }
  catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return false;
    throw error;
  }
}

export function eventLink(event) {
  if (event.schema_version === 2 && Number.isSafeInteger(event.seq) && event.seq > 0 && hasValidHash(event)) {
    return { seq: event.seq, hash: sha256(canonicalJson(event)) };
  }
  if (event.schema_version === undefined || event.schema_version === 1) return { seq: 0, hash: null };
  return invalidTail;
}

function signatureError(event, resolveKey) {
  const { signature, event_hash, ...body } = event;
  const { alg, key_id: keyId, value } = signature ?? {};
  const suite = typeof alg === 'string' && Object.hasOwn(eventAlgorithms, alg) ? eventAlgorithms[alg] : undefined;
  if (!signature || Object.keys(signature).length !== 3 || !suite || typeof keyId !== 'string' || !keyId
    || typeof value !== 'string' || value.length !== Math.ceil(suite.size * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return 'invalid_signature';
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== suite.size || bytes.toString('base64url') !== value) return 'invalid_signature';
  if (resolveKey) {
    const key = resolveKey(keyId, event.workspace_id, alg, event.seq);
    if (!(key instanceof crypto.KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== suite.keyType) {
      return 'signature_key_unavailable';
    }
    if (!crypto.verify(null, signatureBytes(body, keyId, alg), key, bytes)) return 'invalid_signature';
  }
  return null;
}

/** Deny classical event keys unless the host explicitly pins a legacy prefix.
 * The checkpoint must be independently trusted, and verified by the caller.
 */
export function postQuantumEventResolver(resolveKey, { legacyCheckpoint = null } = {}) {
  if (typeof resolveKey !== 'function') throw new Error('A trusted key resolver is required.');
  if (legacyCheckpoint !== null) assertReplicaCheckpoint(legacyCheckpoint, legacyCheckpoint.workspace_id);
  const pin = legacyCheckpoint && { ...legacyCheckpoint };
  return (keyId, workspaceId, alg, seq) => {
    if (alg !== 'ML-DSA-87' && !(alg === 'Ed25519' && pin && workspaceId === pin.workspace_id &&
      Number.isSafeInteger(seq) && seq > 0 && seq <= pin.seq)) return null;
    return resolveKey(keyId, workspaceId, alg, seq);
  };
}

export function assertReplicaCheckpoint(checkpoint, workspaceId) {
  assertEventWorkspace(workspaceId);
  if (checkpoint !== null && (!checkpoint || checkpoint.workspace_id !== workspaceId ||
      !Number.isSafeInteger(checkpoint.seq) || checkpoint.seq < 1 ||
      typeof checkpoint.hash !== 'string' || checkpoint.hash.length !== 64 ||
      !hashPattern.test(checkpoint.hash))) throw new Error('Invalid replica checkpoint.');
}

export function sameReplicaCheckpoint(a, b) {
  return a === null && b === null || !!a && !!b &&
    a.workspace_id === b.workspace_id && a.seq === b.seq && a.hash === b.hash;
}

/** Verify a sealed signed suffix against a locally trusted checkpoint. No writes. */
export function verifyEventBatch(batch, { workspaceId, after, resolveKey } = {}) {
  assertReplicaCheckpoint(after, workspaceId);
  if (typeof resolveKey !== 'function') throw new Error('Replica transfer requires a trusted public-key resolver.');
  if (!batch || batch.workspace_id !== workspaceId || !Array.isArray(batch.events)) throw new Error('Invalid replica batch.');
  assertReplicaCheckpoint(batch.after, workspaceId);
  assertReplicaCheckpoint(batch.end, workspaceId);
  if (!sameReplicaCheckpoint(batch.after, after)) throw new Error('Replica batch starts at a different checkpoint.');
  let tail = after;
  const ids = new Set(), records = [];
  for (const input of batch.events) {
    const event = eventDraft(input);
    const link = eventLink(event);
    if (event.workspace_id !== workspaceId || event.schema_version !== 2 || link.seq === null ||
        event.seq !== (tail?.seq ?? 0) + 1 || event.prev_hash !== (tail?.hash ?? null)) {
      throw new Error('Invalid replica chain link.');
    }
    if (ids.has(event.event_id)) throw new Error('Duplicate event_id in replica batch.');
    const error = signatureError(event, resolveKey);
    if (error) throw new Error('Replica signature verification failed: ' + error);
    ids.add(event.event_id);
    records.push(event);
    tail = { workspace_id: workspaceId, ...link };
  }
  if (!sameReplicaCheckpoint(tail, batch.end)) throw new Error('Replica batch end checkpoint mismatch.');
  return { checkpoint: tail, records };
}

// RFC 9162 §2.1.1. The stack holds roots of completed power-of-two subtrees.
function merkleAccumulator() {
  const hash = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
  const leaf = Buffer.from([0]), branch = Buffer.from([1]);
  const stack = [];
  return {
    add(eventHash) {
      let node = hash(leaf, Buffer.from(eventHash, 'hex'));
      let depth = 0;
      while (stack[depth]) {
        node = hash(branch, stack[depth], node);
        stack[depth++] = null;
      }
      stack[depth] = node;
    },
    root() {
      let root;
      for (const node of stack) if (node) root = root ? hash(branch, node, root) : node;
      return root?.toString('hex') ?? sha256('');
    },
  };
}

function parseTime(value) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(value.slice(0, 10));
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return Date.parse(value);
}

export function eventRange(from, to) {
  if ([from, to].every((bound) => (typeof bound === 'string' || typeof bound === 'number')
    && /^[1-9]\d*$/.test(bound) && Number.isSafeInteger(Number(bound)))) {
    if (Number(from) > Number(to)) throw new Error('The sequence range requires --from <= --to.');
    return { includes: (event) => event.seq >= Number(from) && event.seq <= Number(to), time: false };
  }
  const start = parseTime(from), end = parseTime(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new Error('Use two ordered ISO dates or timestamps, or two positive sequence numbers.');
  }
  return { includes: (event) => parseTime(event.timestamp) >= start && parseTime(event.timestamp) < end, time: true };
}

/** Scan in source order and stop at the first broken record. */
export async function inspectEventChain(records, { resolveKey, range, workspaceId, expectedCheckpoint, requirePostQuantum = false } = {}) {
  if (typeof requirePostQuantum !== 'boolean') throw new Error('Invalid post-quantum verification policy.');
  if (requirePostQuantum && typeof resolveKey !== 'function') throw new Error('Post-quantum verification requires a trusted key resolver.');
  if (expectedCheckpoint !== undefined) {
    if (!workspaceId || !expectedCheckpoint || expectedCheckpoint.workspace_id !== workspaceId ||
        !Number.isSafeInteger(expectedCheckpoint.seq) || expectedCheckpoint.seq < 1 ||
        typeof expectedCheckpoint.hash !== 'string' || expectedCheckpoint.hash.length !== 64 ||
        !hashPattern.test(expectedCheckpoint.hash)) throw new Error('Invalid trusted event checkpoint.');
  }
  let checkpointMatched = false;
  const tails = new Map();
  const totals = { events: 0, legacy: 0, signed: 0, signatures_verified: 0 };
  const merkle = range && merkleAccumulator();
  let leaves = 0;
  for await (const { event, cursor, file, line, workspaceId: recordWorkspaceId, readError } of records) {
    const workspace = recordWorkspaceId ?? event?.workspace_id;
    const previous = tails.get(workspace);
    const broken = (code) => ({
      ok: false, ...totals, first_break: {
        code, cursor, file, line, workspace_id: workspace, event_id: event?.event_id, seq: event?.seq,
      },
    });
    if (readError) return broken(readError);
    if (!event || typeof event !== 'object' || event.workspace_id !== workspace
      || typeof workspace !== 'string' || !workspacePattern.test(workspace)) return broken('invalid_workspace');
    if (typeof event.event_id !== 'string' || !event.event_id) return broken('invalid_event_id');
    if (event.schema_version === 1) {
      if (requirePostQuantum) return broken('post_quantum_required');
      if (previous) return broken('legacy_after_chain_start');
      if (chainFields.some((field) => Object.hasOwn(event, field))) return broken('invalid_legacy_record');
      totals.legacy++;
    } else if (event.schema_version === 2) {
      if (event.seq !== (previous?.seq ?? 0) + 1) return broken('sequence_mismatch');
      if (event.prev_hash !== (previous?.hash ?? null)) return broken('previous_hash_mismatch');
      if (!hasValidHash(event)) return broken('event_hash_mismatch');
      if (Object.hasOwn(event, 'signature')) {
        if (requirePostQuantum && event.signature?.alg !== 'ML-DSA-87') return broken('post_quantum_required');
        const error = signatureError(event, resolveKey);
        if (error) return broken(error);
        totals.signed++;
        if (resolveKey) totals.signatures_verified++;
      } else if (resolveKey) {
        return broken('signature_required');
      }
      if (range?.time && !Number.isFinite(parseTime(event.timestamp))) return broken('invalid_timestamp');
      if (range?.includes(event)) {
        merkle.add(event.event_hash);
        leaves++;
      }
      const tail = { seq: event.seq, hash: sha256(canonicalJson(event)) };
      if (expectedCheckpoint && workspace === workspaceId && tail.seq === expectedCheckpoint.seq) {
        if (tail.hash !== expectedCheckpoint.hash) return broken('checkpoint_mismatch');
        checkpointMatched = true;
      }
      tails.set(workspace, tail);
    } else return broken('unsupported_schema_version');
    totals.events++;
  }
  if (expectedCheckpoint && !checkpointMatched) {
    return { ok: false, ...totals, first_break: {
      code: 'checkpoint_missing', workspace_id: workspaceId, seq: expectedCheckpoint.seq,
    } };
  }
  const tail = workspaceId && tails.get(workspaceId);
  return {
    ok: true, ...totals, first_break: null,
    ...(workspaceId && { checkpoint: tail ? { workspace_id: workspaceId, ...tail } : null }),
    ...(merkle && { leaves, root: merkle.root() }),
  };
}
