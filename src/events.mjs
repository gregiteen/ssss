/** Canonical immutable SSSS event envelope and stores. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from './file-lock.mjs';
import { fsyncDirectory, resolveStorageRoot, writeFileSyncDurable } from './durable-fs.mjs';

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

export class MemoryEventStore {
  #events = [];
  #ids = new Set();
  #keys = new Map();
  async append(event) {
    if (this.#ids.has(event.event_id)) throw new Error(`Duplicate event_id '${event.event_id}'.`);
    const frozen = structuredClone(event);
    this.#events.push(frozen);
    this.#ids.add(frozen.event_id);
    const id = keyId(frozen.workspace_id, frozen.idempotency_key);
    if (!this.#keys.has(id)) this.#keys.set(id, frozen);
    return structuredClone(frozen);
  }
  /** The first event committed under (workspace, key), or null (spec §6.4). */
  async findByIdempotencyKey(workspaceId, idempotencyKey) {
    const event = this.#keys.get(keyId(workspaceId, idempotencyKey));
    return event ? structuredClone(event) : null;
  }
  async *replay(options = {}) {
    for (let index = options.cursor || 0; index < this.#events.length; index++) {
      const event = this.#events[index];
      if (options.workspaceId && event.workspace_id !== options.workspaceId) continue;
      yield { cursor: index + 1, event: structuredClone(event) };
    }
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
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const newline = Buffer.from('\n');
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

function* logLines(fd, size) {
  for (const record of logRecords(fd, size)) yield record.bytes.toString('utf8');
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
    for (const { offset, end: next, bytes, complete } of logRecords(fd, stat.size, end)) {
      if (!complete && partialTail) { partial = true; continue; }
      hash.update(bytes);
      if (complete) hash.update(newline);
      end = next;
      terminated = complete;
      const text = bytes.toString('utf8');
      if (text.trim()) {
        const event = JSON.parse(text);
        ids.add(event.event_id);
        if (typeof event.idempotency_key === 'string' && !keys.has(event.idempotency_key)) keys.set(event.idempotency_key, offset);
      }
    }
    if (end !== stat.size && !partial) throw new LogChanged(file);
    if (cached) {
      for (const id of ids) cached.ids.add(id);
      for (const [key, offset] of keys) if (!cached.keys.has(key)) cached.keys.set(key, offset);
    }
    return { ids: cached?.ids || ids, keys: cached?.keys || keys, stat, hash, end, partial, terminated };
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
    const { version, source, digest, ids, missingId, keys } = JSON.parse(body);
    if (version !== 1 || JSON.stringify(source) !== JSON.stringify(fingerprint(stat)) || typeof digest !== 'string' || !hashPattern.test(digest)
      || !Array.isArray(ids) || !Array.isArray(keys) || !keys.every((entry) =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Number.isSafeInteger(entry[1]) && entry[1] >= 0 && entry[1] < stat.size)) return null;
    const uniqueIds = new Set(ids);
    if (missingId) uniqueIds.add(undefined);
    return { ids: uniqueIds, keys: new Map(keys), digest, stat, sidecarStat };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || ['ENOENT', 'ELOOP'].includes(error.code)) return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function publishArchiveIndex(file, part, stat) {
  const index = archiveIndexPath(file);
  const temp = `${index}.${crypto.randomUUID()}.tmp`;
  const digest = part.digest || part.hash.copy().digest('hex');
  const body = JSON.stringify({
    version: 1, source: fingerprint(stat), digest,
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
    return { ids: part.ids, keys: part.keys, digest, stat, sidecarStat: sameFile(sidecarStat, published) ? published : null };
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
function belongsToArchive(file, stat, workspaceId) {
  let fd;
  try { fd = openLog(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) return false;
    for (const { bytes, complete } of logRecords(fd, stat.size)) {
      const text = bytes.toString('utf8');
      if (!text.trim()) continue;
      try { return JSON.parse(text)?.workspace_id === workspaceId; }
      catch (error) {
        if (!complete && error instanceof SyntaxError) return false;
        throw error;
      }
    }
    return false;
  } finally { fs.closeSync(fd); }
}

/** Parse the single log line that starts at `offset`, or null if it is gone. */
function readEventAt(file, offset, expected) {
  let fd;
  try { fd = openLog(file, fs.constants.O_RDONLY | NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fs.fstatSync(fd);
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
  constructor(root, options = {}) {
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
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspaceId || '')) throw new Error('Unsafe event workspace_id.');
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
  #rotate(file, workspaceId, state) {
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
    if (fs.existsSync(target)) return;
    try {
      fs.renameSync(file, target);
    } catch {
      // Leave the oversized log in place rather than lose it; the next append
      // retries. Growth stays bounded by the cap check on every append.
      return;
    }
    const closed = state.live;
    state.live = null;
    const part = publishArchiveIndex(target, closed, logStat(target));
    state.archives.set(target, part);
    this.#mergeArchive(state, target, part);
  }

  #mergeArchive(state, file, part) {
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
        if (write) part = publishArchiveIndex(archive, part, stat);
        else part = { ...part, sidecarStat: null };
      }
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
    const state = cached || { archives: new Map(), ids: new Set(), keys: new Map(), live: null };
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
    const file = this.#file(event.workspace_id);
    return withFileLock(`${file}.lock`, () => this.#appendLocked(file, event), this.lockOptions);
  }
  #appendLocked(file, event) {
    const state = this.#index(file, true);
    if (state.ids.has(event.event_id) || state.live?.ids.has(event.event_id)) throw new Error(`Duplicate event_id '${event.event_id}'.`);
    // Rotate before writing so the live log never exceeds the cap by more than
    // a single line. Safe under the append lock: no other writer is mid-append.
    this.#rotate(file, event.workspace_id, state);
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
      state.live = { ids, keys, stat: after, hash: hash.update(line), end: after.size, partial: false, terminated: true };
    }
    return structuredClone(event);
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
      if (!stat || !belongsToArchive(file, stat, owner)) continue;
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
  async *replay(options = {}) {
    // Replay order is archives-then-live, oldest first. A plain alphabetical
    // sort would put `default.0001.jsonl` before `default.jsonl` (correct by
    // accident) but break as soon as a workspace has a name that sorts after a
    // digit, and live-first would replay new events before old ones.
    const files = options.workspaceId
      ? [...this.#archives(options.workspaceId), this.#file(options.workspaceId)]
      : (() => {
          let names;
          try { names = fs.readdirSync(this.root); }
          catch (error) { if (error.code === 'ENOENT') return []; throw error; }
          const workspaces = new Set();
          for (const name of names) {
            const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127}?)(?:\.\d+)?\.jsonl$/.exec(name);
            if (m) workspaces.add(m[1]);
          }
          return [...workspaces].sort().flatMap((w) => [...this.#archives(w), this.#file(w)]);
        })();
    let cursor = 0;
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Symlinked event logs are forbidden.');
      const fd = openLog(file, fs.constants.O_RDONLY | NOFOLLOW);
      try {
        for (const line of logLines(fd, fs.fstatSync(fd).size)) {
          if (!line.trim()) continue;
          cursor++;
          if (cursor <= (options.cursor || 0)) continue;
          yield { cursor, event: JSON.parse(line) };
        }
      } finally { fs.closeSync(fd); }
    }
  }
}
