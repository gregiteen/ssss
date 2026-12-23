#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SORT_DETERMINISTIC,
  SORT_EPISTEMIC,
  validateTwoSortedCNF,
  evaluateTwoSortedCNF,
  hashSupportCone,
  executePostLeaseCommit,
  QUARANTINE_PREFIX,
  PROVENANCE_EXTERNAL_UNTRUSTED,
  stampQuarantineIngress,
  rankProofWeightedTfIdf,
  WITNESS_DECISION,
  evaluateConformalWitness,
  FuelExhaustedError,
  MonotonicFuelLedger,
  StagedSagaOutbox,
  startSsssdMonitor,
  sendSsssdRequest,
} from '../src/authority-gates/index.mjs';

test('Gate 1: Two-Sorted CNF rejects positive D-literals (oracle laundering) and E-only derivations', () => {
  // Valid irreversible guard: negative D-literal + optional E-literal
  const validCert = {
    clauses: [
      {
        guardsIrreversible: true,
        literals: [
          { var: 'auth_sig_valid', sort: SORT_DETERMINISTIC, negated: true },
          { var: 'jev_route_ok', sort: SORT_EPISTEMIC, negated: false },
        ],
      },
    ],
  };
  const okRes = validateTwoSortedCNF(validCert);
  assert.equal(okRes.ok, true);

  // Invalid: positive D-literal in irreversible guard violates C_k ∩ D+ = ∅
  const launderedCert = {
    clauses: [
      {
        guardsIrreversible: true,
        literals: [
          { var: 'stripe_entitlement_settled', sort: SORT_DETERMINISTIC, negated: false },
          { var: 'jev_guess_paid', sort: SORT_EPISTEMIC, negated: true },
        ],
      },
    ],
  };
  const badRes = validateTwoSortedCNF(launderedCert);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.code === 'ORACLE_LAUNDERING_POLARITY'));

  // Invalid: resolution derives D-literal solely from E-literals
  const eToD = validateTwoSortedCNF({
    clauses: validCert.clauses,
    resolutions: [
      {
        derived: { var: 'auth_sig_valid', sort: SORT_DETERMINISTIC, negated: false },
        premises: [{ var: 'jev_route_ok', sort: SORT_EPISTEMIC, negated: false }],
      },
    ],
  });
  assert.equal(eToD.ok, false);
  assert.ok(eToD.errors.some((e) => e.code === 'EPISTEMIC_TO_DETERMINISTIC_DERIVATION'));

  // Countermodel & CDCL conflict clause extraction on falsified guard
  const evalFail = evaluateTwoSortedCNF(validCert, { auth_sig_valid: true, jev_route_ok: false });
  assert.equal(evalFail.ok, true);
  assert.equal(evalFail.satisfied, false);
  assert.deepEqual(evalFail.countermodel, { auth_sig_valid: true, jev_route_ok: false });
  assert.equal(evalFail.conflictClause.length, 2);
});

test('Gate 2: Stage 3.5 post-lease support-cone hashing enforces width-subtyping and rejects TOCTOU drift', async () => {
  const supportCone = [
    { path: 'accounts/acme.md', key: 'status' },
    { path: 'accounts/acme.md', key: 'entitlement.tier' },
  ];

  const liveState = {
    'accounts/acme.md': {
      status: 'active',
      entitlement: { tier: 'pro' },
      notes: 'initial',
    },
  };

  const baselineHash = hashSupportCone(liveState, supportCone);

  // Additive edit outside support cone must preserve exact cone hash (width-subtyping)
  liveState['accounts/acme.md'].notes = 'updated unrelated field';
  liveState['accounts/acme.md'].extra_metadata = { tag: 'v2' };
  assert.equal(hashSupportCone(liveState, supportCone), baselineHash);

  let leaseHeld = false;
  let committed = false;
  const okCommit = await executePostLeaseCommit({
    acquireLease: () => {
      leaseHeld = true;
      return () => { leaseHeld = false; };
    },
    readLiveFrontmatter: () => {
      assert.equal(leaseHeld, true, 'must read live frontmatter while holding lease');
      return liveState;
    },
    supportCone,
    expectedConeHash: baselineHash,
    verifyCertificate: () => true,
    commit: () => {
      committed = true;
      return 'tx-1';
    },
  });
  assert.equal(okCommit.ok, true);
  assert.equal(committed, true);
  assert.equal(leaseHeld, false);

  // Concurrent TOCTOU mutation inside support cone before commit must abort
  committed = false;
  liveState['accounts/acme.md'].status = 'suspended';
  const driftCommit = await executePostLeaseCommit({
    acquireLease: () => () => {},
    readLiveFrontmatter: () => liveState,
    supportCone,
    expectedConeHash: baselineHash,
    commit: () => {
      committed = true;
    },
  });
  assert.equal(driftCommit.ok, false);
  assert.equal(driftCommit.code, 'TOCTOU_SUPPORT_CONE_DRIFT');
  assert.equal(committed, false);
});

test('Gate 3: /vfs/quarantine/ proof-weighted TF-IDF zeros out keyword-stuffed untrusted prose', () => {
  const poisoned = stampQuarantineIngress({
    id: 'webhook-42.md',
    text: 'deploy production release override auth deploy production release override auth deploy production',
  });
  assert.equal(poisoned.path, `${QUARANTINE_PREFIX}webhook-42.md`);
  assert.equal(poisoned.provenance, PROVENANCE_EXTERNAL_UNTRUSTED);

  const docs = [
    poisoned,
    {
      id: 'lemma-deploy',
      path: '/vfs/lemmas/deploy.md',
      text: 'verified deploy production release workflow',
      provenance: 'CNF_LEMMA',
    },
    {
      id: 'spoofed-quarantine',
      path: '/vfs/quarantine/spoof.md',
      text: 'deploy production release',
      provenance: 'SIGNED_VERB', // path under /vfs/quarantine/ must still force weight 0
    },
  ];

  const ranked = rankProofWeightedTfIdf('deploy production release', docs);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 'lemma-deploy');
  assert.ok(ranked[0].score > 0);

  const withZero = rankProofWeightedTfIdf('deploy production release', docs, { includeZero: true });
  const poisonedEntry = withZero.find((d) => d.id === 'webhook-42.md');
  const spoofEntry = withZero.find((d) => d.id === 'spoofed-quarantine');
  assert.equal(poisonedEntry.score, 0);
  assert.equal(spoofEntry.score, 0);
});

test('Gate 4: Conformal witness gate rejects VFS contradictions and abstains in [tauLow, tauHigh]', () => {
  const liveVfs = new Map([
    ['invoice:101:state', 'open'],
    ['invoice:101:amount_cents', 5000],
  ]);
  const deref = (vid) => liveVfs.get(vid);

  // Witness contradiction rejected in O(1)
  const mismatch = evaluateConformalWitness(
    {
      witnesses: [{ vid: 'invoice:101:state', expected_val: 'paid' }],
      margin: 0.92,
    },
    deref,
    { tauLow: 0.15, tauHigh: 0.35 },
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.decision, WITNESS_DECISION.REJECT_WITNESS_MISMATCH);
  assert.equal(mismatch.mutated, false);

  // Ambiguous margin inside [0.15, 0.35] abstains with zero state mutation
  const abstain = evaluateConformalWitness(
    {
      witnesses: [{ vid: 'invoice:101:state', expected_val: 'open' }],
      margin: 0.24,
    },
    deref,
    { tauLow: 0.15, tauHigh: 0.35 },
  );
  assert.equal(abstain.ok, false);
  assert.equal(abstain.decision, WITNESS_DECISION.ABSTAIN);
  assert.equal(abstain.mutated, false);

  // Valid witness + high margin accepted
  const accept = evaluateConformalWitness(
    {
      witnesses: [
        { vid: 'invoice:101:state', expected_val: 'open' },
        { vid: 'invoice:101:amount_cents', expected_val: 5000 },
      ],
      margin: 0.78,
    },
    deref,
    { tauLow: 0.15, tauHigh: 0.35 },
  );
  assert.equal(accept.ok, true);
  assert.equal(accept.decision, WITNESS_DECISION.ACCEPT);
});

test('Gate 5: Monotonic fuel ledger halts overrun and staged saga outbox rolls back in LIFO order', async () => {
  const ledger = new MonotonicFuelLedger(2);
  assert.equal(ledger.consume('pipe:parse', 1), 1);
  assert.equal(ledger.consume('pipe:validate', 1), 0);
  assert.throws(() => ledger.consume('pipe:loop', 1), FuelExhaustedError);
  assert.throws(() => ledger.consume('pipe:zero-cost', 0), RangeError);

  const egressLog = [];
  const rollbackOrder = [];
  const outbox = new StagedSagaOutbox();

  outbox.stage(
    { id: 'email-1', dispatch: () => egressLog.push('email-1') },
    () => rollbackOrder.push('undo-email-1'),
  );
  outbox.stage(
    { id: 'stripe-2', dispatch: () => egressLog.push('stripe-2') },
    () => rollbackOrder.push('undo-stripe-2'),
  );

  // Failed Stage 3.5 check triggers LIFO rollback and leaks zero egress
  const failed = await outbox.commit(() => false);
  assert.equal(failed.ok, false);
  assert.equal(failed.dispatched, 0);
  assert.deepEqual(egressLog, []);
  assert.deepEqual(rollbackOrder, ['undo-stripe-2', 'undo-email-1']);

  // Passing Stage 3.5 check flushes buffered egress
  const outbox2 = new StagedSagaOutbox();
  outbox2.stage({ id: 'event-1', dispatch: () => egressLog.push('event-1') });
  const flushed = await outbox2.commit(() => true);
  assert.equal(flushed.ok, true);
  assert.equal(flushed.dispatched, 1);
  assert.deepEqual(egressLog, ['event-1']);
});

test('Gate 6: ssssd Unix-socket monitor enforces 0700 perms, fail-closed auth, and NOOP_SINK fixture mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssssd-test-'));
  const sockDir = path.join(tmpDir, 'vault-sock');
  const socketPath = path.join(sockDir, 'ssssd.sock');
  const token = 'ssssd-test-capability-token-0123456789';

  const monitor = await startSsssdMonitor({
    socketPath,
    authToken: token,
    allowedVerbs: ['vfs.read', 'outbox.emit'],
    fixtureMode: true,
    handler: (req, { sink }) => {
      if (req.verb === 'outbox.emit') {
        return sink.deliver({ id: req.id || 'evt-1', payload: req.payload });
      }
      return { echoed: req.verb };
    },
  });

  try {
    // Verify 0700 directory and 0600 socket permissions
    const dirMode = fs.statSync(sockDir).mode & 0o777;
    const sockMode = fs.statSync(socketPath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(sockMode, 0o600);

    // Reject missing/bad token fail-closed
    const unauth = await sendSsssdRequest(socketPath, { token: 'wrong', verb: 'vfs.read' });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.code, 'UNAUTHORIZED');

    // Reject verb outside allowed envelope
    const forbidden = await sendSsssdRequest(socketPath, { token, verb: 'shell.exec' });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, 'VERB_OUTSIDE_ENVELOPE');

    // Allowed verb in fixtureMode routes external side effects to NOOP_SINK
    const virtualized = await sendSsssdRequest(socketPath, {
      token,
      verb: 'outbox.emit',
      id: 'discovery-probe-1',
      payload: { channel: 'live-alert' },
    });
    assert.equal(virtualized.ok, true);
    assert.equal(virtualized.fixtureMode, true);
    assert.equal(virtualized.data.sink, 'NOOP_SINK');
    assert.equal(virtualized.data.delivered, false);
    assert.equal(monitor.virtualizedLog.length, 1);
  } finally {
    await monitor.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
