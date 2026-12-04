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

export function eventSigner(signing) {
  if (signing === undefined) return undefined;
  const { keyId, privateKey } = signing ?? {};
  if (typeof keyId !== 'string' || !keyId || !(privateKey instanceof crypto.KeyObject)
    || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Event signing requires a key ID and an Ed25519 private KeyObject.');
  }
  return (event) => ({
    alg: 'Ed25519',
    key_id: keyId,
    value: crypto.sign(null, signatureBytes(event, keyId), privateKey).toString('base64url'),
  });
}

function signatureBytes(event, keyId) {
  return Buffer.from(canonicalJson({ ...event, signature: { alg: 'Ed25519', key_id: keyId } }));
}

export function sealEvent(draft, previous, sign) {
  if (chainFields.some((field) => Object.hasOwn(draft, field))) {
    throw new Error('The event store assigns chain fields and signatures.');
  }
  const seq = (previous?.seq ?? 0) + 1;
  if (previous?.seq === null || !Number.isSafeInteger(seq)) throw new Error('Invalid event chain tail.');
  const event = { ...draft, schema_version: 2, seq, prev_hash: previous?.hash ?? null };
  if (sign) event.signature = sign(event);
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
  if (!signature || Object.keys(signature).length !== 3 || alg !== 'Ed25519' || typeof keyId !== 'string' || !keyId
    || typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) {
    return 'invalid_signature';
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) return 'invalid_signature';
  if (resolveKey) {
    const key = resolveKey(keyId, event.workspace_id);
    if (!(key instanceof crypto.KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
      return 'signature_key_unavailable';
    }
    if (!crypto.verify(null, signatureBytes(body, keyId), key, bytes)) return 'invalid_signature';
  }
  return null;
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
export async function inspectEventChain(records, { resolveKey, range } = {}) {
  const tails = new Map();
  const totals = { events: 0, legacy: 0, signed: 0, signatures_verified: 0 };
  const merkle = range && merkleAccumulator();
  let leaves = 0;
  for await (const { event, cursor, file, line, workspaceId, readError } of records) {
    const workspace = workspaceId ?? event?.workspace_id;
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
      if (previous) return broken('legacy_after_chain_start');
      if (chainFields.some((field) => Object.hasOwn(event, field))) return broken('invalid_legacy_record');
      totals.legacy++;
    } else if (event.schema_version === 2) {
      if (event.seq !== (previous?.seq ?? 0) + 1) return broken('sequence_mismatch');
      if (event.prev_hash !== (previous?.hash ?? null)) return broken('previous_hash_mismatch');
      if (!hasValidHash(event)) return broken('event_hash_mismatch');
      if (Object.hasOwn(event, 'signature')) {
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
      tails.set(workspace, { seq: event.seq, hash: sha256(canonicalJson(event)) });
    } else return broken('unsupported_schema_version');
    totals.events++;
  }
  return {
    ok: true, ...totals, first_break: null,
    ...(merkle && { leaves, root: merkle.root() }),
  };
}
