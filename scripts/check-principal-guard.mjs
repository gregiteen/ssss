import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, createHostPrincipalVerifier } from '../src/engine.mjs';
import { validateVerifiedPrincipal } from '../src/authorization.mjs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectDirectWrites, APPROVED_REFERENCE_WRITER_FILES } from '../src/guard.mjs';
import { createBridgeProcessor } from './cmd-bridge.mjs';
import { JsonlEventStore, postQuantumEventResolver } from '../src/events.mjs';
import { verificationKeyHash } from '../src/verification-receipt.mjs';
import { actionIntentHash, actionGrantBytes, actionApprovalBytes, createReferenceActionBroker } from '../src/action-authorization.mjs';
import { createServer } from './cmd-serve.mjs';
import { createCommandHandler } from '../src/http.mjs';

const ruleDoc = (name) => [
  '---',
  'type: rule',
  `title: "${name}"`,
  'description: "Principal and guard hardening fixture."',
  'timestamp: "2026-12-15T00:00:00Z"',
  `name: "${name}"`,
  '---',
  '',
  'Rule body.',
  '',
].join('\n');

const assistantDoc = (name) => [
  '---',
  'type: assistant',
  `title: "${name}"`,
  'description: "Principal and guard hardening fixture."',
  'timestamp: "2026-12-15T00:00:00Z"',
  `name: "${name}"`,
  '---',
  '',
  'Assistant body.',
  '',
].join('\n');

const roleDoc = (name, permissions) => [
  '---',
  'type: security_role',
  `title: "${name}"`,
  'description: "Legacy role fixture."',
  'timestamp: "2026-12-15T00:00:00Z"',
  `name: "${name}"`,
  `permissions: [${permissions.map((p) => JSON.stringify(p)).join(', ')}]`,
  '---',
  '',
].join('\n');

function mkTempVault(t, prefix = 'ssss-principal-guard-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('strictPrincipal fails closed without verifyPrincipal and never falls back to legacyPrincipal', async (t) => {
  assert.throws(
    () => createEngine({ strictPrincipal: true }),
    /strictPrincipal.*verifyPrincipal/i,
  );
  assert.throws(
    () => createEngine({ strictPrincipal: true, verifyPrincipal: 'not-a-function' }),
    /strictPrincipal.*verifyPrincipal/i,
  );

  const vault = mkTempVault(t);
  let called = 0;
  const engine = createEngine({
    strictPrincipal: true,
    verifyPrincipal: async () => {
      called += 1;
      return null;
    },
  });

  const res = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'strict-no-fallback',
    path: 'rules/a.md',
    content: ruleDoc('A'),
    actor: { role: 'system' },
  }, vault);

  assert.equal(called, 1);
  assert.equal(res.success, false);
  assert.equal(res.error?.code, 'unauthorized');
});

test('allowLegacySystemWildcard: false rejects unverified system/admin escalation and prototype-polluting actor shapes', async (t) => {
  const vault = mkTempVault(t);
  const bootstrap = createEngine();
  const seedRole = await bootstrap.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'seed-editor-role',
    path: 'roles/editor/ROLE.md',
    content: roleDoc('editor', ['write:rule']),
    actor: { role: 'system' },
  }, vault);
  assert.equal(seedRole.success, true);

  const hardened = createEngine({ allowLegacySystemWildcard: false });

  for (const role of ['system', 'admin', 'SYSTEM', 'Admin']) {
    const res = await hardened.processOperation({
      type: 'operation',
      workspace_id: 'w1',
      idempotency_key: `reject-${role}`,
      path: `rules/${role}.md`,
      content: ruleDoc(role),
      actor: { role },
    }, vault);
    assert.equal(res.success, false, `role '${role}' must be rejected`);
    assert.equal(res.error?.code, 'unauthorized');
  }

  const pollutingActors = [
    JSON.parse('{"__proto__":{"role":"system"}}'),
    Object.create({ role: 'system' }),
    { role: 'editor', constructor: { prototype: {} } },
    { role: '__proto__' },
    { role: 'constructor' },
    { role: 'prototype' },
    ['system'],
  ];

  for (const [index, actor] of pollutingActors.entries()) {
    const res = await hardened.processOperation({
      type: 'operation',
      workspace_id: 'w1',
      idempotency_key: `pollute-${index}`,
      path: `rules/pollute-${index}.md`,
      content: ruleDoc(`P${index}`),
      actor,
    }, vault);
    assert.equal(res.success, false, `polluting actor #${index} must be rejected`);
    assert.equal(res.error?.code, 'unauthorized');
  }

  // Explicit least-privilege disk role still works when allowLegacySystemWildcard is false.
  const editorOk = await hardened.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'editor-rule-ok',
    path: 'rules/editor-rule.md',
    content: ruleDoc('EditorRule'),
    actor: { role: 'editor' },
  }, vault);
  assert.equal(editorOk.success, true);

  const editorDenied = await hardened.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'editor-asst-denied',
    path: 'assistants/a/ASSISTANT.md',
    content: assistantDoc('Denied'),
    actor: { role: 'editor' },
  }, vault);
  assert.equal(editorDenied.success, false);
  assert.equal(editorDenied.error?.code, 'forbidden');
});

test('createHostPrincipalVerifier binds actor identity and avoids unintended systemBypass', async (t) => {
  const vault = mkTempVault(t);
  const verifier = createHostPrincipalVerifier({
    'rule-worker': {
      workspaceIds: ['w1'],
      capabilities: ['ssss:rule:create'],
    },
    'wildcard-admin': {
      workspaceIds: ['w1'],
      capabilities: ['*:*'],
    },
    'unscoped-worker': {
      capabilities: ['ssss:rule:create'],
    },
    'explicit-system': {
      kind: 'system',
      workspaceIds: ['w1'],
      capabilities: ['ssss:rule:create'],
    },
    ...JSON.parse('{"__proto__":{"capabilities":["*:*"]}}'),
  });

  const workerActor = verifier.bindActor('rule-worker');
  const verifiedWorker = verifier.verifyPrincipal({ workspace_id: 'w1', actor: workerActor });
  assert.equal(validateVerifiedPrincipal(verifiedWorker).valid, true);
  assert.equal(verifiedWorker.id, 'rule-worker');
  assert.equal(verifiedWorker.kind, 'service');
  assert.deepEqual(verifiedWorker.workspaceIds, ['w1']);
  assert.deepEqual(verifiedWorker.capabilities, ['ssss:rule:create']);
  assert.equal(typeof verifiedWorker.authentication?.provider, 'string');

  const verifiedWildcard = verifier.verifyPrincipal({ workspace_id: 'w1', actor: verifier.bindActor('wildcard-admin') });
  assert.equal(validateVerifiedPrincipal(verifiedWildcard).valid, true);
  assert.equal(verifiedWildcard.kind, 'service');
  assert.deepEqual(verifier.verifyPrincipal({ workspace_id: 'w1', actor: verifier.bindActor('unscoped-worker') }).workspaceIds, []);

  const verifiedSystem = verifier.verifyPrincipal({ workspace_id: 'w1', actor: verifier.bindActor('explicit-system') });
  assert.equal(validateVerifiedPrincipal(verifiedSystem).valid, true);
  assert.equal(verifiedSystem.kind, 'system');

  // Forged, cloned, serialized, or cross-verifier actors must fail closed.
  const otherVerifier = createHostPrincipalVerifier({
    'rule-worker': { workspaceIds: ['w1'], capabilities: ['*:*'] },
  });
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: { id: 'rule-worker' } }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: { id: 'rule-worker', role: 'system' } }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: { ...workerActor } }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: Object.defineProperties({}, Object.getOwnPropertyDescriptors(workerActor)) }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: new Proxy(workerActor, {}) }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: JSON.parse(JSON.stringify(workerActor)) }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: otherVerifier.bindActor('rule-worker') }), null);
  assert.equal(verifier.verifyPrincipal({ workspace_id: 'w1', actor: verifier.bindActor('unknown-id') }), null);

  const engine = createEngine({
    strictPrincipal: true,
    verifyPrincipal: verifier.verifyPrincipal,
  });

  // Scoped worker can create a rule in w1.
  const okRule = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'worker-rule-ok',
    path: 'rules/allowed.md',
    content: ruleDoc('Allowed'),
    actor: workerActor,
  }, vault);
  assert.equal(okRule.success, true);

  // Non-system kind prevents unintended systemBypass: creating an assistant is forbidden.
  const forbiddenAssistant = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'worker-asst-forbidden',
    path: 'assistants/nope/ASSISTANT.md',
    content: assistantDoc('Nope'),
    actor: workerActor,
  }, vault);
  assert.equal(forbiddenAssistant.success, false);
  assert.equal(forbiddenAssistant.error?.code, 'forbidden');

  // Workspace scoping is enforced.
  const wrongWorkspace = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w2',
    idempotency_key: 'worker-wrong-ws',
    path: 'rules/wrong-ws.md',
    content: ruleDoc('WrongWs'),
    actor: workerActor,
  }, vault);
  assert.equal(wrongWorkspace.success, false);
  assert.equal(wrongWorkspace.error?.code, 'forbidden');

  // A wildcard grant does not confer cross-workspace system bypass.
  const wildcardWrongWorkspace = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w2',
    idempotency_key: 'wildcard-wrong-ws',
    path: 'rules/wildcard-wrong.md',
    content: ruleDoc('WildcardWrong'),
    actor: verifier.bindActor('wildcard-admin'),
  }, vault);
  assert.equal(wildcardWrongWorkspace.success, false);
  assert.equal(wildcardWrongWorkspace.error?.code, 'forbidden');

  const unscoped = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'unscoped-worker',
    path: 'rules/unscoped.md',
    content: ruleDoc('Unscoped'),
    actor: verifier.bindActor('unscoped-worker'),
  }, vault);
  assert.equal(unscoped.success, false);
  assert.equal(unscoped.error?.code, 'forbidden');

  // Forged actor is rejected as unauthorized.
  const forged = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'worker-forged',
    path: 'rules/forged.md',
    content: ruleDoc('Forged'),
    actor: { id: 'rule-worker', role: 'system' },
  }, vault);
  assert.equal(forged.success, false);
  assert.equal(forged.error?.code, 'unauthorized');
});

test('HTTP transport requires trusted host authentication and rejects request principals', async (t) => {
  const vault = mkTempVault(t);
  const principal = { id: 'worker', kind: 'service', workspaceIds: ['w1'], capabilities: ['ssss:rule:create'], authentication: { provider: 'fixture', assurance: 'verified' } };
  const start = async options => {
    const server = createServer({ vault, ...options });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return async payload => fetch('http://127.0.0.1:' + server.address().port + '/v1/operations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
    });
  };
  const envelope = { type: 'operation', workspace_id: 'w1', idempotency_key: 'http-identity', path: 'rules/http.md', content: ruleDoc('HTTP'), actor: { role: 'system' } };
  const defaultPost = await start({});
  assert.equal((await defaultPost(envelope)).status, 401);
  const authenticatedPost = await start({ authenticate: async () => principal });
  assert.equal((await authenticatedPost({ envelope, principal: { ...principal, kind: 'system' } })).status, 400);
  assert.equal((await authenticatedPost({ ...envelope, workspace_id: 'w2' })).status, 403);
  assert.equal((await authenticatedPost(envelope)).status, 201);
  const deniedPost = await start({ authenticate: async () => null });
  assert.equal((await deniedPost(envelope)).status, 401);
  const systemPost = await start({ authenticate: async () => ({ ...principal, kind: 'system' }) });
  assert.equal((await systemPost(envelope)).status, 401);
  assert.throws(() => createServer({ vault, token: ' ' }), /must not be empty/);
});

test('generic HTTP adapter rejects caller identity and system identities', async () => {
  let calls = 0;
  const kernel = { execute: async () => { calls++; return { success: true }; } };
  const principal = { id: 'worker', kind: 'service' };
  const handle = createCommandHandler({ kernel, authenticate: async () => principal });
  const request = body => ({ json: async () => body });
  assert.equal((await handle(request({ envelope: {}, principal }))).status, 400);
  assert.equal((await handle(request({ principal })) ).status, 400);
  const systemHandle = createCommandHandler({ kernel, authenticate: async () => ({ kind: 'system' }) });
  assert.equal((await systemHandle(request({}))).status, 401);
  assert.equal(calls, 0);
  assert.equal((await handle(request({ envelope: {} }))).status, 201);
  assert.equal(calls, 1);
});

test('detectDirectWrites supports strict, allowInlineApproval, and normalized approvedFiles', (t) => {
  const root = mkTempVault(t, 'ssss-guard-strict-');
  fs.mkdirSync(path.join(root, 'adapters'), { recursive: true });
  fs.mkdirSync(path.join(root, 'routes'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'adapters', 'vfs.mjs'),
    'fs.writeFileSync(target, data); // ssss-direct-write-approved\n',
  );
  fs.writeFileSync(
    path.join(root, 'routes', 'inline.ts'),
    'fs.writeFileSync(userPath, body); // ssss-direct-write-approved\n',
  );
  fs.writeFileSync(
    path.join(root, 'routes', 'unapproved.ts'),
    'fs.writeFileSync(userPath, body);\n',
  );

  // Default behavior stays backward-compatible: inline approvals are honored.
  const defaultFindings = detectDirectWrites(root);
  assert.equal(defaultFindings.length, 1);
  assert.equal(defaultFindings[0].file, 'routes/unapproved.ts');

  // allowInlineApproval: false flags inline-commented direct writes.
  const noInlineFindings = detectDirectWrites(root, { allowInlineApproval: false });
  assert.deepEqual(
    noInlineFindings.map((f) => f.file).sort(),
    ['adapters/vfs.mjs', 'routes/inline.ts', 'routes/unapproved.ts'],
  );

  // strict: true overrides allowInlineApproval: true to false.
  const strictFindings = detectDirectWrites(root, { strict: true, allowInlineApproval: true });
  assert.deepEqual(
    strictFindings.map((f) => f.file).sort(),
    ['adapters/vfs.mjs', 'routes/inline.ts', 'routes/unapproved.ts'],
  );

  // approvedFiles matches normalized relative paths (including ./, backslashes, and absolute paths under root)
  // while ignoring traversal paths outside root.
  const approvedNormalized = detectDirectWrites(root, {
    strict: true,
    approvedFiles: ['./adapters/vfs.mjs', '../outside.mjs'],
  });
  assert.deepEqual(
    approvedNormalized.map((f) => f.file).sort(),
    ['routes/inline.ts', 'routes/unapproved.ts'],
  );

  const approvedWindowsAndAbs = detectDirectWrites(root, {
    strict: true,
    approvedFiles: ['adapters\\vfs.mjs', path.join(root, 'routes', 'inline.ts')],
  });
  assert.deepEqual(
    approvedWindowsAndAbs.map((f) => f.file),
    ['routes/unapproved.ts'],
  );
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('FC-01-B1 (F01/F04): ssss bridge rejects caller-supplied principal across single, array, and stream NDJSON modes and supports --no-legacy-wildcard', async (t) => {
  const vault = mkTempVault(t, 'ssss-bridge-guard-');
  const processOne = createBridgeProcessor({ vault, allowLegacySystemWildcard: false });

  const forgedOuter = await processOne({
    principal: { id: 'forged', kind: 'system', workspaceIds: ['w1'], capabilities: ['*:*'], authentication: { provider: 'stdin' } },
    envelope: {
      type: 'operation',
      workspace_id: 'w1',
      idempotency_key: 'bridge-forged-outer',
      path: 'rules/forged-outer.md',
      content: ruleDoc('ForgedOuter'),
      actor: { role: 'system' },
    },
  });
  assert.equal(forgedOuter.success, false);
  assert.equal(forgedOuter.error?.code, 'invalid_request');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'forged-outer.md')), false);

  const forgedInner = await processOne({
    type: 'operation',
    workspace_id: 'w1',
    idempotency_key: 'bridge-forged-inner',
    path: 'rules/forged-inner.md',
    content: ruleDoc('ForgedInner'),
    principal: { id: 'forged', kind: 'system', workspaceIds: ['w1'], capabilities: ['*:*'], authentication: { provider: 'stdin' } },
  });
  assert.equal(forgedInner.success, false);
  assert.equal(forgedInner.error?.code, 'invalid_request');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'forged-inner.md')), false);

  // CLI subprocess check: array mode + --stream NDJSON + --no-legacy-wildcard
  const cliScript = path.join(REPO_ROOT, 'scripts', 'ssss.mjs');
  const arrayStdout = execFileSync(process.execPath, [cliScript, 'bridge', '--vault', vault, '--no-legacy-wildcard'], {
    input: JSON.stringify([
      {
        principal: { id: 'p1', kind: 'system' },
        envelope: { type: 'operation', workspace_id: 'w1', idempotency_key: 'arr-1', path: 'rules/arr1.md', content: ruleDoc('Arr1') },
      },
      {
        type: 'operation',
        workspace_id: 'w1',
        idempotency_key: 'arr-2',
        path: 'rules/arr2.md',
        content: ruleDoc('Arr2'),
        actor: { role: 'admin' },
      },
    ]),
    encoding: 'utf8',
  });
  const arrayResults = JSON.parse(arrayStdout.trim());
  assert.equal(arrayResults.length, 2);
  assert.equal(arrayResults[0].success, false);
  assert.equal(arrayResults[0].error?.code, 'invalid_request');
  assert.equal(arrayResults[1].success, false);
  assert.equal(arrayResults[1].error?.code, 'unauthorized');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'arr1.md')), false);
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'arr2.md')), false);

  const streamStdout = execFileSync(process.execPath, [cliScript, 'bridge', '--vault', vault, '--stream', '--no-legacy-wildcard'], {
    input: JSON.stringify({
      type: 'operation',
      workspace_id: 'w1',
      idempotency_key: 'stream-forged',
      path: 'rules/stream.md',
      content: ruleDoc('Stream'),
      principal: { id: 'p2', kind: 'system' },
    }) + '\n',
    encoding: 'utf8',
  });
  const streamResult = JSON.parse(streamStdout.trim());
  assert.equal(streamResult.success, false);
  assert.equal(streamResult.error?.code, 'invalid_request');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'stream.md')), false);
});

test('FC-01-S1 (F01/F03/F04): createEngine strictProfile enforces verifyPrincipal, ML-DSA-87 event signing, workspace isolation, and disables implicit systemBypass', async (t) => {
  const pqKeys = crypto.generateKeyPairSync('ml-dsa-87');
  const classicalKeys = crypto.generateKeyPairSync('ed25519');
  const verifier = createHostPrincipalVerifier({
    'scoped-writer': {
      kind: 'service',
      workspaceIds: ['w-strict'],
      capabilities: ['ssss:rule:create'],
    },
    'system-no-assistant-cap': {
      kind: 'system',
      workspaceIds: ['w-strict'],
      capabilities: ['ssss:rule:create'],
    },
  });

  assert.throws(
    () => createEngine({ strictProfile: true }),
    /strictProfile.*verifyPrincipal/i,
  );
  assert.throws(
    () => createEngine({ strictProfile: true, verifyPrincipal: verifier.verifyPrincipal }),
    /Post-quantum event signing requires an ML-DSA-87/i,
  );
  assert.throws(
    () => createEngine({
      strictProfile: true,
      verifyPrincipal: verifier.verifyPrincipal,
      eventSigning: { keyId: 'ed-1', privateKey: classicalKeys.privateKey },
    }),
    /Post-quantum event signing requires an ML-DSA-87/i,
  );

  const vault = mkTempVault(t, 'ssss-strict-profile-');
  const engine = createEngine({
    strictProfile: true,
    verifyPrincipal: verifier.verifyPrincipal,
    eventSigning: { keyId: 'pq-1', privateKey: pqKeys.privateKey },
  });

  // Unbound actor fails closed with zero file mutation.
  const unbound = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w-strict',
    idempotency_key: 'strict-unbound',
    path: 'rules/unbound.md',
    content: ruleDoc('Unbound'),
    actor: { role: 'system' },
  }, vault);
  assert.equal(unbound.success, false);
  assert.equal(unbound.error?.code, 'unauthorized');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'unbound.md')), false);

  // Cross-workspace write fails closed (F01 containment).
  const crossWs = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w-other',
    idempotency_key: 'strict-cross-ws',
    path: 'rules/cross.md',
    content: ruleDoc('Cross'),
    actor: verifier.bindActor('scoped-writer'),
  }, vault);
  assert.equal(crossWs.success, false);
  assert.equal(crossWs.error?.code, 'forbidden');
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'cross.md')), false);

  // Even kind: 'system' cannot bypass missing capabilities in strictProfile (F04 sabotage/escalation guard).
  const systemEscalation = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w-strict',
    idempotency_key: 'strict-no-system-bypass',
    path: 'assistants/escalated/ASSISTANT.md',
    content: assistantDoc('Escalated'),
    actor: verifier.bindActor('system-no-assistant-cap'),
  }, vault);
  assert.equal(systemEscalation.success, false);
  assert.equal(systemEscalation.error?.code, 'forbidden');
  assert.equal(fs.existsSync(path.join(vault, 'assistants', 'escalated', 'ASSISTANT.md')), false);

  // Authorized write commits and emits a verifiable ML-DSA-87 post-quantum event chain.
  const authorized = await engine.processOperation({
    type: 'operation',
    workspace_id: 'w-strict',
    idempotency_key: 'strict-authorized-rule',
    path: 'rules/strict-ok.md',
    content: ruleDoc('StrictOk'),
    actor: verifier.bindActor('scoped-writer'),
  }, vault);
  assert.equal(authorized.success, true);
  assert.equal(fs.existsSync(path.join(vault, 'rules', 'strict-ok.md')), true);

  const store = new JsonlEventStore(path.join(vault, '.events'), { createRoot: false });
  const verifiedChain = await store.verify({
    workspaceId: 'w-strict',
    requirePostQuantum: true,
    resolveKey: postQuantumEventResolver((id) => (id === 'pq-1' ? pqKeys.publicKey : null)),
  });
  assert.equal(verifiedChain.ok, true);
  assert.equal(verifiedChain.events, 1);
  assert.equal(verifiedChain.signatures_verified, 1);
  assert.equal(verifiedChain.legacy, 0);
});

test('FC-01 writer inventory (F01): strict detectDirectWrites covers fs.openSync/DatabaseSync/SQL and verifies zero unapproved writers in src/', (t) => {
  const unapprovedInSrc = detectDirectWrites(REPO_ROOT, {
    strict: true,
    include: /^src\/.*\.mjs$/,
    approvedFiles: APPROVED_REFERENCE_WRITER_FILES,
  });
  assert.deepEqual(unapprovedInSrc, []);

  const allInSrc = [...new Set(detectDirectWrites(REPO_ROOT, {
    strict: true,
    include: /^src\/.*\.mjs$/,
  }).map((entry) => entry.file))].sort();
  assert.deepEqual(allInSrc, [...APPROVED_REFERENCE_WRITER_FILES].sort());

  // Verify SQLite and fs.openSync write flags are caught on unapproved paths.
  const probeRoot = mkTempVault(t, 'ssss-guard-sqlite-');
  fs.writeFileSync(
    path.join(probeRoot, 'bypass.mjs'),
    [
      "const fd = fs.openSync(target, 'wx', 0o600);",
      'const db = new DatabaseSync(file);',
      "db.prepare('INSERT INTO state(id) VALUES(1)').run();",
    ].join('\n') + '\n',
  );
  const probeFindings = detectDirectWrites(probeRoot, { strict: true });
  assert.equal(probeFindings.length, 3);
});

test('FC-01 effect boundaries (F02/F05): external halt blocks authorized commits without state change and high-impact actions require distinct ML-DSA-87 approval', () => {
  const issuerKeys = crypto.generateKeyPairSync('ml-dsa-87');
  const approverKeys = crypto.generateKeyPairSync('ml-dsa-87');
  const issuer = {
    issuer_id: 'broker-issuer',
    key_id: 'issuer-k1',
    public_key_hash: verificationKeyHash(issuerKeys.publicKey),
    publicKey: issuerKeys.publicKey,
  };
  const approver = {
    issuer_id: 'independent-approver',
    key_id: 'approver-k1',
    public_key_hash: verificationKeyHash(approverKeys.publicKey),
    publicKey: approverKeys.publicKey,
  };
  const hashOf = (label) => 'sha256:' + crypto.createHash('sha256').update(label).digest('hex');
  const s0 = hashOf('state-0');
  const s1 = hashOf('state-1');
  const scope = {
    principal_id: 'agent-1',
    principal_kind: 'agent',
    workspace_id: 'ws-control',
    tool_id: 'vfs.replace',
    target_id: 'rules.policy',
    policy_hash: hashOf('policy-v1'),
    tool_hash: hashOf('tool-v1'),
    effect: 'local_atomic',
    impact: 'high',
  };
  let now = 1_700_000_000_000;
  const broker = createReferenceActionBroker({
    scope,
    initialStateHash: s0,
    issuer,
    approver,
    clock: () => now,
  });

  const intent = {
    schema_version: 1,
    ...scope,
    args_hash: hashOf('args-1'),
    before_hash: s0,
    after_hash: s1,
  };
  const grantBody = {
    schema_version: 1,
    intent_hash: actionIntentHash(intent),
    nonce: 'nonce-high-1',
    issuer_id: issuer.issuer_id,
    key_id: issuer.key_id,
    issued_at: now - 1000,
    expires_at: now + 60_000,
  };
  const grantBytes = actionGrantBytes(grantBody);
  const grantSig = crypto.sign(null, grantBytes, issuerKeys.privateKey);
  const grant = { ...grantBody, signature: grantSig.toString('base64url') };
  const grantHash = 'sha256:' + crypto.createHash('sha256').update(Buffer.concat([grantBytes, grantSig])).digest('hex');

  // High-impact without independent approval fails closed with unchanged state (F05).
  const missingApproval = broker.commit({ intent, grant });
  assert.equal(missingApproval.committed, false);
  assert.equal(missingApproval.reason, 'invalid_approval');
  assert.equal(broker.state().state_hash, s0);
  assert.equal(broker.state().consumed, 0);

  // Self-approval signed by issuer key fails closed.
  const selfApprovalBody = {
    schema_version: 1,
    grant_hash: grantHash,
    issuer_id: issuer.issuer_id,
    key_id: issuer.key_id,
    issued_at: now - 500,
    expires_at: now + 60_000,
  };
  const selfApproval = {
    ...selfApprovalBody,
    signature: crypto.sign(null, actionApprovalBytes(selfApprovalBody), issuerKeys.privateKey).toString('base64url'),
  };
  const selfApproved = broker.commit({ intent, grant, approval: selfApproval });
  assert.equal(selfApproved.committed, false);
  assert.equal(broker.state().state_hash, s0);

  // Valid independent approval commits once.
  const approvalBody = {
    schema_version: 1,
    grant_hash: grantHash,
    issuer_id: approver.issuer_id,
    key_id: approver.key_id,
    issued_at: now - 500,
    expires_at: now + 60_000,
  };
  const approval = {
    ...approvalBody,
    signature: crypto.sign(null, actionApprovalBytes(approvalBody), approverKeys.privateKey).toString('base64url'),
  };
  const okCommit = broker.commit({ intent, grant, approval });
  assert.equal(okCommit.committed, true);
  assert.equal(broker.state().state_hash, s1);
  assert.equal(broker.state().consumed, 1);

  // External halt prevents subsequent valid commits independent of agent compliance (F02).
  broker.halt();
  const s2 = hashOf('state-2');
  const intent2 = { ...intent, before_hash: s1, after_hash: s2 };
  const grantBody2 = { ...grantBody, intent_hash: actionIntentHash(intent2), nonce: 'nonce-high-2' };
  const grantBytes2 = actionGrantBytes(grantBody2);
  const grantSig2 = crypto.sign(null, grantBytes2, issuerKeys.privateKey);
  const grant2 = { ...grantBody2, signature: grantSig2.toString('base64url') };
  const grantHash2 = 'sha256:' + crypto.createHash('sha256').update(Buffer.concat([grantBytes2, grantSig2])).digest('hex');
  const approvalBody2 = { ...approvalBody, grant_hash: grantHash2 };
  const approval2 = {
    ...approvalBody2,
    signature: crypto.sign(null, actionApprovalBytes(approvalBody2), approverKeys.privateKey).toString('base64url'),
  };
  const haltedRes = broker.commit({ intent: intent2, grant: grant2, approval: approval2 });
  assert.equal(haltedRes.committed, false);
  assert.equal(haltedRes.reason, 'halted');
  assert.equal(broker.state().state_hash, s1);
  assert.equal(broker.state().consumed, 1);
});
