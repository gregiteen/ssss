/** Cross-process exclusive lock files for the reference file adapters. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const CREATE_EXCLUSIVE = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW;
const HOST = os.hostname();
let scope = HOST;
if (process.platform === 'linux') {
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    scope = `${HOST}:${boot}:${fs.readlinkSync('/proc/self/ns/pid')}`;
  } catch { /* PID scope information can be restricted. */ }
}
const HOST_ID = crypto.createHash('sha256').update(scope).digest('hex').slice(0, 16);
let ownStart;
let heartbeatWorker;

function heartbeatFor(file, token, staleMs) {
  if (!heartbeatWorker) {
    try {
      heartbeatWorker = new Worker(new URL('./file-lock-heartbeat.mjs', import.meta.url), { execArgv: [] });
      heartbeatWorker.on('error', () => { heartbeatWorker = null; });
      heartbeatWorker.unref();
    } catch { return () => {}; /* Local liveness checks still protect the holder. */ }
  }
  const worker = heartbeatWorker;
  const interval = Math.max(1, Math.min(10_000, Math.floor(staleMs / 3)));
  worker.postMessage({ file, token, interval });
  return () => worker.postMessage({ token });
}

export const FILE_LOCK_DEFAULTS = Object.freeze({ timeoutMs: 40_000, staleMs: 30_000 });

export class FileLockTimeoutError extends Error {
  constructor(lockPath, snapshot) {
    const pid = snapshot?.holder?.pid;
    const acquired = Date.parse(snapshot?.holder?.acquired_at);
    const since = Number.isFinite(acquired) ? acquired : snapshot?.stat.mtimeMs;
    const age = since === undefined ? 'unknown' : `${Math.max(0, Date.now() - since)} ms`;
    super(`Timed out waiting for lock '${path.basename(lockPath)}' (holder PID ${pid ?? 'unknown'}, age ${age}).`);
    this.name = 'FileLockTimeoutError';
    this.code = 'SSSS_LOCK_TIMEOUT';
  }
}

function notRegular(lockPath) {
  return new Error(`Lock '${path.basename(lockPath)}' is not a regular file.`);
}

function readLock(lockPath) {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw notRegular(lockPath);
  let fd;
  try { fd = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw notRegular(lockPath);
    throw error;
  }
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile()) throw notRegular(lockPath);
    let holder = null;
    try { holder = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return { stat: current, holder };
  } finally { fs.closeSync(fd); }
}

function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const proc = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const start = proc.slice(proc.lastIndexOf(')') + 2).split(' ')[19];
      return start && `linux:${start}`;
    }
    if (process.platform === 'darwin') {
      return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
      }).trim() || undefined;
    }
  } catch { /* An unreadable start time is not evidence that the process is gone. */ }
}

function pidIsGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function mayReap(snapshot, staleMs) {
  if (!snapshot) return false;
  const { holder, stat } = snapshot;
  const stale = Date.now() - stat.mtimeMs >= staleMs;
  if (holder?.host === HOST && (!holder.scope || holder.scope === HOST_ID)
    && Number.isSafeInteger(holder.pid) && holder.pid > 0) {
    if (holder.abandoned === true || pidIsGone(holder.pid)) return true;
    // A local holder can block in synchronous I/O or be suspended. Its PID
    // takes precedence over heartbeat age, unless it has since been reused.
    if (!stale || !holder.process_start) return false;
    const start = processStart(holder.pid);
    return Boolean(start && start !== holder.process_start);
  }
  return stale;
}

const sameFile = (a, b) => a?.dev === b.dev && a.ino === b.ino;

function tryAcquire(lockPath, createDir) {
  if (ownStart === undefined) ownStart = processStart(process.pid) ?? null;
  let fd;
  try { fd = fs.openSync(lockPath, CREATE_EXCLUSIVE, 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') return null;
    if (error.code === 'ELOOP') throw notRegular(lockPath);
    if (error.code === 'ENOENT' && createDir) {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      return tryAcquire(lockPath, false);
    }
    throw error;
  }
  const stat = fs.fstatSync(fd);
  try {
    const holder = {
      pid: process.pid, host: HOST, scope: HOST_ID, token: crypto.randomUUID(),
      acquired_at: new Date().toISOString(), process_start: ownStart,
    };
    fs.writeFileSync(fd, JSON.stringify(holder));
    return { fd, stat, holder };
  } catch (error) {
    fs.closeSync(fd);
    // A failed publication never enters the critical section. Leave recovery
    // to the same protocol as for a crash during publication.
    throw error;
  }
}

function reapersPending(directory) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(`Invalid lock recovery directory '${path.basename(directory)}'.`);
  let markers;
  try { markers = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  let pending = false;
  for (const name of markers) {
    const [host, pidText] = name.split('.');
    const pid = Number(pidText);
    if (host === HOST_ID && Number.isSafeInteger(pid) && pid > 0 && pidIsGone(pid)) {
      try { fs.rmdirSync(path.join(directory, name)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    } else {
      pending = true;
    }
  }
  return pending;
}

function recover(lockPath, directory, staleMs) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`Invalid lock recovery directory '${path.basename(directory)}'.`);
  const marker = path.join(directory, `${HOST_ID}.${process.pid}.${crypto.randomUUID()}`);
  fs.mkdirSync(marker, { mode: 0o700 });
  try {
    // A contender can replace the path between our observation and unlink.
    // It cannot enter its callback until this marker is gone, at which point
    // it must confirm it still owns the path. Publish before observing.
    const snapshot = readLock(lockPath);
    if (mayReap(snapshot, staleMs)) {
      const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (sameFile(current, snapshot.stat) && current.mtimeMs === snapshot.stat.mtimeMs) {
        try { fs.unlinkSync(lockPath); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  } finally { fs.rmdirSync(marker); }
}

function release(lockPath, owned) {
  try {
    if (sameFile(fs.lstatSync(lockPath, { throwIfNoEntry: false }), owned.stat)) fs.unlinkSync(lockPath);
  } finally { fs.closeSync(owned.fd); }
}

function abandon(owned) {
  try {
    const bytes = Buffer.from(JSON.stringify({ ...owned.holder, abandoned: true }));
    fs.writeSync(owned.fd, bytes, 0, bytes.length, 0);
  } finally { fs.closeSync(owned.fd); }
}

/** Run fn while holding lockPath. With createDir, create its parent (0700) if missing. */
export async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? FILE_LOCK_DEFAULTS.timeoutMs;
  const staleMs = options.staleMs ?? FILE_LOCK_DEFAULTS.staleMs;
  const deadline = performance.now() + timeoutMs;
  const directory = `${lockPath}.reapers`;
  let owned;
  try {
    for (let delay = 1; ; delay = Math.min(delay * 2, 50)) {
      if (!owned && !reapersPending(directory)) owned = tryAcquire(lockPath, options.createDir);
      if (owned && !reapersPending(directory)) {
        if (sameFile(fs.lstatSync(lockPath, { throwIfNoEntry: false }), owned.stat)) break;
        fs.closeSync(owned.fd);
        owned = null;
      }
      let snapshot = readLock(lockPath);
      if (!owned && mayReap(snapshot, staleMs)) {
        recover(lockPath, directory, staleMs);
        snapshot = readLock(lockPath);
        if (!snapshot && !reapersPending(directory)) continue;
      }
      if (performance.now() >= deadline) throw new FileLockTimeoutError(lockPath, snapshot);
      await new Promise((resolve) => setTimeout(resolve, delay * (1 + Math.random())));
    }
  } catch (error) {
    if (owned) abandon(owned);
    throw error;
  }
  let stopHeartbeat;
  try { stopHeartbeat = heartbeatFor(lockPath, owned.holder.token, staleMs); }
  catch (error) { release(lockPath, owned); throw error; }
  try { return await fn(); }
  finally {
    try { stopHeartbeat(); }
    finally { release(lockPath, owned); }
  }
}
