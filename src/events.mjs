/** Canonical immutable SSSS event envelope and stores. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from './file-lock.mjs';
import { fsyncDirectory, resolveStorageRoot, writeFileSyncDurable } from './durable-fs.mjs';
import {
  assertEventWorkspace, eventDraft, eventLink, eventRange, eventSigner,
  hashPattern, inspectEventChain, invalidTail, sealEvent, sha256,
  assertReplicaCheckpoint, sameReplicaCheckpoint, verifyEventBatch,
} from './event-chain.mjs';

// UUIDv5 namespace for event ids derived from idempotency keys.
const IDEMPOTENT_EVENT_NAMESPACE = Buffer.from('6f1c2d9e4b7a4e0c9f35a1d8c3b2e7f4', 'hex');

/**
 * Deterministic event_id (UUIDv5) for one (workspace_id, idempotency_key).
 * The kernel uses it for `event` envelopes so a store's duplicate-event_id
 * check stops two concurrent requests with the same key from both appending.
 */
export function idempotentEventId(workspaceId, idempotencyKey) {
  const hash = crypto.createHash('sha1').update(IDEMPOTENT_EVENT_NAMESPACE).update(JSON.stringify([workspaceId, idempotencyKey])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Build the base record. The event store assigns version 2 chain fields at commit. */
export function createCanonicalEvent(input, options = {}) {
  const required = ['workspace_id', 'action', 'subject', 'operation_id', 'idempotency_key'];
  for (const field of required) if (typeof input?.[field] !== 'string' || !input[field]) throw new Error(`Event ${field} is required.`);
  if (!input.principal?.id || !input.principal?.kind) throw new Error('Event verified principal is required.');
  return {
    event_id: input.event_id || crypto.randomUUID(),
    event_type: input.event_type || 'ssss.mutation',
    schema_version: 1,
    timestamp: input.timestamp || (options.clock ? options.clock() : new Date().toISOString()),
    workspace_id: input.workspace_id,
    primitive_id: input.primitive_id || null,
    primitive_version: input.primitive_version || 1,
    action: input.action,
    subject: input.subject,
    principal: input.principal,
    correlation_id: input.correlation_id || input.operation_id,
    causation_id: input.causation_id || null,
    operation_id: input.operation_id,
    idempotency_key: input.idempotency_key,
    request_hash: input.request_hash || null,
    before_hash: input.before_hash || null,
    after_hash: input.after_hash || null,
    changed_fields: input.changed_fields || [],
    resource_status: input.resource_status || null,
    payload: input.payload || null,
  };
}

const keyId = (workspaceId, idempotencyKey) => JSON.stringify([workspaceId, idempotencyKey]);

/** Read-only comparison of two verified workspace snapshots. Never elects a writer or merges forks. */
export async function compareEventReplicas(left, right, { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum = false } = {}) {
  assertEventWorkspace(workspaceId);
  const options = { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum };
  const [a, b] = await Promise.all([left.verify(options), right.verify(options)]);
  const base = { workspace_id: workspaceId, left: a, right: b };
  if (!a.ok || !b.ok) return { ...base, ok: false, relation: 'invalid' };
  // The v2 genesis does not commit to a legacy prefix; equality cannot be established.
  if (a.legacy || b.legacy) return { ...base, ok: false, relation: 'legacy_unanchored' };
  const x = a.checkpoint, y = b.checkpoint;
  const xSeq = x?.seq ?? 0, ySeq = y?.seq ?? 0;
  if (xSeq === ySeq) {
    const equal = x?.hash === y?.hash;
    return { ...base, ok: equal, relation: equal ? 'equal' : 'diverged' };
  }
  const leftBehind = xSeq < ySeq;
  const shorter = leftBehind ? x : y;
  const longer = leftBehind ? y : x;
  const relation = leftBehind ? 'left_behind' : 'right_behind';
  // A strictly empty chain has no history to conflict with.
  if (!shorter) return { ...base, ok: true, relation, missing_events: longer.seq };
  const checked = await (leftBehind ? right : left).verify({ workspaceId, resolveKey, expectedCheckpoint: shorter, requirePostQuantum });
  if (!checked.ok) {
    // Verify the original longer head again before attributing the mismatch to a fork.
    if (checked.first_break?.code === 'checkpoint_mismatch') {
      const stable = await (leftBehind ? right : left).verify({ workspaceId, resolveKey, expectedCheckpoint: longer, requirePostQuantum });
      if (stable.ok && stable.checkpoint?.hash === longer.hash) return { ...base, ok: false, relation: 'diverged' };
      return { ...base, ok: false, relation: 'changed_during_comparison' };
    }
    return { ...base, ok: false, relation: 'changed_during_comparison', recheck: checked };
  }
  if (checked.legacy || checked.checkpoint?.hash !== longer.hash || checked.checkpoint?.seq !== longer.seq) {
    return { ...base, ok: false, relation: 'changed_during_comparison' };
  }
  return { ...base, ok: true, relation, missing_events: longer.seq - shorter.seq };
}

export { verifyEventBatch };
export const externalEventSigningVersion = 1;
// Trusted host transactions spanning verification and append use a separate lock.
export { withFileLock as withEventHostLock };
export { postQuantumEventResolver } from './event-chain.mjs';

/** Export a bounded signed suffix from a verified source, preserving original records. */
export async function exportEventBatch(store, { workspaceId, after = null, limit = 100, resolveKey, maxBytes = Infinity } = {}) {
  assertReplicaCheckpoint(after, workspaceId);
  if (typeof resolveKey !== 'function') throw new Error('Replica transfer requires a trusted public-key resolver.');
  if (!Number.isSafeInteger(limit) || limit < 1 || (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))) throw new Error('Invalid replica batch limit.');
  const report = await store.verify({ workspaceId, resolveKey, expectedCheckpoint: after ?? undefined });
  if (!report.ok || report.legacy) throw new Error('Source replica is invalid or has an unanchored legacy prefix.');
  const events = [];
  let eventBytes = 0, byteLimited = false;
  const start = after?.seq ?? 0, target = report.checkpoint?.seq ?? 0;
  for await (const { event } of store.replay({ workspaceId })) {
    if (event.seq <= start) continue;
    if (event.seq > target || events.length >= limit) break;
    const end = { workspace_id: workspaceId, ...eventLink(event) };
    const nextBytes = eventBytes + Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0);
    const overhead = Buffer.byteLength(JSON.stringify({ workspace_id: workspaceId, after, end, events: [], more: false }));
    if (nextBytes + overhead > maxBytes) {
      if (!events.length) throw Object.assign(new Error('Replica record exceeds batch byte limit.'), { code: 'batch_too_large' });
      byteLimited = true;
      break;
    }
    eventBytes = nextBytes;
    events.push(event);
  }
  if (!byteLimited && events.length !== Math.min(limit, target - start)) throw new Error('Source changed during replica export.');
  const end = events.length ? { workspace_id: workspaceId, ...eventLink(events.at(-1)) } : after;
  const batch = { workspace_id: workspaceId, after, end, events };
  verifyEventBatch(batch, { workspaceId, after, resolveKey });
  // Recheck the actual exported head on the source and require the originally observed tip.
  const stable = await store.verify({ workspaceId, resolveKey, expectedCheckpoint: end ?? undefined });
  if (!stable.ok || stable.legacy || !sameReplicaCheckpoint(stable.checkpoint, report.checkpoint)) {
    throw new Error('Source changed during replica export.');
  }
  return { ...batch, more: (end?.seq ?? 0) < target };
}

export class MemoryEventStore {
  #events = [];
  #ids = new Set();
  #keys = new Map();
  #tails = new Map();
  #sign;
  #appendQueue = Promise.resolve();
  constructor({ signing, requirePostQuantum = false } = {}) { this.#sign = eventSigner(signing, { requirePostQuantum }); }
  async append(event) {
    const draft = eventDraft(event);
    const pending = this.#appendQueue.then(() => this.#appendDraft(draft));
    this.#appendQueue = pending.catch(() => {});
    return pending;
  }
  async #appendDraft(event) {
    if (this.#ids.has(event.event_id)) throw new Error(`Duplicate event_id '${event.event_id}'.`);
    const frozen = await sealEvent(event, this.#tails.get(event.workspace_id), this.#sign);
    const tail = eventLink(frozen);
    const result = structuredClone(frozen);
    this.#events.push(frozen);
    this.#ids.add(frozen.event_id);
    this.#tails.set(frozen.workspace_id, tail);
    const id = keyId(frozen.workspace_id, frozen.idempotency_key);
    if (!this.#keys.has(id)) this.#keys.set(id, frozen);
    return result;
  }
  /** The first event committed under (workspace, key), or null (spec §6.4). */
  async findByIdempotencyKey(workspaceId, idempotencyKey) {
    const event = this.#keys.get(keyId(workspaceId, idempotencyKey));
    return event ? structuredClone(event) : null;
  }
  async *replay(options = {}) {
    const length = this.#events.length;
    for (let index = options.cursor || 0; index < length; index++) {
      const event = this.#events[index];
      if (options.workspaceId && event.workspace_id !== options.workspaceId) continue;
      yield { cursor: index + 1, event: structuredClone(event) };
    }
  }
  verify({ workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum = false } = {}) {
    if (workspaceId !== undefined) assertEventWorkspace(workspaceId);
    return inspectEventChain(this.replay({ workspaceId }), { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum });
  }
  merkleRoot({ workspaceId = 'default', from, to, resolveKey, expectedCheckpoint, requirePostQuantum = false } = {}) {
    assertEventWorkspace(workspaceId);
    return inspectEventChain(this.replay({ workspaceId }), { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum, range: eventRange(from, to) });
  }
  async size() { return this.#events.length; }
}

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW;

function openLog(file, flags, mode) {
  try { return fs.openSync(file, flags, mode); }
  catch (error) {
    if (error.code === 'ELOOP') throw new Error('Symlinked event logs are forbidden.');
    throw error;
  }
}

function sameStat(a, b) {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const fingerprint = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
const archiveIndexPath = (file) => `${file}.index.json`;
const newline = Buffer.from('\n');
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
class LogChanged extends Error {}

function logStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error('Symlinked event logs are forbidden.');
  if (stat && !stat.isFile()) throw new Error('Non-regular event logs are forbidden.');
  return stat;
}

/**
 * Split a log into lines on raw bytes, one line at a time, never materializing
 * the complete log. Each record carries the byte offset of its line, and
 * `complete: false` for a final line with no newline yet (an append in flight).
 */
function* logRecords(fd, size, start = 0) {
  const buffer = Buffer.alloc(64 * 1024);
  let position = start, pending = [];
  while (position < size) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
    if (read === 0) break;
    let from = 0, newline;
    while ((newline = buffer.indexOf(0x0a, from)) !== -1 && newline < read) {
      pending.push(buffer.subarray(from, newline));
      yield { offset: start, end: position + newline + 1, bytes: Buffer.concat(pending), complete: true };
      pending = [];
      start = position + newline + 1;
      from = newline + 1;
    }
    // Copy: the read buffer is reused by the next iteration.
    if (from < read) pending.push(Buffer.from(buffer.subarray(from, read)));
    position += read;
  }
  if (pending.length) yield { offset: start, end: position, bytes: Buffer.concat(pending), complete: false };
}

/** Read the unindexed suffix of a stable file or an append-only live snapshot. */
function loadIndex(file, stat, cached, partialTail = false) {
  let fd;
  try { fd = openLog(file, fs.constants.O_RDONLY | NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') throw new LogChanged(file); throw error; }
  try {
    const current = fs.fstatSync(fd);
    if (!sameStat(stat, current) && !(partialTail && sameFile(stat, current) && current.size > stat.size)) {
      throw new LogChanged(file);
    }
    const ids = new Set(), keys = new Map();
    const hash = cached?.hash.copy() || crypto.createHash('sha256');
    let end = cached?.end || 0;
    let partial = false, terminated = true;
    let workspaceId = cached?.workspaceId ?? null;
    let tail = cached?.tail ?? null;
    for (const { offset, end: next, bytes, complete } of logRecords(fd, stat.size, end)) {
      if (!complete && partialTail) { partial = true; continue; }
      hash.update(bytes);
      if (complete) hash.update(newline);
      end = next;
      terminated = complete;
      const text = bytes.toString('utf8');
      if (text.trim()) {
        const event = JSON.parse(text);
        if (workspaceId === null && typeof event.workspace_id === 'string') workspaceId = event.workspace_id;
        if (tail?.seq !== null) {
          const link = eventLink(event);
          tail = (link.seq > 0 && !complete)
            || (tail?.seq > 0 && (link.seq !== tail.seq + 1 || event.prev_hash !== tail.hash))
            ? invalidTail : link;
        }
        ids.add(event.event_id);
        if (typeof event.idempotency_key === 'string' && !keys.has(event.idempotency_key)) keys.set(event.idempotency_key, offset);
      }
    }
    if (end !== stat.size && !partial) throw new LogChanged(file);
    if (cached) {
      for (const id of ids) cached.ids.add(id);
      for (const [key, offset] of keys) if (!cached.keys.has(key)) cached.keys.set(key, offset);
    }
    return {
      ids: cached?.ids || ids, keys: cached?.keys || keys, stat, hash, end, partial, terminated, workspaceId,
      tail,
    };
  } finally { fs.closeSync(fd); }
}

/** Sidecars are derived data. Verify the checksum before using any offsets. */
function readArchiveIndex(file, stat) {
  let fd;
  try {
    fd = fs.openSync(archiveIndexPath(file), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
    const sidecarStat = fs.fstatSync(fd);
    if (!sidecarStat.isFile()) return null;
    const { body, checksum } = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (typeof body !== 'string' || sha256(body) !== checksum) return null;
    const { version, source, digest, ids, missingId, keys, workspaceId, tail } = JSON.parse(body);
    if (version !== 2 || JSON.stringify(source) !== JSON.stringify(fingerprint(stat)) || typeof digest !== 'string' || !hashPattern.test(digest)
      || (workspaceId !== null && typeof workspaceId !== 'string') || !validTail(tail)
      || !Array.isArray(ids) || !Array.isArray(keys) || !keys.every((entry) =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Number.isSafeInteger(entry[1]) && entry[1] >= 0 && entry[1] < stat.size)) return null;
    const uniqueIds = new Set(ids);
    if (missingId) uniqueIds.add(undefined);
    return { ids: uniqueIds, keys: new Map(keys), digest, stat, sidecarStat, workspaceId, tail };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || ['ENOENT', 'ELOOP'].includes(error.code)) return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function validTail(tail) {
  if (tail === null) return true;
  if (!tail || typeof tail !== 'object') return false;
  if (tail.seq === null || tail.seq === 0) return tail.hash === null;
  return Number.isSafeInteger(tail.seq) && tail.seq > 0 && typeof tail.hash === 'string' && hashPattern.test(tail.hash);
}

function publishArchiveIndex(file, part, stat) {
  const index = archiveIndexPath(file);
  const temp = `${index}.${crypto.randomUUID()}.tmp`;
  const digest = part.digest || part.hash.copy().digest('hex');
  const body = JSON.stringify({
    version: 2, source: fingerprint(stat), digest, workspaceId: part.workspaceId, tail: part.tail,
    ids: [...part.ids].filter((id) => id !== undefined), missingId: part.ids.has(undefined), keys: [...part.keys],
  });
  try {
    writeFileSyncDurable(temp, `${JSON.stringify({ body, checksum: sha256(body) })}\n`);
    const sidecarStat = fs.lstatSync(temp);
    if (!sameStat(stat, logStat(file))) throw new LogChanged(file);
    fs.renameSync(temp, index);
    fsyncDirectory(path.dirname(index));
    // The rename can change ctime. Cache the identity actually published.
    const published = fs.lstatSync(index);
    return {
      ids: part.ids, keys: part.keys, digest, stat, workspaceId: part.workspaceId, tail: part.tail,
      sidecarStat: sameFile(sidecarStat, published) ? published : null,
    };
  } finally { fs.rmSync(temp, { force: true }); }
}

function hashArchive(file, stat) {
  const fd = openLog(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
  try {
    if (!sameStat(stat, fs.fstatSync(fd))) throw new LogChanged(file);
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    for (let pos = 0; pos < stat.size;) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - pos), pos);
      if (read === 0) throw new LogChanged(file);
      hash.update(buffer.subarray(0, read));
      pos += read;
    }
    if (!sameStat(stat, fs.fstatSync(fd))) throw new LogChanged(file);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

/** A numeric suffix can be a sequence number or part of a live workspace ID. */
function firstLogWorkspace(file, stat, ignoreMalformed = false) {
  let fd;
  try { fd = openLog(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) return undefined;
    for (const { bytes, complete } of logRecords(fd, stat.size)) {
      const text = bytes.toString('utf8');
      if (!text.trim()) continue;
      try { return JSON.parse(text)?.workspace_id; }
      catch (error) {
        if ((ignoreMalformed || !complete) && error instanceof SyntaxError) return undefined;
        throw error;
      }
    }
    return undefined;
  } finally { fs.closeSync(fd); }
}

/** Parse the single log line that starts at `offset`, or null if it is gone. */
function readEventAt(file, offset, expected) {
  let fd;
  try { fd = openLog(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Non-regular event logs are forbidden.');
    if (expected && !sameFile(expected, stat)) return null;
    const size = stat.size;
    const buffer = Buffer.alloc(16 * 1024), chunks = [];
    for (let position = offset; position < size;) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (read === 0) break;
      const newline = buffer.indexOf(0x0a);
      if (newline !== -1 && newline < read) { chunks.push(Buffer.from(buffer.subarray(0, newline))); break; }
      chunks.push(Buffer.from(buffer.subarray(0, read)));
      position += read;
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  } finally { fs.closeSync(fd); }
}

export class JsonlEventStore {
  // Closed archives and the append-only live cursor are cached separately.
  #indexes = new Map();
  #sign;
  #replicaOnly;
  #allowWitnessedRestore;
  constructor(root, options = {}) {
    this.#allowWitnessedRestore = options.allowWitnessedRestore === true;
    this.#replicaOnly = options.replicaOnly === true;
    this.#sign = eventSigner(options.signing, { requirePostQuantum: options.requirePostQuantum });
    this.root = resolveStorageRoot(root, options.createRoot !== false);
    this.lockOptions = options.lock || {};
    // Rotation cap in bytes per live log (SSSS_EVENT_MAX_BYTES, default 32 MiB,
    // 0 disables). Without it a single append-only log grows without bound --
    // one reached 653 MB and made the vault impossible to back up, because
    // GitHub hard-rejects blobs over 100 MB.
    const cap = Number(options.maxBytes ?? process.env.SSSS_EVENT_MAX_BYTES ?? 32 * 1024 * 1024);
    this.maxBytes = Number.isFinite(cap) && cap >= 0 ? cap : 32 * 1024 * 1024;
  }
  #file(workspaceId) {
    assertEventWorkspace(workspaceId);
    return path.join(this.root, `${workspaceId}.jsonl`);
  }
  /**
   * Archive segments for one workspace, in replay order.
   *
   * Segments are named `<workspaceId>.<seq>.jsonl` with a fixed-width
   * zero-padded sequence. Replay concatenates archives in numerical order,
   * then the live log.
   */
  #archives(workspaceId) {
    const prefix = `${workspaceId}.`;
    const suffix = '.jsonl';
    let names;
    try { names = fs.readdirSync(this.root); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return names
      .filter((n) => n.startsWith(prefix) && n.endsWith(suffix) && /^\d+$/.test(n.slice(prefix.length, -suffix.length)))
      .sort((a, b) => {
        const ai = Number(a.slice(prefix.length, -suffix.length));
        const bi = Number(b.slice(prefix.length, -suffix.length));
        return ai - bi;
      })
      .map((n) => path.join(this.root, n));
  }
  /**
   * Moves the live log aside once it passes the cap, preserving every byte and
   * the original line order. The live file is renamed, never rewritten or
   * truncated, so no consumer holding a cursor loses a record: archives hold
   * strictly older events and replay() yields archives first, then live.
   *
   * The live cursor already has the digest, IDs and key offsets for the new
   * archive. Publish them before appending to the next live log.
   */
  async #rotate(file, workspaceId, state) {
    if (this.maxBytes <= 0 || (state.live?.stat.size || 0) <= this.maxBytes) return;
    // Continue the sequence from the highest existing archive rather than the
    // count, so a gap (a manually removed segment) cannot cause a collision.
    const existing = this.#archives(workspaceId);
    let seq = 1;
    for (const p of existing) {
      const m = /\.(\d+)\.jsonl$/.exec(p);
      if (m) seq = Math.max(seq, Number(m[1]) + 1);
    }
    const target = path.join(this.root, `${workspaceId}.${String(seq).padStart(4, '0')}.jsonl`);
    // A workspace can have the same name as the proposed archive. Take its
    // writer lock before reserving the name. Locks always nest toward longer IDs.
    await withFileLock(`${target}.lock`, () => {
      if (logStat(target)) return;
      fs.renameSync(file, target);
      const closed = state.live;
      state.live = null;
      const part = publishArchiveIndex(target, closed, logStat(target));
      state.archives.set(target, part);
      this.#mergeArchive(state, target, part);
    }, this.lockOptions);
  }

  #mergeArchive(state, file, part) {
    state.archiveTail = combineTails(state.archiveTail, part.tail);
    for (const id of part.ids) state.ids.add(id);
    for (const [key, offset] of part.keys) {
      if (!state.keys.has(key)) state.keys.set(key, { file, offset });
    }
  }

  #syncArchives(workspaceId, state, write) {
    const archives = new Map();
    for (const archive of this.#archives(workspaceId)) {
      const stat = logStat(archive);
      if (!stat) continue;
      const previous = state.archives.get(archive);
      const sidecarStat = fs.lstatSync(archiveIndexPath(archive), { throwIfNoEntry: false });
      const sameSource = previous && sameStat(stat, previous.stat);
      if (sameSource) {
        if (sameStat(sidecarStat, previous.sidecarStat)) {
          archives.set(archive, previous);
          continue;
        }
        if (write) {
          // The cached canonical index still describes this archive. Restore
          // its sidecar without trusting externally changed index contents.
          previous.sidecarStat = publishArchiveIndex(archive, previous, stat).sidecarStat;
          archives.set(archive, previous);
          continue;
        }
      }
      let part = readArchiveIndex(archive, stat);
      if (!part) {
        part = sameSource ? previous : loadIndex(archive, stat);
        if (part.workspaceId === path.basename(archive, '.jsonl')) continue;
        if (write) part = publishArchiveIndex(archive, part, stat);
        else part = { ...part, sidecarStat: null };
      }
      if (part.workspaceId === path.basename(archive, '.jsonl')) continue;
      archives.set(archive, part);
    }
    // The usual rotation only extends the archive list. Reaggregate when a
    // previously known segment was replaced, removed or moved out of order.
    const entries = [...archives];
    const prefix = [...state.archives].every(([file, part], i) =>
      entries[i]?.[0] === file && entries[i][1] === part);
    if (!prefix) {
      state.ids.clear();
      state.keys.clear();
      state.archiveTail = null;
    }
    for (const [file, part] of entries.slice(prefix ? state.archives.size : 0)) this.#mergeArchive(state, file, part);
    state.archives = archives;
  }

  #archivesChanged(archives) {
    for (const [archive, part] of archives) {
      if (!sameStat(logStat(archive), part.stat)) return true;
      const sidecar = fs.lstatSync(archiveIndexPath(archive), { throwIfNoEntry: false });
      if (!sameStat(sidecar, part.sidecarStat)) return true;
    }
    return false;
  }

  #index(file, write) {
    const workspaceId = path.basename(file, '.jsonl');
    const cached = this.#indexes.get(file);
    const state = cached || { archives: new Map(), ids: new Set(), keys: new Map(), live: null, archiveTail: null };
    const stat = logStat(file);
    const previous = state.live;
    if (!cached || !sameFile(previous?.stat, stat) || stat.size < previous.stat.size
      || (write && this.#archivesChanged(state.archives))) {
      this.#syncArchives(workspaceId, state, write);
    }
    if (!stat) state.live = null;
    else if (!previous || !sameStat(previous.stat, stat) || (write && previous.partial)) {
      const tail = previous?.terminated && sameFile(previous.stat, stat)
        && (stat.size > previous.stat.size || (previous.partial && sameStat(previous.stat, stat)));
      state.live = loadIndex(file, stat, tail ? previous : null, !write);
    }
    // A reader can land between rotation's rename and its next append. If
    // the live inode changed during the snapshot, re-discover the archives.
    if (!write) {
      const after = logStat(file);
      if ((stat || after) && !sameFile(stat, after)) throw new LogChanged(file);
    }
    this.#indexes.set(file, state);
    return state;
  }
  /**
   * The first event committed under (workspace, key), or null (spec §6.4).
   * The index holds only offsets; the event itself is read on a hit, which
   * only a retry causes. A segment rotated between the index read and the
   * line read is detected by the key check and retried once on a fresh index.
   */
  async findByIdempotencyKey(workspaceId, idempotencyKey) {
    const file = this.#file(workspaceId);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const state = this.#index(file, false);
        const live = state.live?.keys.get(idempotencyKey);
        const entry = state.keys.get(idempotencyKey) ?? (live === undefined ? null : { file, offset: live, stat: state.live.stat });
        if (!entry) return null;
        const event = readEventAt(entry.file, entry.offset, entry.stat);
        if (event?.idempotency_key === idempotencyKey && event.workspace_id === workspaceId) return event;
      } catch (error) {
        if (!(error instanceof LogChanged) || attempt === 1) throw error;
      }
      this.#indexes.delete(file);
    }
    return null;
  }
  async append(event) {
    if (this.#replicaOnly) throw new Error('Replica-only store does not accept local writes.');
    event = eventDraft(event);
    const file = this.#file(event.workspace_id);
    return withFileLock(`${file}.lock`, () => this.#appendLocked(file, event), this.lockOptions);
  }
  /** Append original signed records to an isolated archive mirror, not a live application vault. */
  async appendReplicaBatch(batch, { workspaceId, resolveKey } = {}) {
    if (!this.#replicaOnly) throw new Error('Replica import requires a replica-only store.');
    const file = this.#file(workspaceId);
    const input = structuredClone(batch);
    return withFileLock(file + '.lock', async () => {
      const report = await this.verify({ workspaceId, resolveKey });
      if (!report.ok || report.legacy) throw new Error('Local replica is invalid or has an unanchored legacy prefix.');
      const { records, checkpoint } = verifyEventBatch(input, { workspaceId, after: report.checkpoint, resolveKey });
      const state = this.#index(file, false);
      const ids = new Set([...state.ids, ...(state.live?.ids || [])]);
      for (const record of records) {
        if (ids.has(record.event_id)) throw new Error('Duplicate event_id in replica history.');
        ids.add(record.event_id);
      }
      for (const record of records) await this.#appendLocked(file, record, true);
      return { checkpoint, appended: records.length };
    }, this.lockOptions);
  }

  /** Owner-only restoration of an exact independently witnessed missing suffix.
   * Never repairs or overwrites invalid bytes and never signs new events.
   * The caller must authenticate the expected checkpoint and authorize recovery.
   */
  async restoreWitnessedBatch(batch, { workspaceId, resolveKey, expectedCheckpoint } = {}) {
    if (this.#replicaOnly || !this.#allowWitnessedRestore) throw new Error('Writer recovery requires an explicitly enabled original writer store.');
    assertReplicaCheckpoint(expectedCheckpoint, workspaceId);
    if (!expectedCheckpoint || typeof resolveKey !== 'function') throw new Error('Independent recovery checkpoint required.');
    const file = this.#file(workspaceId), input = structuredClone(batch), target = structuredClone(expectedCheckpoint);
    const pq = (id, workspace, alg, seq) => alg === 'ML-DSA-87' ? resolveKey(id, workspace, alg, seq) : null;
    return withFileLock(file + '.lock', async () => {
      const report = await this.verify({ workspaceId, resolveKey: pq, requirePostQuantum: true });
      if (!report.ok || report.legacy || report.events !== (report.checkpoint?.seq ?? 0) || report.signatures_verified !== report.events) throw new Error('Invalid local recovery prefix.');
      const { records, checkpoint } = verifyEventBatch(input, { workspaceId, after: report.checkpoint, resolveKey: pq });
      if (!records.length || !sameReplicaCheckpoint(checkpoint, target)) throw new Error('Recovery suffix must reach exact witnessed checkpoint.');
      const state = this.#index(file, false);
      const ids = new Set([...state.ids, ...(state.live?.ids || [])]);
      for (const record of records) {
        if (ids.has(record.event_id)) throw new Error('Duplicate event_id in recovery history.');
        ids.add(record.event_id);
      }
      for (const record of records) await this.#appendLocked(file, record, true);
      const restored = await this.verify({ workspaceId, resolveKey: pq, requirePostQuantum: true, expectedCheckpoint: target });
      if (!restored.ok || restored.legacy || restored.signatures_verified !== target.seq || !sameReplicaCheckpoint(restored.checkpoint, target)) throw new Error('Recovery readback mismatch.');
      return { checkpoint: target, appended: records.length };
    }, this.lockOptions);
  }

  async #appendLocked(file, event, sealed = false) {
    const state = this.#index(file, true);
    if (state.live?.workspaceId && state.live.workspaceId !== event.workspace_id) {
      throw new Error('Event workspace name collides with a rotated segment.');
    }
    if (state.ids.has(event.event_id) || state.live?.ids.has(event.event_id)) throw new Error(`Duplicate event_id '${event.event_id}'.`);
    const tail = combineTails(state.archiveTail, state.live?.tail);
    if (tail?.seq === null) this.#indexes.delete(file);
    if (sealed) {
      if (tail?.seq === null || event.seq !== (tail?.seq ?? 0) + 1 || event.prev_hash !== (tail?.hash ?? null)) {
        throw new Error('Replica chain changed before append.');
      }
    } else event = await sealEvent(event, tail, this.#sign);
    const nextTail = eventLink(event);
    // Rotate before writing so the live log never exceeds the cap by more than
    // a single line. Safe under the append lock: no other writer is mid-append.
    await this.#rotate(file, event.workspace_id, state);
    const live = state.live;
    const before = live?.stat;
    // A legacy log can end with a valid JSON record that has no separator.
    const separator = live?.terminated === false ? '\n' : '';
    const line = `${separator}${JSON.stringify(event)}\n`;
    state.live = null;
    const fd = openLog(file, APPEND_FLAGS, 0o600);
    let after;
    try {
      fs.writeFileSync(fd, line);
      // The append is the commit point (spec §6.3): it is on disk before the
      // kernel reports success, and so is a log this append created.
      fs.fsyncSync(fd);
      after = fs.fstatSync(fd);
    } finally { fs.closeSync(fd); }
    if (!before) fsyncDirectory(this.root);
    // Advance the cursor only after the commit point and only on this inode.
    const offset = before?.size || 0;
    const expectedSize = offset + Buffer.byteLength(line);
    if (after.size === expectedSize && (!before || sameFile(before, after))) {
      const ids = live?.ids || new Set(), keys = live?.keys || new Map();
      const hash = live?.hash || crypto.createHash('sha256');
      ids.add(event.event_id);
      if (typeof event.idempotency_key === 'string' && !keys.has(event.idempotency_key)) {
        keys.set(event.idempotency_key, offset + separator.length);
      }
      state.live = {
        ids, keys, stat: after, hash: hash.update(line), end: after.size, partial: false, terminated: true,
        workspaceId: event.workspace_id, tail: nextTail,
      };
    }
    return event;
  }

  /** Build derived indexes for closed segments, or verify them without writes. */
  maintainArchiveIndexes({ workspaceId, check = false } = {}) {
    if (workspaceId !== undefined) this.#file(workspaceId);
    let archives;
    if (workspaceId !== undefined) archives = this.#archives(workspaceId);
    else {
      let names;
      try { names = fs.readdirSync(this.root); }
      catch (error) { if (error.code !== 'ENOENT') throw error; names = []; }
      archives = names
        .filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.\d+\.jsonl$/.test(name))
        .map((name) => path.join(this.root, name));
    }
    const report = { archives: 0, bytes: 0, current: true, rebuilt: 0 };
    for (const file of archives) {
      const stat = logStat(file);
      const owner = workspaceId ?? path.basename(file).replace(/\.\d+\.jsonl$/, '');
      if (!stat || firstLogWorkspace(file, stat) !== owner) continue;
      report.archives++;
      report.bytes += stat.size;
      const index = readArchiveIndex(file, stat);
      const current = index && hashArchive(file, stat) === index.digest;
      if (current) continue;
      if (check) report.current = false;
      else {
        publishArchiveIndex(file, loadIndex(file, stat), stat);
        report.rebuilt++;
      }
    }
    return report;
  }

  #snapshot(workspaceId) {
    let files;
    if (workspaceId !== undefined) files = [...this.#archives(workspaceId), this.#file(workspaceId)];
    else {
      try {
        files = fs.readdirSync(this.root)
          .filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\.\d+)?\.jsonl$/.test(name))
          .map((name) => path.join(this.root, name));
      } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }
    const groups = new Map();
    for (const file of files) {
      const stat = logStat(file);
      if (!stat) continue;
      const name = path.basename(file, '.jsonl');
      const suffix = /^(.*)\.(\d+)$/.exec(name);
      let owner = name, archive = null;
      // A numbered name belongs to its own workspace if the first event
      // names it. Otherwise treat it as an archive of the parent workspace.
      if (suffix?.[1] && firstLogWorkspace(file, stat, true) !== name) {
        owner = suffix[1];
        archive = Number(suffix[2]);
      }
      if (workspaceId !== undefined && owner !== workspaceId) continue;
      if (!groups.has(owner)) groups.set(owner, []);
      groups.get(owner).push({ file, stat, workspaceId: owner, archive });
    }
    return [...groups.keys()].sort().flatMap((owner) =>
      groups.get(owner).sort((a, b) => (a.archive ?? Infinity) - (b.archive ?? Infinity)));
  }

  *#records(files, start = 0, strict = false) {
    let cursor = 0;
    for (const { file, stat, workspaceId } of files) {
      let fd;
      try { fd = openLog(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (strict) throw new LogChanged(file);
        continue;
      }
      try {
        const current = fs.fstatSync(fd);
        if (!current.isFile()) throw new Error('Non-regular event logs are forbidden.');
        if (strict && !sameStat(stat, current)) throw new LogChanged(file);
        let line = 0;
        for (const { bytes, complete } of logRecords(fd, strict ? stat.size : current.size)) {
          line++;
          let body;
          try { body = strict ? strictUtf8.decode(bytes) : bytes.toString('utf8'); }
          catch {
            yield { cursor: ++cursor, file: path.basename(file), line, workspaceId, readError: 'invalid_utf8' };
            continue;
          }
          if (!body.trim() || ++cursor <= start) continue;
          let event, readError;
          try { event = JSON.parse(body); }
          catch (error) { if (!strict) throw error; readError = 'invalid_json'; }
          if (strict && !complete && event?.schema_version === 2) readError = 'unterminated_record';
          yield { cursor, event, file: path.basename(file), line, workspaceId, readError };
        }
      } finally { fs.closeSync(fd); }
    }
  }

  async *replay({ workspaceId, cursor = 0 } = {}) {
    for (const entry of this.#records(this.#snapshot(workspaceId), cursor)) {
      if (entry.event?.workspace_id !== entry.workspaceId) throw new Error('Event workspace does not match its log.');
      yield { cursor: entry.cursor, event: entry.event };
    }
  }

  async #inspect(workspaceId, options) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const snapshot = this.#snapshot(workspaceId);
        const report = await inspectEventChain(this.#records(snapshot, 0, true), options);
        const after = this.#snapshot(workspaceId);
        if (snapshot.length === after.length && snapshot.every((entry, i) =>
          entry.file === after[i].file && sameStat(entry.stat, after[i].stat))) return report;
      } catch (error) {
        if (!(error instanceof LogChanged)) throw error;
      }
    }
    throw new Error('Event log changed during verification.');
  }

  verify({ workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum = false } = {}) {
    return this.#inspect(workspaceId, { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum });
  }

  merkleRoot({ workspaceId = 'default', from, to, resolveKey, expectedCheckpoint, requirePostQuantum = false } = {}) {
    return this.#inspect(workspaceId, { workspaceId, resolveKey, expectedCheckpoint, requirePostQuantum, range: eventRange(from, to) });
  }
}

function combineTails(older, newer) {
  if (older?.seq === null || (older?.seq > 0 && newer && !(newer.seq > older.seq))) return invalidTail;
  return newer ?? older;
}
