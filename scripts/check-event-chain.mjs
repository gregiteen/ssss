import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as signRaw } from 'node:crypto';
import fs from 'node:fs';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JsonlEventStore, MemoryEventStore, createCanonicalEvent, compareEventReplicas, exportEventBatch, verifyEventBatch, postQuantumEventResolver } from '../src/events.mjs';
import { createEngine } from '../src/engine.mjs';
import { createReplicaHttpsServer, fetchReplicaBatch } from '../src/replica-http.mjs';
import { createKernel } from '../src/kernel.mjs';
import { MemoryVfs, bytesHash } from '../src/vfs.mjs';
import { buildRecoveryPlan, resolveRecoveryContents } from '../src/state-recovery.mjs';
import { FileRecoveryStore, wrapRecoveryKey, unwrapRecoveryKey } from '../src/recovery-store.mjs';
import { randomBytes } from 'node:crypto';

const eventsModule = new URL('../src/events.mjs', import.meta.url).href;
const cli = fileURLToPath(new URL('./ssss.mjs', import.meta.url));
const sha = (data) => createHash('sha256').update(data).digest('hex');
const line = (event) => JSON.stringify(event) + '\n';
const event = (id, workspace = 'default', timestamp = '2026-01-02T00:00:00Z') => createCanonicalEvent({
  workspace_id: workspace, event_id: id, action: 'event', subject: 'test',
  principal: { id: 'test', kind: 'service' }, operation_id: id, idempotency_key: id,
  timestamp, payload: { id },
});

function vault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssss-event-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, logs: path.join(root, '.events') };
}

function command(root, verb, ...args) {
  const result = spawnSync(process.execPath, [cli, 'events', verb, root, ...args], {
    encoding: 'utf8', timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function replay(store, options) {
  const events = [];
  for await (const { event: record } of store.replay(options)) events.push(record);
  return events;
}

function leaf(event) {
  return sha(Buffer.from('00' + event.event_hash, 'hex'));
}
function branch(left, right) {
  return sha(Buffer.from('01' + left + right, 'hex'));
}

test('memory appends canonical bytes, isolates workspaces and returns immutable snapshots', async () => {
  const store = new MemoryEventStore();
  const draft = { workspace_id: 'a', event_id: 'one', payload: { 2: true, 10: 'é', a: ['x', { z: 1, a: 2 }] } };
  const first = await store.append(draft);
  const canonical = '{"event_id":"one","payload":{"10":"é","2":true,"a":["x",{"a":2,"z":1}]},"prev_hash":null,"schema_version":2,"seq":1,"workspace_id":"a"}';
  assert.equal(first.event_hash, sha(canonical));
  const full = canonical.replace('"event_id":', `"event_hash":"${first.event_hash}","event_id":`);
  const [other, second] = await Promise.all([store.append(event('other', 'b')), store.append(event('two', 'a'))]);
  assert.equal(other.seq, 1);
  assert.equal(other.prev_hash, null);
  assert.equal(second.seq, 2);
  assert.equal(second.prev_hash, sha(full));
  assert.notEqual(second.prev_hash, first.event_hash);
  draft.payload.a[1].z = 7;
  first.payload.a[1].z = 3;
  assert.equal((await replay(store, { workspaceId: 'a' }))[0].payload.a[1].z, 1);
  assert.equal((await store.verify()).events, 3);
  await assert.rejects(store.append(event('one', 'a')), /Duplicate event_id/);
  await assert.rejects(store.append(first), /Duplicate event_id/);
  const root = await store.merkleRoot({ workspaceId: 'a', from: 2, to: 2 });
  assert.equal(root.root, leaf(second));
  assert.equal(root.leaves, 1);
});

test('trusted checkpoints detect truncated and divergent replicas and accept extensions', async (t) => {
  const { root, logs } = vault(t);
  const source = new JsonlEventStore(logs);
  const first = await source.append(event('checkpoint-one', 'a'));
  const second = await source.append(event('checkpoint-two', 'a'));
  const verified = await source.verify({ workspaceId: 'a' });
  const checkpoint = verified.checkpoint;
  assert.deepEqual(checkpoint, { workspace_id: 'a', seq: 2, hash: (await source.verify({workspaceId:'a'})).checkpoint.hash });
  assert.equal((await source.verify({ workspaceId: 'a', expectedCheckpoint: checkpoint })).ok, true);
  assert.match(checkpoint.hash, /^[a-f0-9]{64}$/);
  const replica = new MemoryEventStore();
  await replica.append(event('checkpoint-one', 'a'));
  assert.equal((await replica.verify({ workspaceId: 'a', expectedCheckpoint: checkpoint })).first_break.code, 'checkpoint_missing');
  await replica.append(event('different-two', 'a'));
  assert.equal((await replica.verify({ workspaceId: 'a', expectedCheckpoint: checkpoint })).first_break.code, 'checkpoint_mismatch');
  await source.append(event('checkpoint-three', 'a'));
  const extended = await source.verify({ workspaceId: 'a', expectedCheckpoint: checkpoint });
  assert.equal(extended.ok, true);
  assert.equal(extended.checkpoint.seq, 3);
  const checkpointFile = path.join(root, 'trusted-checkpoint.json');
  fs.writeFileSync(checkpointFile, JSON.stringify(checkpoint));
  const args = ['--workspace', 'a', '--checkpoint', checkpointFile];
  assert.equal(command(root, 'verify', ...args).status, 0);
  const anchoredRoot = await source.merkleRoot({ workspaceId: 'a', from: 1, to: 3, expectedCheckpoint: checkpoint });
  assert.equal(anchoredRoot.ok, true);
  assert.equal(anchoredRoot.leaves, 3);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), line(first));
  const truncated = command(root, 'verify', ...args);
  assert.equal(truncated.status, 1);
  assert.equal(JSON.parse(truncated.stdout).first_break.code, 'checkpoint_missing');
  assert.equal((await source.merkleRoot({ workspaceId: 'a', from: 1, to: 3, expectedCheckpoint: checkpoint })).root, undefined);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), line(first) + line(second));
  assert.equal((await source.verify({ workspaceId: 'a', expectedCheckpoint: checkpoint })).ok, true);
  await assert.rejects(source.verify({ workspaceId: 'b', expectedCheckpoint: checkpoint }), /Invalid trusted event checkpoint/);
  await assert.rejects(source.verify({ workspaceId: 'a', expectedCheckpoint: { ...checkpoint, hash: 'x' } }), /Invalid trusted event checkpoint/);
});

test('replica comparison distinguishes partition lag from conflicting histories without writes', async (t) => {
  const { root, logs } = vault(t);
  const peerRoot = path.join(root, 'peer');
  const peerLogs = path.join(peerRoot, '.events');
  const left = new JsonlEventStore(logs);
  const right = new JsonlEventStore(peerLogs);
  const options = { workspaceId: 'a' };
  const compare = () => compareEventReplicas(left, right, options);
  assert.equal((await compare()).relation, 'equal');
  await left.append(event('common', 'a'));
  assert.equal((await compare()).relation, 'right_behind');
  await right.append(event('common', 'a'));
  assert.equal((await compare()).relation, 'equal');
  await left.append(event('left-two', 'a'));
  await left.append(event('left-three', 'a'));
  const lag = await compare();
  assert.equal(lag.relation, 'right_behind');
  assert.equal(lag.missing_events, 2);
  assert.equal((await compareEventReplicas(right, left, options)).relation, 'left_behind');
  await right.append(event('right-two', 'a'));
  const beforeLeft = fs.readFileSync(path.join(logs, 'a.jsonl'));
  const beforeRight = fs.readFileSync(path.join(peerLogs, 'a.jsonl'));
  assert.equal((await compare()).relation, 'diverged');
  const result = command(root, 'compare', '--workspace', 'a', '--peer-vault', peerRoot);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).relation, 'diverged');
  assert.deepEqual(fs.readFileSync(path.join(logs, 'a.jsonl')), beforeLeft);
  assert.deepEqual(fs.readFileSync(path.join(peerLogs, 'a.jsonl')), beforeRight);
  await right.append(event('right-three', 'a'));
  assert.equal((await compare()).relation, 'diverged');
  fs.writeFileSync(path.join(peerLogs, 'a.jsonl'), line(event('legacy', 'a')));
  assert.equal((await compare()).relation, 'legacy_unanchored');
  fs.writeFileSync(path.join(peerLogs, 'a.jsonl'), 'invalid-json\n');
  assert.equal((await compare()).relation, 'invalid');
  await assert.rejects(compareEventReplicas(left, right), /workspace/i);
});

test('replica comparison fails closed if the longer snapshot changes during comparison', async () => {
  const left = new MemoryEventStore();
  const right = new MemoryEventStore();
  await left.append(event('one', 'a'));
  await right.append(event('one', 'a'));
  await right.append(event('two', 'a'));
  let reads = 0;
  const changing = { verify: async options => {
    if (++reads === 2) await right.append(event('three', 'a'));
    return right.verify(options);
  }};
  assert.equal((await compareEventReplicas(left, changing, { workspaceId: 'a' })).relation, 'changed_during_comparison');
});

test('signed replica batches resume across reopen and preserve sealed records', async (t) => {
  const { root, logs } = vault(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const resolveKey = (key, workspace) => key === 'source' && workspace === 'a' ? publicKey : null;
  const source = new JsonlEventStore(logs, { signing: { keyId: 'source', privateKey }, maxBytes: 1 });
  const mirrorRoot = path.join(root, 'mirror');
  let mirror = new JsonlEventStore(mirrorRoot, { replicaOnly: true, maxBytes: 1 });
  for (let i = 1; i <= 5; i++) await source.append(event('signed-' + i, 'a'));
  const opts = { workspaceId: 'a', resolveKey, limit: 2 };
  const batch = await exportEventBatch(source, opts);
  assert.equal(batch.events.length, 2);
  assert.equal(batch.more, true);
  assert.equal(verifyEventBatch(batch, { ...opts, after: null }).checkpoint.seq, 2);
  const modified = structuredClone(batch);
  modified.events[1].payload.id = 'tampered';
  await assert.rejects(mirror.appendReplicaBatch(modified, opts), /Invalid replica chain link/);
  assert.equal((await mirror.verify(opts)).events, 0);
  await assert.rejects(mirror.appendReplicaBatch(batch, { ...opts, resolveKey: () => null }), /signature/);
  await assert.rejects(mirror.append(event('local-write', 'a')), /Replica-only/);
  await assert.rejects(source.appendReplicaBatch(batch, opts), /replica-only/);
  const imported = await mirror.appendReplicaBatch(batch, opts);
  assert.equal(imported.appended, 2);
  assert.equal(imported.checkpoint.seq, 2);
  mirror = new JsonlEventStore(mirrorRoot, { replicaOnly: true, maxBytes: 1 });
  await assert.rejects(mirror.appendReplicaBatch(batch, opts), /different checkpoint/);
  const pin = (await mirror.verify(opts)).checkpoint;
  const next = await exportEventBatch(source, { ...opts, after: pin });
  await mirror.appendReplicaBatch(next, opts);
  const finalBatch = await exportEventBatch(source, { ...opts, after: next.end });
  assert.equal(finalBatch.more, false);
  await mirror.appendReplicaBatch(finalBatch, opts);
  assert.deepEqual(await replay(mirror, opts), await replay(source, opts));
  assert.equal((await compareEventReplicas(source, mirror, opts)).relation, 'equal');
  assert.equal((await mirror.verify(opts)).signatures_verified, 5);
  const empty = await exportEventBatch(source, { ...opts, after: finalBatch.end });
  assert.equal(empty.events.length, 0);
  assert.equal((await mirror.appendReplicaBatch(empty, opts)).appended, 0);
  await assert.rejects(exportEventBatch(source, { ...opts, after: { ...pin, hash: '0'.repeat(64) } }), /invalid/);
  await assert.rejects(exportEventBatch(source, { ...opts, resolveKey: undefined }), /trusted public-key/);
});

test('HTTPS replica pull authenticates workspace access, bounds batches and resumes after disconnect', async (t) => {
  const { root, logs } = vault(t);
  // Disposable local certificate; never use the production keychain.
  const keyPath = path.join(root, 'tls-key.pem'), certPath = path.join(root, 'tls-cert.pem');
  const config = path.join(root, 'openssl.cnf');
  fs.writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'ML-DSA-87', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-config', config], { encoding: 'utf8' });
  if (generated.error?.code === 'ENOENT') { t.skip('OpenSSL fixture generator unavailable'); return; }
  assert.equal(generated.status, 0, generated.stderr);
  const cert = fs.readFileSync(certPath);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const resolveKey = (key, workspace) => key === 'source' && workspace === 'a' ? publicKey : null;
  const source = new JsonlEventStore(logs, { signing: { keyId: 'source', privateKey } });
  const mirror = new JsonlEventStore(path.join(root, 'mirror'), { replicaOnly: true });
  for (let i = 1; i <= 5; i++) await source.append(event('tls-' + i, 'a'));
  let sourceReads = 0, hold = null;
  const server = createReplicaHttpsServer({
    tls: { key: fs.readFileSync(keyPath), cert },
    authenticate: req => req.headers.authorization === 'Bearer fixture-token'
      ? { id: 'peer', kind: 'service', workspaceIds: ['a'], capabilities: ['ssss:replica:read'],
          authentication: { provider: 'fixture', assurance: 'verified' } }
      : req.headers.authorization === 'Bearer no-cap'
        ? { id: 'peer', kind: 'service', workspaceIds: ['a'], capabilities: [],
            authentication: { provider: 'fixture', assurance: 'verified' } } : null,
    sourceForWorkspace: async () => { sourceReads++; if (hold) await hold(); return source; },
    resolveKey, maxRecords: 2, maxResponseBytes: 3000
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'https://127.0.0.1:' + server.address().port + '/v1/replica/batch';
  const opts = { workspaceId: 'a', resolveKey, ca: cert, token: 'fixture-token', limit: 2 };
  await assert.rejects(fetchReplicaBatch(url, { ...opts, token: 'wrong' }), /HTTP 401/);
  await assert.rejects(fetchReplicaBatch(url, { ...opts, token: 'no-cap' }), /HTTP 403/);
  await assert.rejects(fetchReplicaBatch(url, { ...opts, workspaceId: 'b' }), /HTTP 403/);
  await assert.rejects(fetchReplicaBatch(url, { ...opts, limit: 3 }), /HTTP 400/);
  await assert.rejects(fetchReplicaBatch(url, { ...opts, ca: undefined }));
  await assert.rejects(fetchReplicaBatch(url.replace('https:', 'http:'), opts), /HTTPS/);
  assert.equal(sourceReads, 0);
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, ca: cert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519', sigalgs: 'mldsa87' }, () => { socket.end(); resolve(); });
    socket.once('error', reject);
  }));
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, ca: cert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768', sigalgs: 'rsa_pss_rsae_sha256' }, () => { socket.end(); resolve(); });
    socket.once('error', reject);
  }));
  const first = await fetchReplicaBatch(url, opts);
  assert.equal(first.events.length, 2);
  await mirror.appendReplicaBatch(first, opts);
  const controller = new AbortController();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  hold = async () => { entered(); await blocked; };
  const interrupted = fetchReplicaBatch(url, { ...opts, after: first.end, signal: controller.signal });
  const rejection = assert.rejects(interrupted, /abort/i);
  await started;
  controller.abort();
  await rejection;
  hold = null; release();
  assert.equal((await mirror.verify(opts)).checkpoint.seq, 2);
  const next = await fetchReplicaBatch(url, { ...opts, after: first.end });
  await mirror.appendReplicaBatch(next, opts);
  const final = await fetchReplicaBatch(url, { ...opts, after: next.end });
  await mirror.appendReplicaBatch(final, opts);
  assert.equal(final.more, false);
  assert.equal((await compareEventReplicas(source, mirror, opts)).relation, 'equal');
  await assert.rejects(fetchReplicaBatch(url, { ...opts, maxResponseBytes: 32 }), /too large|limit/i);
  const limited = await exportEventBatch(source, { ...opts, maxBytes: Buffer.byteLength(JSON.stringify(first)) - 1 });
  assert.equal(limited.events.length, 1);
  assert.equal(limited.more, true);
});

test('signed history reconstructs document state with explicit baseline and verified content', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const resolveKey = (key, workspace) => key === 'recovery' && workspace === 'a' ? publicKey : null;
  const store = new MemoryEventStore({ signing: { keyId: 'recovery', privateKey } });
  const baselineBytes = Buffer.from('baseline'), finalBytes = Buffer.from('final contents');
  const baseline = [{ path: 'rules/old.md', hash: bytesHash(baselineBytes) }];
  const write = async (id, action, subject, before_hash, after_hash) =>
    store.append({ ...event(id, 'a'), action, subject, before_hash, after_hash });
  await write('create', 'create', 'rules/new.md', null, bytesHash(Buffer.from('first')));
  await write('replace', 'replace', 'rules/new.md', bytesHash(Buffer.from('first')), bytesHash(finalBytes));
  await write('delete', 'delete', 'rules/old.md', baseline[0].hash, null);
  await store.append(event('non-document', 'a'));
  const expectedCheckpoint = (await store.verify({ workspaceId: 'a', resolveKey })).checkpoint;
  const opts = { eventStore: store, workspaceId: 'a', resolveKey, expectedCheckpoint, baseline };
  const plan = await buildRecoveryPlan(opts);
  assert.deepEqual(plan.documents, [{ path: 'rules/new.md', hash: bytesHash(finalBytes) }]);
  assert.deepEqual(await buildRecoveryPlan(opts), plan);
  const recovered = await resolveRecoveryContents(plan, { resolveContent: async () => finalBytes });
  assert.deepEqual(recovered.documents[0].bytes, finalBytes);
  await assert.rejects(resolveRecoveryContents(plan, { resolveContent: async () => null }), /Missing recovery content/);
  await assert.rejects(resolveRecoveryContents(plan, { resolveContent: async () => Buffer.from('wrong') }), /hash mismatch/);
  await assert.rejects(resolveRecoveryContents({ ...plan, documents: [] }, { resolveContent: async () => finalBytes }), /plan hash mismatch/);
  await assert.rejects(buildRecoveryPlan({ ...opts, baseline: [] }), /before-hash mismatch/);
  await assert.rejects(buildRecoveryPlan({ ...opts, expectedCheckpoint: null }), /trusted head/);
  await assert.rejects(buildRecoveryPlan({ ...opts, resolveKey: () => null }), /intact signed/);
  await write('bad', 'patch', 'rules/new.md', bytesHash(Buffer.from('wrong')), bytesHash(finalBytes));
  await assert.rejects(buildRecoveryPlan(opts), /before-hash mismatch/);
});

test('recovery rejects unsafe and colliding paths and validates actual kernel mutation records', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const resolveKey = () => publicKey;
  const store = new MemoryEventStore({ signing: { keyId: 'kernel', privateKey } });
  const vfs = new MemoryVfs();
  const kernel = createKernel({ vfs, eventStore: store });
  const principal = { id: 'system', kind: 'system', workspaceIds: [], capabilities: [], authentication: { provider: 'fixture', assurance: 'verified' } };
  const input = { type: 'operation', workspace_id: 'a', path: 'rules/one.md', idempotency_key: 'actual', content: '---\ntype: rule\nname: Test\ntitle: Test\ndescription: Test\ntimestamp: 2026-01-02T00:00:00Z\n---\nRule.\n' };
  const result = await kernel.execute(input, { principal });
  assert.equal(result.success, true, JSON.stringify(result));
  const expectedCheckpoint = (await store.verify({ workspaceId: 'a', resolveKey })).checkpoint;
  const opts = { eventStore: store, workspaceId: 'a', resolveKey, expectedCheckpoint, baseline: [] };
  const plan = await buildRecoveryPlan(opts);
  const recovered = await resolveRecoveryContents(plan, { resolveContent: async ({path}) => (await vfs.read(path)).bytes });
  assert.deepEqual(recovered.documents[0].bytes, (await vfs.read(input.path)).bytes);
  await assert.rejects(buildRecoveryPlan({ ...opts, baseline: [{ path: '.git/config', hash: bytesHash(Buffer.from('x')) }] }), /Unsafe/);
  await assert.rejects(buildRecoveryPlan({ ...opts, baseline: [{ path: 'RULES/ONE.md', hash: bytesHash(Buffer.from('x')) }] }), /collision/);
});

test('durable recovery snapshots deduplicate bytes, survive reopen and fail closed on corruption', async (t) => {
  const { root } = vault(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const events = new MemoryEventStore({ signing: { keyId: 'fixture', privateKey } });
  const bytes = Buffer.from('same content'), hash = bytesHash(bytes);
  for (const name of ['one', 'two']) await events.append({
    ...event(name, 'a'), action: 'create', subject: 'rules/' + name + '.md', before_hash: null, after_hash: hash
  });
  const resolveKey = () => publicKey;
  const expectedCheckpoint = (await events.verify({ workspaceId: 'a', resolveKey })).checkpoint;
  const plan = await buildRecoveryPlan({ eventStore: events, workspaceId: 'a', resolveKey, expectedCheckpoint, baseline: [] });
  const storage = path.join(root, 'recovery');
  let store = new FileRecoveryStore(storage, { workspaceId: 'a', allowPlaintext: true });
  await assert.rejects(store.capture(plan, { resolveContent: async () => Buffer.from('wrong') }), /hash mismatch/);
  assert.equal(fs.readdirSync(path.join(storage, 'a', 'snapshots')).length, 0);
  const receipt = await store.capture(plan, { resolveContent: async () => bytes });
  assert.equal(receipt.documents, 2);
  assert.equal(fs.readdirSync(path.join(storage, 'a', 'blobs')).length, 1);
  assert.deepEqual(await store.capture(plan, { resolveContent: async () => bytes }), receipt);
  store = new FileRecoveryStore(storage, { workspaceId: 'a', allowPlaintext: true });
  const restored = await store.restore(receipt.state_hash);
  assert.deepEqual(restored.documents.map(d => d.bytes), [bytes, bytes]);
  const other = new FileRecoveryStore(storage, { workspaceId: 'b', allowPlaintext: true });
  await assert.rejects(other.capture(plan, { resolveContent: async () => bytes }), /workspace mismatch/);
  await assert.rejects(other.restore(receipt.state_hash), /ENOENT/);
  const blob = path.join(storage, 'a', 'blobs', hash.slice(7));
  fs.writeFileSync(blob, 'corrupted');
  await assert.rejects(store.restore(receipt.state_hash), /hash mismatch/);
  assert.throws(() => store.put(bytes, hash), /refusing replacement/);
  const manifest = path.join(storage, 'a', 'snapshots', receipt.state_hash.slice(7) + '.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...plan, documents: [] }));
  await assert.rejects(store.restore(receipt.state_hash), /plan hash mismatch/);
  assert.throws(() => store.get('../escape'), /Invalid recovery storage hash/);
});

test('encrypted snapshots and ML-KEM-1024 key envelopes support isolated disaster recovery', async (t) => {
  const { root } = vault(t);
  const key = randomBytes(32);
  const storage = path.join(root, 'encrypted');
  assert.throws(() => new FileRecoveryStore(storage, { workspaceId: 'a' }), /encryption key required/);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const events = new MemoryEventStore({ signing: { keyId: 'fixture', privateKey } });
  const bytes = Buffer.from('private document contents'), hash = bytesHash(bytes);
  await events.append({ ...event('private', 'a'), action: 'create', subject: 'rules/private.md', before_hash: null, after_hash: hash });
  const resolveKey = () => publicKey;
  const expectedCheckpoint = (await events.verify({ workspaceId: 'a', resolveKey })).checkpoint;
  const plan = await buildRecoveryPlan({ eventStore: events, workspaceId: 'a', resolveKey, expectedCheckpoint, baseline: [] });
  const store = new FileRecoveryStore(storage, { workspaceId: 'a', encryptionKey: key });
  const receipt = await store.capture(plan, { resolveContent: async () => bytes });
  assert.deepEqual(await store.capture(plan, { resolveContent: async () => bytes }), receipt);
  const base = path.join(storage, 'a', 'encrypted-v1');
  const blobName = fs.readdirSync(path.join(base, 'blobs'))[0];
  const manifestName = fs.readdirSync(path.join(base, 'snapshots'))[0];
  const blobPath = path.join(base, 'blobs', blobName);
  assert.notEqual(blobName, hash.slice(7));
  assert.notEqual(manifestName, plan.state_hash.slice(7) + '.json');
  assert.equal(fs.readFileSync(blobPath).includes(bytes), false);
  assert.equal(fs.readFileSync(path.join(base, 'snapshots', manifestName)).includes(Buffer.from('rules/private.md')), false);
  const wrong = new FileRecoveryStore(storage, { workspaceId: 'a', encryptionKey: randomBytes(32) });
  await assert.rejects(wrong.restore(receipt.state_hash), /ENOENT/);
  const reopened = new FileRecoveryStore(storage, { workspaceId: 'a', encryptionKey: key });
  const target = path.join(root, 'isolated');
  assert.equal((await reopened.restoreToDirectory(receipt.state_hash, target)).documents, 1);
  assert.deepEqual(fs.readFileSync(path.join(target, 'rules/private.md')), bytes);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, '.ssss-recovery-receipt.json'))).state_hash, receipt.state_hash);
  await assert.rejects(reopened.restoreToDirectory(receipt.state_hash, target), /EEXIST/);
  const tampered = fs.readFileSync(blobPath);
  tampered[tampered.length - 1] ^= 1;
  fs.writeFileSync(blobPath, tampered);
  const failed = path.join(root, 'failed');
  await assert.rejects(reopened.restoreToDirectory(receipt.state_hash, failed), /authentication failed/);
  assert.equal(fs.existsSync(failed), false);
});

test('ML-KEM-1024 envelopes protect backup keys without classical fallback', async (t) => {
  let kem;
  try { kem = generateKeyPairSync('ml-kem-1024'); } catch { t.skip('Native ML-KEM unavailable on this runtime'); return; }
  const key = randomBytes(32);
  const envelope = wrapRecoveryKey(key, { workspaceId: 'a', publicKey: kem.publicKey });
  const opts = { workspaceId: 'a', privateKey: kem.privateKey };
  assert.deepEqual(unwrapRecoveryKey(envelope, opts), key);
  assert.throws(() => unwrapRecoveryKey(envelope, { ...opts, workspaceId: 'b' }), /Invalid recovery key envelope/);
  assert.throws(() => unwrapRecoveryKey(envelope, { ...opts, privateKey: generateKeyPairSync('ml-kem-1024').privateKey }), /authentication failed/);
  const tag = Buffer.from(envelope.tag, 'base64url'); tag[0] ^= 1;
  assert.throws(() => unwrapRecoveryKey({ ...envelope, tag: tag.toString('base64url') }, opts), /authentication failed/);
  assert.throws(() => wrapRecoveryKey(key, { workspaceId: 'a', publicKey: generateKeyPairSync('ed25519').publicKey }), /ML-KEM-1024/);
});

test('host signs events through the engine and verification resolves public keys by workspace', async (t) => {
  const { root, logs } = vault(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const wrong = generateKeyPairSync('ed25519').publicKey;
  const signing = { keyId: 'node-key', privateKey };
  const engine = createEngine({ eventSigning: signing });
  const response = await engine.processOperation({
    type: 'event', workspace_id: 'signed', path: 'credits/one.json',
    idempotency_key: 'signed-event', content: '{"credits":1}', actor: { role: 'system' },
  }, root);
  assert.equal(response.success, true, JSON.stringify(response));
  const store = new JsonlEventStore(logs);
  const [record] = await replay(store, { workspaceId: 'signed' });
  assert.equal(record.schema_version, 2);
  assert.equal(record.event_id, response.event_id);
  assert.equal(record.signature.key_id, 'node-key');
  assert.equal(record.signature.alg, 'Ed25519');
  assert.equal((await store.verify()).signatures_verified, 0);
  const report = await store.verify({ resolveKey: (id, workspace) => {
    assert.equal(id, 'node-key');
    assert.equal(workspace, 'signed');
    return publicKey;
  } });
  assert.equal(report.signatures_verified, 1);
  assert.equal((await store.verify({ resolveKey: () => wrong })).first_break.code, 'invalid_signature');
  assert.equal((await store.verify({ resolveKey: () => null })).first_break.code, 'signature_key_unavailable');
  const pem = path.join(root, 'public.pem');
  fs.writeFileSync(pem, publicKey.export({ type: 'spki', format: 'pem' }));
  const verified = command(root, 'verify', '--public-key', `node-key=${pem}`);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).signatures_verified, 1);

  // Rebuild a valid hash-only chain from the same event after removing its signature.
  const { seq, prev_hash, event_hash, signature, ...draft } = record;
  const unsigned = new MemoryEventStore();
  await unsigned.append(draft);
  const [unsignedRecord] = await replay(unsigned, { workspaceId: 'signed' });
  fs.writeFileSync(path.join(logs, 'signed.jsonl'), line(unsignedRecord));
  assert.equal((await store.verify({ workspaceId: 'signed' })).ok, true);
  const keyed = command(root, 'verify', '--workspace', 'signed', '--public-key', `node-key=${pem}`);
  assert.equal(keyed.status, 1);
  assert.equal(JSON.parse(keyed.stdout).first_break.code, 'signature_required');
  const keyedRoot = command(root, 'root', '--workspace', 'signed', '--from', '1', '--to', '1', '--public-key', `node-key=${pem}`);
  assert.equal(keyedRoot.status, 1);
  assert.equal(JSON.parse(keyedRoot.stdout).first_break.code, 'signature_required');

  const memory = new MemoryEventStore({ signing });
  await memory.append(event('memory-signature'));
  assert.equal((await memory.verify({ resolveKey: () => publicKey })).signatures_verified, 1);
  assert.throws(() => new MemoryEventStore({ signing: { keyId: 'wrong', privateKey: publicKey } }),
    /Ed25519 private/);
});

test('kernel dispatches the stored record and supports older append adapters', async () => {
  const principal = {
    id: 'test', kind: 'system', workspaceIds: ['default'], capabilities: ['*:*'],
    authentication: { provider: 'test' },
  };
  const envelope = { type: 'event', workspace_id: 'default', path: 'events/one.json',
    idempotency_key: 'kernel-event', content: '{"count":1}' };
  const committed = [];
  const projectionCoordinator = { dispatch: (record) => { committed.push(record); return []; } };
  const eventStore = new MemoryEventStore();
  const reference = createKernel({ vfs: new MemoryVfs(), eventStore, projectionCoordinator });
  const response = await reference.execute(envelope, { principal });
  assert.equal(response.success, true, JSON.stringify(response));
  assert.deepEqual(committed[0], (await replay(eventStore))[0]);
  assert.equal(committed[0].seq, 1);

  const records = [];
  const oldStore = { append: (record) => records.push(record) };
  const older = createKernel({ vfs: new MemoryVfs(), eventStore: oldStore, projectionCoordinator });
  const legacy = await older.execute(envelope, { principal });
  assert.equal(legacy.success, true, JSON.stringify(legacy));
  assert.equal(legacy.event_id, records[0].event_id);
  assert.deepEqual(committed[1], records[0]);
});

test('legacy prefix and cold writers continue across segments with or without sidecars', async (t) => {
  const { logs } = vault(t);
  const live = path.join(logs, 'default.jsonl');
  const store = new JsonlEventStore(logs, { maxBytes: 1 });
  const old = event('legacy');
  fs.writeFileSync(live, JSON.stringify(old)); // Version 1 allowed a missing final newline.
  const first = await store.append(event('first'));
  assert.equal(first.seq, 1);
  assert.equal(first.prev_hash, null);
  const second = await new JsonlEventStore(logs, { maxBytes: 1 }).append(event('second'));
  assert.equal(second.seq, 2);
  assert.equal((await store.verify()).legacy, 1);
  assert.deepEqual(await replay(store), [old, first, second]);
  // A writer can stop after rotation and before the new live file is created.
  const closed = path.join(logs, 'default.0003.jsonl');
  fs.renameSync(live, closed);
  const third = await new JsonlEventStore(logs).append(event('third'));
  assert.equal(third.seq, 3);
  assert.equal((await store.verify()).ok, true);
  const sidecar = closed + '.index.json';
  assert.ok(fs.existsSync(sidecar));
  fs.writeFileSync(sidecar, 'invalid sidecar');
  assert.equal((await store.verify()).ok, true);
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'invalid sidecar');
});

test('multi-process append serializes each workspace across rotation', async (t) => {
  const { logs } = vault(t);
  const run = promisify(execFile);
  const workers = Array.from({ length: 5 }, (_, writer) => {
    const source = `
      import { JsonlEventStore } from ${JSON.stringify(eventsModule)};
      const store = new JsonlEventStore(${JSON.stringify(logs)}, { maxBytes: 700 });
      for (let i = 0; i < 5; i++) {
        const id = ${writer} + ':' + i;
        await store.append({ workspace_id: i === 0 ? 'other' : 'shared', event_id: id, idempotency_key: id });
      }
    `;
    return run(process.execPath, ['--input-type=module', '-e', source], { timeout: 10_000 });
  });
  const results = await Promise.allSettled(workers);
  for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message);
  const store = new JsonlEventStore(logs);
  for (const [workspaceId, count] of [['other', 5], ['shared', 20]]) {
    const records = await replay(store, { workspaceId });
    assert.deepEqual(records.map((item) => item.seq), Array.from({ length: count }, (_, i) => i + 1));
    assert.equal(new Set(records.map((item) => item.event_id)).size, count);
  }
  const report = await store.verify();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.events, 25);
  assert.ok(fs.readdirSync(logs).some((name) => /^shared\.\d+\.jsonl$/.test(name)));
});

test('numeric workspace IDs stay separate from neighboring archive names', async (t) => {
  const { logs } = vault(t);
  const store = new JsonlEventStore(logs, { maxBytes: 1 });
  await store.append(event('child', 'parent.0001'));
  await store.append(event('parent-first', 'parent'));
  await store.append(event('parent-next', 'parent'));
  const reopened = new JsonlEventStore(logs);
  const child = await reopened.append(event('child-next', 'parent.0001'));
  assert.equal(child.seq, 2);
  assert.deepEqual((await replay(reopened)).map((item) => item.event_id),
    ['parent-first', 'parent-next', 'child', 'child-next']);
  assert.equal((await reopened.verify()).ok, true);
  await assert.rejects(reopened.append(event('collision', 'parent.0002')), /collides with a rotated segment/);
});

test('range roots use append order, time boundaries, and the RFC 9162 tree shape', async (t) => {
  const { root, logs } = vault(t);
  const store = new JsonlEventStore(logs, { maxBytes: 1 });
  const times = ['2026-01-02T03:00:00+01:00', '2026-01-01T19:00:00-05:00',
    '2026-01-02T17:00:00Z', '2026-01-03T00:00:00Z'];
  const leaves = [];
  for (const timestamp of times) leaves.push(leaf(await store.append(event(timestamp, 'default', timestamp))));
  await store.append(event('unrelated', 'other'));
  const result = command(root, 'root', '--from', '2026-01-02', '--to', '2026-01-03');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.leaves, 3);
  assert.equal(report.root, branch(branch(leaves[0], leaves[1]), leaves[2]));
  assert.equal((await store.merkleRoot({ from: 2, to: 4 })).root, branch(branch(leaves[1], leaves[2]), leaves[3]));
  assert.equal((await store.merkleRoot({ from: 5, to: 7 })).root, sha(''));
  for (const [from, to] of [['2', '1'], ['1', '2026-01-02'], ['0', '2'], ['2026-02-30', '2026-03-03']]) {
    assert.equal(command(root, 'root', '--from', from, '--to', to).status, 1);
  }
  assert.equal(command(root, 'root', '--from', '1').status, 1);
});

test('verify exits nonzero at the first altered archived record and root refuses it', async (t) => {
  const { root, logs } = vault(t);
  const store = new JsonlEventStore(logs, { maxBytes: 1 });
  const original = await store.append(event('original'));
  await store.append(event('later'));
  const archive = path.join(logs, 'default.0001.jsonl');
  const verify = () => command(root, 'verify', '--workspace', 'default');
  const clean = verify();
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).events, 2);

  const changed = { ...original, payload: { id: 'modified' } };
  fs.writeFileSync(archive, line(changed));
  fs.writeFileSync(path.join(logs, 'default.jsonl'), '{invalid}\n');
  const failed = verify();
  assert.equal(failed.status, 1, 'The clean-log verify check must fail on the altered log');
  const { first_break: firstBreak } = JSON.parse(failed.stdout);
  assert.deepEqual(firstBreak, {
    code: 'event_hash_mismatch', cursor: 1, file: 'default.0001.jsonl', line: 1,
    workspace_id: 'default', event_id: 'original', seq: 1,
  });
  t.diagnostic(`Clean verify exit ${clean.status}, altered verify exit ${failed.status}, ${firstBreak.code} at ${firstBreak.file}:${firstBreak.line}`);
  const refusal = command(root, 'root', '--from', '2', '--to', '2');
  assert.equal(refusal.status, 1);
  assert.equal(JSON.parse(refusal.stdout).root, undefined);

  fs.writeFileSync(archive, line(original));
  assert.equal(JSON.parse(verify().stdout).first_break.code, 'invalid_json');
});

test('verification hashes canonical JSON and refuses malformed source encodings', async (t) => {
  const { logs } = vault(t);
  const store = new JsonlEventStore(logs);
  const record = await store.append({ ...event('encoding'), payload: { number: null, text: '�' } });
  const live = path.join(logs, 'default.jsonl');
  const reordered = Object.fromEntries(Object.entries(record).reverse());
  fs.writeFileSync(live, ' ' + line(reordered));
  assert.equal((await store.verify()).ok, true);
  fs.writeFileSync(live, line(record).replace('"number":null', '"number":1e400'));
  assert.equal((await store.verify()).first_break.code, 'event_hash_mismatch');
  const raw = Buffer.from(line(record));
  raw[raw.indexOf('�')] = 0xff;
  fs.writeFileSync(live, raw);
  assert.equal((await store.verify()).first_break.code, 'invalid_utf8');
});

test('verify refuses missing segments, broken links, downgrades and partial lines', async (t) => {
  const { logs } = vault(t);
  const store = new JsonlEventStore(logs, { maxBytes: 1 });
  const first = await store.append(event('first'));
  const second = await store.append(event('second'));
  const archive = path.join(logs, 'default.0001.jsonl');
  const active = path.join(logs, 'default.jsonl');
  fs.rmSync(archive);
  assert.equal((await store.verify()).first_break.code, 'sequence_mismatch');
  fs.writeFileSync(archive, line(first));
  fs.writeFileSync(active, line({ ...second, prev_hash: '0'.repeat(64) }));
  assert.equal((await store.verify()).first_break.code, 'previous_hash_mismatch');
  fs.writeFileSync(active, line(event('downgrade')));
  assert.equal((await store.verify()).first_break.code, 'legacy_after_chain_start');
  await assert.rejects(store.append(event('refused')), /Invalid event chain tail/);
  fs.writeFileSync(active, JSON.stringify(second));
  assert.equal((await store.verify()).first_break.code, 'unterminated_record');
  await assert.rejects(store.append(event('refused')), /Invalid event chain tail/);
  fs.writeFileSync(active, line({ ...second, schema_version: 3 }));
  assert.equal((await store.verify()).first_break.code, 'unsupported_schema_version');
  await assert.rejects(store.append({ ...event('forged'), seq: 3 }), /assigns chain fields/);
  await assert.rejects(store.append(event('unsafe', '../other')), /Unsafe event workspace_id/);
});


test('legacy-tail recovery plans, preserves originals, and commits only a matching snapshot', async (t) => {
  const { root, logs } = vault(t);
  fs.mkdirSync(logs);
  const active = path.join(logs, 'auth.jsonl');
  const legacy = event('old', 'auth');
  fs.writeFileSync(active, line(legacy));
  const store = new JsonlEventStore(logs);
  const chain = await store.append(event('chained', 'auth'));
  const trailing = [event('late-one','auth'),event('late-two','auth')];
  fs.appendFileSync(active, trailing.map(line).join(''));
  const original = fs.readFileSync(active);
  const prefix = Buffer.from(line(legacy)+line(chain));
  const args = ['--workspace','auth'];
  const planned = command(root,'recover-legacy-tail',...args);
  assert.equal(planned.status,0,planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.applied,false);
  assert.equal(plan.after.events,4);
  assert.equal(plan.historical_authentication,'unverified');
  assert.deepEqual(fs.readFileSync(active),original);
  const backup=path.join(root,'backup');
  assert.equal(command(root,'recover-legacy-tail',...args,'--apply').status,1);
  assert.equal(command(root,'recover-legacy-tail',...args,'--apply=false','--expected-fingerprint',plan.source_fingerprint,'--backup-dir',backup).status,1);
  assert.equal(command(root,'recover-legacy-tail',...args,'--apply','--expected-fingerprint','0'.repeat(64),'--backup-dir',backup).status,1);
  assert(!fs.existsSync(backup));
  assert.deepEqual(fs.readFileSync(active),original);
  const applied=command(root,'recover-legacy-tail',...args,'--apply','--expected-fingerprint',plan.source_fingerprint,'--backup-dir',backup);
  assert.equal(applied.status,0,applied.stderr);
  const receipt=JSON.parse(applied.stdout);
  assert.equal(receipt.applied,true);
  assert.equal(receipt.verified.events,4);
  assert.equal(receipt.verified.signed,0);
  assert.deepEqual(fs.readFileSync(path.join(backup,'auth.jsonl')),original);
  assert(fs.existsSync(path.join(backup,'recovery-receipt.json')));
  assert(fs.readFileSync(active).subarray(0,prefix.length).equals(prefix));
  const events=await replay(new JsonlEventStore(logs),{workspaceId:'auth'});
  assert.deepEqual(events.slice(0,2),[legacy,chain]);
  for(const [i,e] of events.slice(2).entries()){
    const {schema_version,seq,prev_hash,event_hash,migration_provenance,...body}=e;
    const {schema_version:oldVersion,...oldBody}=trailing[i];
    assert.deepEqual(body,oldBody);
    assert.equal(seq,2+i);
    assert.equal(migration_provenance.original_record_sha256,sha(line(trailing[i])));
    assert.equal(migration_provenance.historical_authentication,'unverified');
  }
  assert.equal(command(root,'recover-legacy-tail',...args).status,1);
});

test('legacy-tail recovery refuses other corruption, mixed suffixes, and signed history', async (t)=>{
  const {root,logs}=vault(t);
  const active=path.join(logs,'auth.jsonl');
  const store=new JsonlEventStore(logs);
  const first=await store.append(event('first','auth'));
  const second=await store.append(event('second','auth'));
  const attempt=()=>command(root,'recover-legacy-tail','--workspace','auth');
  fs.writeFileSync(active,line({...first,payload:{corrupt:true}})+line(event('late','auth')));
  assert.equal(attempt().status,1);
  fs.writeFileSync(active,line(first)+line(event('late','auth'))+line(second));
  assert.equal(attempt().status,1);
  fs.writeFileSync(active,line(first)+line(event('late','auth')).trimEnd());
  assert.equal(attempt().status,1);
  fs.writeFileSync(active,'');
  const {privateKey}=generateKeyPairSync('ed25519');
  await new JsonlEventStore(logs,{signing:{keyId:'test',privateKey}}).append(event('signed','auth'));
  fs.appendFileSync(active,line(event('late','auth')));
  assert.equal(attempt().status,1);
});


test('ML-DSA-87 event authentication binds algorithm and key, with no classical fallback', async (t) => {
  const { root, logs } = vault(t);
  let keys;
  try { keys = generateKeyPairSync('ml-dsa-87'); } catch (error) { if (error.code !== 'ERR_INVALID_ARG_VALUE' && error.code !== 'ERR_OSSL_EVP_UNSUPPORTED') throw error; t.skip('Native ML-DSA unavailable on this runtime'); return; }
  const { publicKey, privateKey } = keys;
  const store = new JsonlEventStore(logs, { signing: { keyId: 'pq', privateKey } });
  await store.append(event('pq-event'));
  const [record] = await replay(store);
  assert.equal(record.signature.alg, 'ML-DSA-87');
  assert.equal(Buffer.from(record.signature.value, 'base64url').length, 4627);
  assert.equal((await store.verify({ resolveKey: (id, ws, alg) => {
    assert.equal(id, 'pq'); assert.equal(alg, 'ML-DSA-87'); return publicKey;
  } })).signatures_verified, 1);
  const classical = generateKeyPairSync('ed25519').publicKey;
  assert.equal((await store.verify({ resolveKey: () => classical })).first_break.code, 'signature_key_unavailable');
  const wrong = generateKeyPairSync('ml-dsa-87').publicKey;
  assert.equal((await store.verify({ resolveKey: () => wrong })).first_break.code, 'invalid_signature');
  const pem = path.join(root, 'pq.pem');
  fs.writeFileSync(pem, publicKey.export({ type: 'spki', format: 'pem' }));
  const verified = command(root, 'verify', '--public-key', `pq=${pem}`);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).signatures_verified, 1);
});


test('strict event policy rejects missing keys and classical signatures after a trusted migration checkpoint', async (t) => {
  const { root, logs } = vault(t);
  const old = generateKeyPairSync('ed25519');
  const pq = generateKeyPairSync('ml-dsa-87');
  assert.throws(() => new MemoryEventStore({ requirePostQuantum: true }), /ML-DSA-87/);
  assert.throws(() => new JsonlEventStore(logs, { requirePostQuantum: true, signing: { keyId: 'old', privateKey: old.privateKey } }), /ML-DSA-87/);
  const legacy = new JsonlEventStore(logs, { signing: { keyId: 'old', privateKey: old.privateKey } });
  await legacy.append(event('old'));
  const resolver = id => id === 'old' ? old.publicKey : pq.publicKey;
  const pin = (await legacy.verify({ workspaceId: 'default', resolveKey: resolver })).checkpoint;
  const strict = new JsonlEventStore(logs, { requirePostQuantum: true, signing: { keyId: 'pq', privateKey: pq.privateKey } });
  await strict.append(event('pq'));
  const resolveKey = postQuantumEventResolver(resolver, { legacyCheckpoint: pin });
  assert.equal((await strict.verify({ workspaceId: 'default', expectedCheckpoint: pin, resolveKey })).ok, true);
  assert.equal((await strict.verify({ resolveKey: postQuantumEventResolver(resolver) })).ok, false);
  await legacy.append(event('downgrade'));
  const report = await strict.verify({ workspaceId: 'default', expectedCheckpoint: pin, resolveKey });
  assert.equal(report.first_break.code, 'signature_key_unavailable');
  assert.equal(report.first_break.seq, 3);
  const pem = path.join(root, 'old.pem');
  fs.writeFileSync(pem, old.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(command(root, 'verify', '--require-post-quantum', '--public-key', `old=${pem}`).status, 1);
});


test('strict PQ verification refuses unanchored legacy records even before a valid PQ suffix', async t => {
  const {root, logs}=vault(t);
  const pq=generateKeyPairSync('ml-dsa-87');
  const resolveKey=()=>pq.publicKey;
  const store=new JsonlEventStore(logs,{signing:{keyId:'pq',privateKey:pq.privateKey},requirePostQuantum:true});
  fs.mkdirSync(logs,{recursive:true});
  fs.writeFileSync(path.join(logs,'default.jsonl'),line(event('legacy')));
  await store.append(event('pq'));
  assert.equal((await store.verify({workspaceId:'default',resolveKey})).ok,true);
  const strict={workspaceId:'default',resolveKey,requirePostQuantum:true};
  assert.equal((await store.verify(strict)).first_break.code,'post_quantum_required');
  assert.equal((await store.merkleRoot({...strict,from:1,to:1})).ok,false);
  await assert.rejects(store.verify({workspaceId:'default',requirePostQuantum:true}),/trusted key resolver/);
  const pem=path.join(root,'pq.pem');fs.writeFileSync(pem,pq.publicKey.export({type:'spki',format:'pem'}));
  assert.equal(command(root,'verify','--require-post-quantum','--public-key',`pq=${pem}`).status,1);
  assert.equal(command(root,'verify','--require-post-quantum=false','--public-key',`pq=${pem}`).status,1);
  const clean=new MemoryEventStore({signing:{keyId:'pq',privateKey:pq.privateKey},requirePostQuantum:true});
  await clean.append(event('clean'));
  assert.equal((await clean.verify(strict)).signatures_verified,1);
  const old=generateKeyPairSync('ed25519');
  const classical=new MemoryEventStore({signing:{keyId:'old',privateKey:old.privateKey}});
  await classical.append(event('classical'));
  const anyKey=id=>id==='old'?old.publicKey:pq.publicKey;
  assert.equal((await classical.verify({...strict,resolveKey:anyKey})).first_break.code,'post_quantum_required');
  assert.equal((await compareEventReplicas(clean,classical,{...strict,resolveKey:anyKey})).relation,'invalid');
});


test('external signer keeps private keys outside stores and validates exact canonical signature', async t => {
  const {logs}=vault(t), keys=generateKeyPairSync('ml-dsa-87'), wrong=generateKeyPairSync('ml-dsa-87');
  let mode='ok';
  const signing={keyId:'external',publicKey:keys.publicKey,signBytes:async (bytes, context)=>{
    assert.equal(context.alg,'ML-DSA-87'); assert.equal(context.workspaceId,'default');
    await new Promise(resolve=>setTimeout(resolve,2));
    if(mode==='throw') throw new Error('provider offline');
    if(mode==='mutate') bytes[0]^=1;
    if(mode==='short') return Buffer.alloc(5);
    return signRaw(null,bytes,mode==='wrong'?wrong.privateKey:keys.privateKey);
  }};
  for(const store of [new MemoryEventStore({signing,requirePostQuantum:true}),new JsonlEventStore(logs,{signing,requirePostQuantum:true})]) {
    await Promise.all([store.append(event('a')),store.append(event('b')),store.append(event('c'))]);
    for(const failure of ['wrong','mutate','short','throw']) {
      mode=failure; await assert.rejects(store.append(event('rejected')),/invalid signature|provider offline/);
    }
    mode='ok'; await store.append(event('after'));
    const report=await store.verify({workspaceId:'default',requirePostQuantum:true,resolveKey:()=>keys.publicKey});
    assert.equal(report.ok,true);assert.equal(report.signatures_verified,4);assert.equal(report.checkpoint.seq,4);
    const records=await replay(store,{workspaceId:'default'});
    assert.deepEqual(records.map(e=>e.seq),[1,2,3,4]);
    assert.deepEqual(records.slice(0,3).map(e=>e.event_id).sort(),['a','b','c']);
    assert.equal(records.at(-1).event_id,'after');
  }
  assert.throws(()=>new MemoryEventStore({signing:{...signing,privateKey:keys.privateKey},requirePostQuantum:true}),/without a private key/);
  assert.throws(()=>new MemoryEventStore({signing:{...signing,publicKey:generateKeyPairSync('ed25519').publicKey},requirePostQuantum:true}),/ML-DSA-87/);
});
