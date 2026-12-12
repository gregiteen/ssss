import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JsonlEventStore, MemoryEventStore, createCanonicalEvent } from '../src/events.mjs';
import { createEngine } from '../src/engine.mjs';
import { createKernel } from '../src/kernel.mjs';
import { MemoryVfs } from '../src/vfs.mjs';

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
