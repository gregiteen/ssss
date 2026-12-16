import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, createHostPrincipalVerifier } from '../src/engine.mjs';
import { validateVerifiedPrincipal } from '../src/authorization.mjs';
import { detectDirectWrites } from '../src/guard.mjs';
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
