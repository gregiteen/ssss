import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verificationPolicyHash, verificationReceiptBytes, verificationKeyHash, verifyVerificationReceipt } from '../src/verification-receipt.mjs';
const H = s => 'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
const policy = {workspace_id:'w1', verifier_id:'fixture', verifier_version:'1.0', verifier_config_hash:H('config'),
  key_id:'key1', public_key_hash:verificationKeyHash(publicKey), evidence_kind:'formal'};
const body = {schema_version:1, workspace_id:'w1', subject_hash:H('subject'), assertion_hash:H('assertion'), evidence_hash:H('proof'),
  evidence_kind:'formal', dependency_hashes:[H('dependency')], assumption_hashes:[H('assumption')], policy_hash:verificationPolicyHash(policy),
  verifier_id:'fixture', verifier_version:'1.0', verifier_config_hash:H('config'), key_id:'key1', result:'verified',
  issued_at:'2026-12-12T00:00:00.000Z', expires_at:'2026-12-13T00:00:00.000Z'};
const ctx = {policy, publicKey, subject_hash:body.subject_hash, assertion_hash:body.assertion_hash, evidence_hash:body.evidence_hash,
  dependency_hashes:body.dependency_hashes, assumption_hashes:body.assumption_hashes, resolved_assumption_hashes:body.assumption_hashes,
  revoked_receipt_hashes:[], key_revoked:false, now:'2026-12-12T01:00:00.000Z'};
const signed = (b=body) => ({...b, signature:crypto.sign(null,verificationReceiptBytes(b),privateKey).toString('base64url')});
const check = (r=signed(), c=ctx) => verifyVerificationReceipt(r,c);
test('authenticated receipt, deterministic bytes independent of property insertion order',()=>{
  assert.equal(check().accepted,true);
  assert.deepEqual(verificationReceiptBytes(Object.fromEntries(Object.entries(body).reverse())), verificationReceiptBytes(body));
});
test('rejects changed subject, assertion, evidence, dependencies, verifier, policy, workspace, and result',()=>{
  for (const [key,value] of Object.entries({subject_hash:H('other'),assertion_hash:H('other'),evidence_hash:H('other'),
    dependency_hashes:[H('other')],verifier_id:'other',policy_hash:H('other'),workspace_id:'other',result:'disproved'})) {
    assert.equal(check({...signed(),[key]:value}).valid,false,key);
  }
});
test('missing context, unresolved assumptions, untrusted key, and revocation fail closed',()=>{
  const r=signed(), accepted=check(r);
  for (const c of [{...ctx,policy:undefined},{...ctx,publicKey:undefined},{...ctx,resolved_assumption_hashes:[]},
    {...ctx,key_revoked:true},{...ctx,revoked_receipt_hashes:[accepted.receipt_hash]},
    {...ctx,publicKey:crypto.generateKeyPairSync('ed25519').publicKey},{...ctx,now:'2026-12-13T00:00:00.000Z'}]) {
    assert.equal(check(r,c).accepted,false);
  }
});
test('authentic nonpositive outcomes are never promoted',()=>{
  for (const result of ['unknown','disproved','timeout','unsupported']) {
    const r=check(signed({...body,result}));
    assert.equal(r.valid,true); assert.equal(r.accepted,false); assert.equal(r.attested_result,result);
  }
});
test('malformed shape, lists, timestamps, signature and unsupported versions rejected',()=>{
  for (const r of [{...signed(),schema_version:2},{...signed(),extra:true},{...signed(),signature:'abc'},
    {...signed(),dependency_hashes:[H('x'),H('x')]},{...signed(),expires_at:'2026-02-30T00:00:00.000Z'}]) {
    assert.equal(check(r).valid,false);
  }
});
test('signed replay against a new subject or workspace cannot be accepted',()=>{
  assert.equal(check(signed(),{...ctx,subject_hash:H('next')}).reason,'binding_mismatch');
  assert.equal(check(signed(),{...ctx,policy:{...policy,workspace_id:'w2'}}).reason,'policy_mismatch');
});

import { readFileSync } from 'node:fs';
import { validateJsonSchema } from '../src/schema-validator.mjs';
import { createKernel } from '../src/kernel.mjs';
import { MemoryVfs } from '../src/vfs.mjs';
import { MemoryEventStore } from '../src/events.mjs';

test('portable JSON Schema validates structure without treating structure as proof',()=>{
  const schema=JSON.parse(readFileSync(new URL('../schemas/verification-receipt.schema.json',import.meta.url)));
  assert.equal(validateJsonSchema(signed(),schema).valid,true);
  assert.equal(validateJsonSchema({...signed(),signature:'bad'},schema).valid,false);
  assert.equal(validateJsonSchema({...signed(),extra:true},schema).valid,false);
  assert.equal(validateJsonSchema({...signed(),dependency_hashes:[H('d'),H('d')]},schema).valid,false);
  assert.equal(validateJsonSchema(policy,schema.$defs.policy,{rootSchema:schema}).valid,true);
  const {signature,...missing}=signed();
  assert.equal(validateJsonSchema(missing,schema).valid,false);
  assert.equal(validateJsonSchema({...signed(),subject_hash:H('tampered')},schema).valid,true);
  assert.equal(check({...signed(),subject_hash:H('tampered')}).accepted,false);
});
test('kernel checks authorized current host state only, never caller-supplied trust',async()=>{
  const vfs=new MemoryVfs(), eventStore=new MemoryEventStore();
  const principal={id:'fixture',kind:'human',workspaceIds:['w1'],authentication:{provider:'fixture',assurance:'verified'}};
  const request={workspaceId:'w1',subjectPath:'proofs/subject.md',obligationId:'ob1'};
  const now=()=>ctx.now;
  let current=ctx, reads=0, authCalls=0;
  const kernel=createKernel({vfs,eventStore,clock:now,
    authorizeVerification:async scope=>{authCalls++;return scope.subjectPath===request.subjectPath;},
    resolveVerificationContext:async scope=>{
      reads++; assert.equal(scope.obligationId,'ob1'); assert.equal(Object.hasOwn(scope,'receipt'),false);
      return current;
    }
  });
  const r=signed();
  assert.equal((await kernel.verifyReceipt(r,request,{principal})).accepted,true);
  assert.equal((await kernel.verifyReceipt(r,{...request,workspaceId:'w2'},{principal})).reason,'unauthorized');
  assert.equal((await kernel.verifyReceipt(r,request,{principal:{...principal,authentication:{provider:'fixture',assurance:'unverified'}}})).reason,'unauthorized');
  assert.equal((await kernel.verifyReceipt(r,{...request,subjectPath:'../other'},{principal})).reason,'invalid_request');
  assert.equal((await kernel.verifyReceipt(r,{...request,subjectPath:'other/secret.md'},{principal})).reason,'forbidden');
  assert.equal(reads,1); assert.equal(authCalls,2);
  current={...ctx,dependency_hashes:[H('changed')]};
  assert.equal((await kernel.verifyReceipt(r,request,{principal,...ctx})).reason,'binding_mismatch');
  current={...ctx,policy:{...policy,workspace_id:'w2'}};
  assert.equal((await kernel.verifyReceipt(r,request,{principal})).reason,'missing_trusted_context');
  current=null;
  assert.equal((await kernel.verifyReceipt(r,request,{principal})).accepted,false);
  const unsupported=createKernel({vfs,eventStore});
  assert.equal((await unsupported.verifyReceipt(r,request,{principal})).reason,'unsupported_host');
  let files=0, events=0;
  for await(const _ of vfs.list())files++;
  for await(const _ of eventStore.replay({workspaceId:'w1'}))events++;
  assert.equal(files,0); assert.equal(events,0);
});

test('canonical receipt identifiers and digests reject trailing line terminators',()=>{
  for(const r of [{...signed(),workspace_id:body.workspace_id+'\n'},
    {...signed(),subject_hash:body.subject_hash+'\n'},
    {...signed(),verifier_id:body.verifier_id+'\r'}]){
    assert.equal(check(r).reason,'invalid_receipt');
  }
});


test('v2 ML-DSA-87 receipt binds independently pinned PQ key and rejects downgrade',()=>{
  const pq=crypto.generateKeyPairSync('ml-dsa-87');
  const p={...policy,public_key_hash:verificationKeyHash(pq.publicKey)};
  const b={...body,schema_version:2,policy_hash:verificationPolicyHash(p)};
  const c={...ctx,policy:p,publicKey:pq.publicKey,requirePostQuantum:true};
  const r={...b,signature:crypto.sign(null,verificationReceiptBytes(b),pq.privateKey).toString('base64url')};
  assert.equal(check(r,c).accepted,true);
  assert.equal(check(signed(),{...ctx,requirePostQuantum:true}).reason,'post_quantum_required');
  assert.equal(check(r,{...c,publicKey}).accepted,false);
  assert.equal(check({...r,schema_version:1},c).accepted,false);
  assert.equal(check({...r,result:'disproved'},c).accepted,false);
  const schema=JSON.parse(readFileSync(new URL('../schemas/verification-receipt.schema.json',import.meta.url)));
  assert.equal(validateJsonSchema(r,schema).valid,true);
  assert.equal(validateJsonSchema({...r,schema_version:1},schema).valid,false);
});
