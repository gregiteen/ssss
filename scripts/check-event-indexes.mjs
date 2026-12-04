import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { JsonlEventStore } from '../src/events.mjs';
import { withFileLock } from '../src/file-lock.mjs';

const script = fileURLToPath(import.meta.url);
const cli = fileURLToPath(new URL('./ssss.mjs', import.meta.url));
const event = (id, key = id) => ({ schema_version: 1, workspace_id: 'workspace', event_id: id, idempotency_key: key });
const line = (value) => `${JSON.stringify(value)}\n`;
const options = { maxBytes: 0, lock: { staleMs: 80, timeoutMs: 6000 } };
const children = new Set();

function child(root, mode, id) {
  const processHandle = spawn(process.execPath, [script, '--worker', root, mode, id], { stdio: 'inherit' });
  const done = once(processHandle, 'exit').then(([code, signal]) => ({ code, signal }));
  children.add(processHandle);
  processHandle.once('exit', () => children.delete(processHandle));
  return { pid: processHandle.pid, done };
}

async function waitFor(file, present = true) {
  const deadline = Date.now() + 5000;
  while (fs.existsSync(file) !== present) {
    if (Date.now() >= deadline) throw new Error(`File was not signalled: ${file}`);
    await delay(5);
  }
}

function pauseWorker(root, ready, release) {
  fs.writeFileSync(path.join(root, ready), '');
  const deadline = Date.now() + 6000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path.join(root, release))) {
    if (Date.now() >= deadline) throw new Error(`Worker was not released: ${ready}`);
    Atomics.wait(sleeper, 0, 0, 5);
  }
}

async function runWorker(root, mode, id) {
  const store = new JsonlEventStore(root, options);
  const lock = path.join(root, 'workspace.jsonl.lock');
  if (mode === 'crash') {
    await withFileLock(lock, () => process.exit(0));
    return;
  }
  if (mode === 'slow') {
    const fsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
      pauseWorker(root, 'held', 'release');
      fs.fsyncSync = fsync;
      return fsync(fd);
    };
  } else if (mode === 'pause-reap') {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === lock) {
        pauseWorker(root, 'reap-held', 'release-reap');
        fs.unlinkSync = unlink;
      }
      return unlink(file);
    };
  } else {
    fs.writeFileSync(path.join(root, `waiting-${id}`), '');
  }
  await store.append(event(id));
}

// Count unique data files and raw JSONL bytes. Lock files are coordination I/O.
async function measure(root, fn) {
  const { openSync, closeSync, readSync, readFileSync } = fs;
  const descriptors = new Map();
  const logs = new Set(), indexes = new Set();
  let logBytes = 0;
  fs.openSync = (file, ...args) => {
    const fd = openSync(file, ...args);
    if (typeof file === 'string' && path.dirname(file) === root) descriptors.set(fd, path.basename(file));
    return fd;
  };
  fs.closeSync = (fd) => { descriptors.delete(fd); return closeSync(fd); };
  fs.readSync = (fd, ...args) => {
    const count = readSync(fd, ...args);
    const name = descriptors.get(fd);
    if (name?.endsWith('.jsonl') && count) {
      logs.add(name);
      logBytes += count;
    }
    return count;
  };
  fs.readFileSync = (target, ...args) => {
    const name = descriptors.get(target);
    if (name?.endsWith('.jsonl.index.json')) indexes.add(name);
    return readFileSync(target, ...args);
  };
  try {
    await fn();
    return { logs: logs.size, indexes: indexes.size, total: logs.size + indexes.size, logBytes };
  } finally { Object.assign(fs, { openSync, closeSync, readSync, readFileSync }); }
}

function maintenance(vault, args = [], expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cli, 'events', 'index', vault, ...args], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, expectedStatus, result.error?.message || result.stderr);
  return JSON.parse(result.stdout);
}

function seedArchives(root) {
  const count = 25, size = 32 * 1024 * 1024;
  const padding = 'a'.repeat(512 * 1024);
  for (let i = 1; i <= count; i++) {
    const name = `workspace.${String(i).padStart(4, '0')}.jsonl`;
    const archive = path.join(root, name);
    const fd = fs.openSync(archive, 'wx');
    try {
      let bytes = 0;
      for (let j = 0; bytes < size; j++) {
        const prefix = line({ ...event(`archive-${i}-${j}`, j === 0 ? 'shared' : `key-${i}-${j}`), padding: '' });
        const remaining = size - bytes - prefix.length;
        const filler = remaining < 300 * 1024 ? remaining : 256 * 1024;
        const chunk = `${prefix.slice(0, -3)}${padding.slice(0, filler)}"}\n`;
        bytes += fs.writeSync(fd, chunk);
      }
    } finally { fs.closeSync(fd); }
  }
  return count;
}

async function verifyFileReads(vault, baselineModule) {
  const root = path.join(vault, '.events');
  fs.mkdirSync(root);
  const count = seedArchives(root);
  const live = path.join(root, 'workspace.jsonl');
  fs.writeFileSync(live, line(event('seed', 'shared')));
  const bytes = fs.readdirSync(root).filter((name) => name !== 'workspace.jsonl')
    .reduce((total, name) => total + fs.statSync(path.join(root, name)).size, 0);
  assert.equal(bytes, count * 32 * 1024 * 1024);
  const placeholder = fs.readdirSync(root).sort();
  assert.deepEqual(maintenance(vault, ['--check'], 1), { archives: count, bytes, current: false, rebuilt: 0 });
  assert.deepEqual(fs.readdirSync(root).sort(), placeholder, 'Check mode wrote files');
  assert.deepEqual(maintenance(vault), { archives: count, bytes, current: true, rebuilt: count });
  assert.deepEqual(maintenance(vault, ['--check']), { archives: count, bytes, current: true, rebuilt: 0 });

  const store = new JsonlEventStore(root, options);
  const cold = await measure(root, () => store.append(event('cold')));
  assert.deepEqual([cold.logs, cold.indexes], [1, count], 'Fresh writers should read sidecars and the live log');
  assert.equal((await store.findByIdempotencyKey('workspace', 'shared')).event_id, 'archive-1-0');
  await assert.rejects(store.append(event('archive-25-0')), /Duplicate event_id/);
  const other = new JsonlEventStore(root, options);
  const foreign = await other.append(event('foreign'));
  const warm = await measure(root, () => store.append(event('warm')));
  assert.deepEqual(warm, { logs: 1, indexes: 0, total: 1, logBytes: Buffer.byteLength(line(foreign)) });

  const empty = path.join(vault, 'unarchived');
  fs.mkdirSync(empty);
  const noHistory = new JsonlEventStore(empty, options);
  await noHistory.append(event('first'));
  const shortForeign = await new JsonlEventStore(empty, options).append(event('foreign'));
  assert.deepEqual(await measure(empty, () => noHistory.append(event('warm'))),
    { ...warm, logBytes: Buffer.byteLength(line(shortForeign)) },
    'Warm writer read volume changed with archive count');

  let before;
  if (baselineModule) {
    const { JsonlEventStore: Baseline } = await import(pathToFileURL(path.resolve(baselineModule)));
    const previous = new Baseline(root, options);
    await previous.append(event('baseline-warmup'));
    await other.append(event('baseline-external'));
    before = await measure(root, () => previous.append(event('baseline-measured')));
    assert.deepEqual([before.logs, before.indexes], [count + 1, 0]);
  }

  // A writer with a cached archive prefix opens only the newly closed sidecar
  // after a different process/store rotates the live inode.
  const rotator = new JsonlEventStore(root, { ...options, maxBytes: 1 });
  await rotator.append(event('rotation'));
  const afterRotation = await measure(root, () => store.append(event('caught-up')));
  assert.deepEqual([afterRotation.logs, afterRotation.indexes], [1, 1]);
  assert.ok(fs.existsSync(path.join(root, 'workspace.0026.jsonl.index.json')));
  assert.equal((await store.findByIdempotencyKey('workspace', 'foreign')).event_id, 'foreign');

  const firstArchive = path.join(root, 'workspace.0001.jsonl');
  const secondArchive = path.join(root, 'workspace.0002.jsonl');
  fs.rmSync(`${firstArchive}.index.json`);
  fs.writeFileSync(`${secondArchive}.index.json`, JSON.stringify({ body: '{}', checksum: 'bad' }));
  const repair = new JsonlEventStore(root, options);
  const rebuilt = await measure(root, async () => {
    await assert.rejects(repair.append(event('archive-2-0')), /Duplicate event_id/);
  });
  assert.equal(rebuilt.logs, 3, 'Only two broken sidecars and the live log should need JSONL reads');
  assert.equal(maintenance(vault, ['--check']).current, true);

  // An archive edit with the same byte length invalidates the fingerprint,
  // which forces a new checksum and reconstructs ID and key offsets.
  const fd = fs.openSync(firstArchive, 'r+');
  try { fs.writeSync(fd, 'archivE-1-0', line(event('archive-1-0', 'shared')).indexOf('archive-1-0'), 'utf8'); }
  finally { fs.closeSync(fd); }
  maintenance(vault, ['--check'], 1);
  const mismatch = new JsonlEventStore(root, options);
  await assert.rejects(mismatch.append(event('archivE-1-0')), /Duplicate event_id/);
  assert.equal((await mismatch.findByIdempotencyKey('workspace', 'shared')).event_id, 'archivE-1-0');
  assert.equal(maintenance(vault, ['--check']).current, true);
  return { archives: count, archiveBytes: bytes, before, cold, warm, afterRotation };
}

async function verifyLocks(vault) {
  const root = path.join(vault, '.events');
  fs.mkdirSync(root);
  const lock = path.join(root, 'workspace.jsonl.lock');
  const archive = path.join(root, 'workspace.0001.jsonl');
  const archived = line(event('archived'));
  fs.writeFileSync(archive, archived);
  const reader = new JsonlEventStore(root, { createRoot: false });
  assert.deepEqual(await reader.findByIdempotencyKey('workspace', 'archived'), event('archived'));
  assert.equal(fs.existsSync(`${archive}.index.json`), false, 'A read-only lookup wrote an index');
  maintenance(vault);
  // Force maintenance to encounter a closed archive while a writer holds the
  // real event lock and is paused at its live-log fsync.
  const first = child(root, 'slow', 'first');
  await waitFor(path.join(root, 'held'));
  const syncHeartbeat = fs.statSync(lock).mtimeMs;
  fs.rmSync(`${archive}.index.json`);
  assert.deepEqual(maintenance(vault), { archives: 1, bytes: Buffer.byteLength(archived), current: true, rebuilt: 1 });
  assert.equal(fs.readFileSync(archive, 'utf8'), archived);
  const second = child(root, 'write', 'second');
  await waitFor(path.join(root, 'waiting-second'));
  const waiter = new JsonlEventStore(root, { ...options, lock: { staleMs: 80, timeoutMs: 230 } });
  await assert.rejects(waiter.append(event('timed-out')), {
    code: 'SSSS_LOCK_TIMEOUT',
    message: new RegExp(`holder PID ${first.pid}, age [0-9]+(?:\\.[0-9]+)? ms`),
  });
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, first.pid);
  assert.ok(fs.statSync(lock).mtimeMs > syncHeartbeat, 'The heartbeat stopped during the synchronous commit');
  fs.writeFileSync(path.join(root, 'release'), '');
  for (const writer of [first, second]) assert.deepEqual(await writer.done, { code: 0, signal: null });
  const live = path.join(root, 'workspace.jsonl');
  const committed = fs.readFileSync(live, 'utf8');
  assert.deepEqual(committed.trim().split('\n').map((text) => JSON.parse(text).event_id), ['first', 'second']);
  assert.equal((await reader.verify({ workspaceId: 'workspace' })).ok, true);

  await withFileLock(lock, async () => {
    const acquired = fs.statSync(lock).mtimeMs;
    await delay(150);
    assert.ok(fs.statSync(lock).mtimeMs > acquired, 'Heartbeat did not advance');
  }, options.lock);

  const dead = child(root, 'crash', 'dead');
  assert.deepEqual(await dead.done, { code: 0, signal: null });
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, dead.pid);
  const reaper = child(root, 'pause-reap', 'three');
  await waitFor(path.join(root, 'reap-held'));
  const racers = ['four', 'five', 'six'];
  const recovered = racers.map((id) => child(root, 'write', id));
  await waitFor(lock, false);
  assert.equal(fs.readFileSync(live, 'utf8'), committed,
    'A replacement writer entered while a stale reclaim was in progress');
  fs.writeFileSync(path.join(root, 'release-reap'), '');
  assert.deepEqual(await reaper.done, { code: 0, signal: null });
  for (const writer of recovered) assert.deepEqual(await writer.done, { code: 0, signal: null });
  assert.equal(fs.existsSync(lock), false);
  const store = new JsonlEventStore(root);
  const entries = [];
  for await (const entry of store.replay({ workspaceId: 'workspace' })) entries.push(entry.event.event_id);
  assert.deepEqual(entries.slice(0, 3), ['archived', 'first', 'second']);
  assert.deepEqual(entries.slice(3).sort(), ['three', ...racers].sort());
}

async function verifyMaintenanceWorkspaces(vault) {
  const root = path.join(vault, '.events');
  const archive = path.join(root, 'numbered.2026.0001.jsonl');
  const live = path.join(root, 'numbered.2026.jsonl');
  const partial = path.join(root, 'numbered.2027.jsonl');
  const store = new JsonlEventStore(root, { ...options, maxBytes: 1 });
  const numbered = (id) => ({ ...event(id), workspace_id: 'numbered.2026' });
  await store.append(numbered('archive'));
  await store.append(numbered('live'));
  const archivedBytes = fs.readFileSync(archive, 'utf8');
  const liveBytes = fs.readFileSync(live, 'utf8');
  fs.writeFileSync(partial, '{"workspace_id":"numbered.2027",');
  const index = `${archive}.index.json`;
  fs.rmSync(index);

  const stale = { archives: 1, bytes: Buffer.byteLength(archivedBytes), current: false, rebuilt: 0 };
  assert.deepEqual(maintenance(vault, ['--check'], 1), stale);
  assert.equal(fs.existsSync(index), false);
  assert.deepEqual(maintenance(vault, ['--workspace', 'numbered']), { archives: 0, bytes: 0, current: true, rebuilt: 0 });
  assert.deepEqual(maintenance(vault), { ...stale, current: true, rebuilt: 1 });
  assert.deepEqual(maintenance(vault, ['--check', '--workspace', 'numbered.2026']), { ...stale, current: true });
  assert.equal(fs.existsSync(`${live}.index.json`), false);
  assert.equal(fs.existsSync(`${partial}.index.json`), false);
  assert.equal(fs.readFileSync(archive, 'utf8'), archivedBytes);
  assert.equal(fs.readFileSync(live, 'utf8'), liveBytes);
}

async function verifyWarmRepairs(vault) {
  const root = path.join(vault, '.events');
  const store = new JsonlEventStore(root, options);
  const archive = path.join(root, 'workspace.0001.jsonl');
  const archivedBytes = line(event('archived'));
  fs.writeFileSync(archive, archivedBytes);
  await store.append(event('warm'));
  const index = `${archive}.index.json`;
  const original = JSON.parse(fs.readFileSync(index, 'utf8'));
  const current = { archives: 1, bytes: Buffer.byteLength(archivedBytes), current: true, rebuilt: 0 };

  fs.rmSync(index);
  let reads = await measure(root, () => store.append(event('after-deletion')));
  assert.equal(reads.logs, 0, 'Warm deletion repair should reuse the cached archive');
  assert.deepEqual(maintenance(vault, ['--check']), current);

  const body = JSON.stringify({ ...JSON.parse(original.body), digest: '0'.repeat(64) });
  const checksum = createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(index, JSON.stringify({ body, checksum }) + '\n');
  reads = await measure(root, () => store.append(event('after-corruption')));
  assert.equal(reads.logs, 0, 'Warm corruption repair should reuse the cached archive');
  assert.deepEqual(maintenance(vault, ['--check']), current);
  await assert.rejects(store.append(event('archived')), /Duplicate event_id/);
  assert.equal(fs.readFileSync(archive, 'utf8'), archivedBytes);
}

if (process.argv[2] === '--worker') {
  await runWorker(...process.argv.slice(3));
} else {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssss-archive-index-')));
  try {
    const [synthetic, concurrency, workspaces, repairs] = ['synthetic', 'concurrency', 'workspaces', 'repairs']
      .map((name) => path.join(root, name));
    for (const dir of [synthetic, concurrency, workspaces, repairs]) fs.mkdirSync(dir);
    await verifyWarmRepairs(repairs);
    await verifyMaintenanceWorkspaces(workspaces);
    const reads = await verifyFileReads(synthetic, process.argv[2]);
    await verifyLocks(concurrency);
    console.log(JSON.stringify({ passed: true, reads, maintenance: true, repair: true, warmRepair: true, numberedWorkspaces: true, contention: true, heartbeat: true, deadHolder: true }));
  } finally {
    for (const writer of children) writer.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
