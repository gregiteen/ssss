import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeDocument } from '../src/frontmatter.mjs';
import { bytesHash, FileSystemVfs } from '../src/vfs.mjs';
import { verificationRecordPath } from '../src/verification-records.mjs';
import { verificationPolicyHash, verificationKeyHash, verificationReceiptBytes } from '../src/verification-receipt.mjs';
import { createFileVerificationHost, verificationTrustJournalWorkspace } from '../src/verification-host.mjs';
import { JsonlEventStore } from '../src/events.mjs';
import { openActionJournalWitness } from '../src/action-authorization.mjs';
import { createCheckpointWitnessService, createCheckpointWitnessClient } from '../src/checkpoint-witness.mjs';
import { contentHash } from '../src/bundle.mjs';
import { prepareProofBundleGraph } from '../src/proof-carrying-bundle.mjs';

const now='2026-12-12T02:00:00.000Z';
const H=x=>bytesHash(Buffer.from(x));
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
const ledger=crypto.generateKeyPairSync('ed25519');
const policy={workspace_id:'w1',verifier_id:'fixture',verifier_version:'1.0',verifier_config_hash:H('cfg'),
 key_id:'key',public_key_hash:verificationKeyHash(publicKey),evidence_kind:'formal'};
const principal={id:'fixture',kind:'human',workspaceIds:['w1'],capabilities:['*:*'],authentication:{provider:'fixture',assurance:'elevated'}};
const scope={workspaceId:'w1',subjectPath:'artifacts/subject.md',obligationId:'o1'};
const data=(kind,id,fields)=>({type:'vi:'+kind,title:id,description:'Synthetic fixture',timestamp:now,record_id:id,workspace_id:'w1',record_version:1,...fields});
const raw=(name,content)=>serializeDocument({type:'asset',title:name,description:'Fixture',timestamp:now,name,mime_type:'text/plain',encoding:'utf-8'},content);
const signed=b=>({...b,signature:crypto.sign(null,verificationReceiptBytes(b),privateKey).toString('base64url')});
async function setup(t, strict=false, witnessed=false, initialTrust=true){
 const keys=strict?crypto.generateKeyPairSync('ml-dsa-87'):{publicKey,privateKey};
 const eventKeys=strict?crypto.generateKeyPairSync('ml-dsa-87'):ledger;
 const selectedPolicy={...policy,public_key_hash:verificationKeyHash(keys.publicKey)};
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-vi-host-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let readHook=async()=>true, admin=true, history=true, aclRevision=1, aclEpoch='fixture', revisionAllowed=true;
 const opts={root,workspaceId:'w1',clock:()=>now,authorizeMutation:async()=>true,authorizeVerification:async()=>true,
   authorizeRead:scope=>readHook(scope),authorizeTrustAdmin:async()=>admin,authorizeHistory:async()=>history,
   authorizeVerificationRevision:async()=>({allowed:revisionAllowed,epoch:aclEpoch,acl_revision:aclRevision}),
   requirePostQuantum:strict,eventSigning:{keyId:'fixture-ledger',privateKey:eventKeys.privateKey},
   resolveEventKey:(id,workspace)=>id==='fixture-ledger'&&(workspace==='w1'||(witnessed&&workspace===verificationTrustJournalWorkspace('w1')))?eventKeys.publicKey:null};
 let trustFixture;
 if(witnessed){
  const workspaceId=verificationTrustJournalWorkspace('w1');
  const witnessRoot=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-vi-witness-'));
  const signer=crypto.generateKeyPairSync('ml-dsa-87');
  const pin=verificationKeyHash(signer.publicKey);
  const replica=new JsonlEventStore(path.join(witnessRoot,'replica'),{replicaOnly:true});
  const witness=await openActionJournalWitness(path.join(witnessRoot,'witness.sqlite'),{workspaceId,initialize:true});
  t.after(()=>{witness.close();fs.rmSync(witnessRoot,{recursive:true,force:true});});
  let allowed=true;
  const service=createCheckpointWitnessService({workspaceId,replica,witness,resolveKey:opts.resolveEventKey,
   lockPath:path.join(witnessRoot,'witness.lock'),authorize:async()=>allowed,publicKey:signer.publicKey,pin,signBytes:async b=>crypto.sign(null,b,signer.privateKey)});
  const actor={id:'witness-test',kind:'service',workspaceIds:[workspaceId],capabilities:['ssss:witness:read','ssss:witness:advance'],authentication:{provider:'fixture',assurance:'verified'}};
  opts.trustWitness=createCheckpointWitnessClient({workspaceId,publicKey:signer.publicKey,pin,request:r=>service.handle(actor,r)});
  opts.authorizeSnapshot=async()=>({allowed:true,acl_revision:1});
  opts.authorizeHistoricalPolicies=async()=>true;
  trustFixture={workspaceId,replica,witness,setAllowed:v=>allowed=v};
 }
 const host=createFileVerificationHost(opts);
 let seq=0;
 const put=async(ref,content,instance=host)=>{const result=await instance.execute({type:'operation',workspace_id:'w1',path:ref,
    content,idempotency_key:'put-'+(++seq)},{principal});assert.equal(result.success,true,JSON.stringify(result));return {ref,hash:H(content)};};
 const record=async(kind,id,fields)=>put(verificationRecordPath(kind,id),serializeDocument(data(kind,id,fields),''));
 const subject=await put(scope.subjectPath,raw('subject','Fixture subject'));
 const proof=await put('artifacts/proof.md',raw('proof','Synthetic artifact'));
 const dep=await put('artifacts/dependency.md',raw('dep','Dependency v1'));
 const a=await record('assertion','a1',{subject_ref:subject.ref,subject_hash:subject.hash,statement:'Synthetic assertion'});
 const e=await record('evidence','e1',{artifact_ref:proof.ref,artifact_hash:proof.hash,evidence_kind:'formal'});
 const assumption=await record('assumption','a1',{statement:'Synthetic assumption'});
 const d=await record('dependency','d1',{artifact_ref:dep.ref,artifact_hash:dep.hash,dependencies:[]});
 const o=await record('obligation','o1',{assertion_ref:a.ref,assertion_hash:a.hash,evidence_ref:e.ref,evidence_hash:e.hash,
    policy_hash:verificationPolicyHash(selectedPolicy),assumptions:[assumption],dependencies:[d]});
 const state={schema_version:1,workspace_id:'w1',revision:1,policies:[{policy:selectedPolicy,public_key_der:keys.publicKey.export({format:'der',type:'spki'}).toString('hex')}],
  revoked_key_hashes:[],revoked_receipt_hashes:[],resolved_assumption_hashes:[assumption.hash]};
 if(initialTrust)await host.replaceTrustState(state,{principal});
 const body={schema_version:strict?2:1,workspace_id:'w1',subject_hash:subject.hash,assertion_hash:a.hash,evidence_hash:e.hash,evidence_kind:'formal',
   dependency_hashes:[d.hash,o.hash].sort(),assumption_hashes:[assumption.hash],policy_hash:verificationPolicyHash(selectedPolicy),
   verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,verifier_config_hash:policy.verifier_config_hash,key_id:policy.key_id,
   result:'verified',issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'};
 return {root,opts,host,body,trustFixture,receipt:{...body,signature:crypto.sign(null,verificationReceiptBytes(body),keys.privateKey).toString('base64url')},state,put,dep,setRead:f=>{readHook=f;},setAdmin:v=>{admin=v;},setHistory:v=>{history=v;},setAcl:v=>{aclRevision=v;},setAclEpoch:v=>{aclEpoch=v;},setRevisionAllowed:v=>{revisionAllowed=v;}};
}
test('native revision fence rejects participating ABA writes, ACL changes, trust rotation and wrong scopes',async t=>{
 const f=await setup(t,true,true);
 const verify=(expectedRevision,actor=principal,request=scope)=>f.host.verifyReceiptAtRevision(f.receipt,request,{principal:actor,expectedRevision});
 const initial=await verify();
 assert.equal(initial.accepted,true,JSON.stringify(initial));
 assert.match(initial.revision,/^sha256:[0-9a-f]{64}$/);
 assert.equal(initial.trust_provenance,'witnessed');
 assert.equal(initial.data_provenance,'local_signed_chain');
 assert.equal(initial.execution_authorized,false);
 assert.equal((await verify(initial.revision)).revision,initial.revision);
 const original=raw('dep','Dependency v1');
 await f.put(f.dep.ref,raw('dep','changed'));
 await f.put(f.dep.ref,original);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,true);
 assert.equal((await verify(initial.revision)).reason,'revision_changed');
 const fresh=await verify();
 assert.equal(fresh.accepted,true);
 assert.notEqual(fresh.revision,initial.revision);
 f.setAcl(2);
 assert.equal((await verify(fresh.revision)).reason,'revision_changed');
 const acl=await verify();
 f.setAclEpoch('replacement');
 assert.equal((await verify(acl.revision)).reason,'revision_changed');
 const epoch=await verify();
 f.setRevisionAllowed(false);
 assert.equal((await verify(epoch.revision)).valid,false);
 f.setRevisionAllowed(true);
 assert.equal((await verify(epoch.revision,{...principal,id:'other'})).reason,'revision_changed');
 f.setRead(async()=>{f.setAcl(3);return true;});
 assert.equal((await verify(epoch.revision)).reason,'revision_changed');
 f.setRead(async()=>true);
 const beforeRotation=await verify();
 await f.host.replaceTrustState({...f.state,revision:2,revoked_receipt_hashes:[beforeRotation.receipt_hash]},{principal});
 assert.equal((await verify(beforeRotation.revision)).reason,'revision_changed');
 assert.equal((await verify()).reason,'revoked');
 assert.deepEqual((await f.host.readHistory(scope,{principal})).records,[]);
});

test('durable trust and idempotent receipt history survive reopening; verification is read-only',async t=>{
 const f=await setup(t);
 const checked=await f.host.verifyReceipt(f.receipt,scope,{principal});
 assert.equal(checked.accepted,true);
 assert.deepEqual((await f.host.readHistory(scope,{principal})).records,[]);
 const saved=await f.host.recordReceipt(f.receipt,scope,{principal});
 assert.equal(saved.recorded,true,JSON.stringify(saved));
 const reopened=createFileVerificationHost(f.opts);
 const again=await reopened.recordReceipt(Object.fromEntries(Object.entries(f.receipt).reverse()),scope,{principal});
 assert.equal(again.recorded,true);
 assert.equal(again.event_id,saved.event_id);
 const history=await reopened.readHistory(scope,{principal});
 assert.equal(history.chain_integrity,true);assert.ok(history.signatures_verified>0);
 assert.equal(history.records.length,1);
 assert.equal(history.records[0].receipt_hash,saved.receipt_hash);
 assert.equal(Object.hasOwn(history.records[0],'accepted'),false);
 assert.equal((await reopened.verifyReceipt(history.records[0].receipt,scope,{principal})).accepted,true);
 assert.throws(()=>createFileVerificationHost({...f.opts,workspaceId:'foreign'}),/binding mismatch/);
});
test('revocation and changed artifacts invalidate current receipts without rewriting history',async t=>{
 const f=await setup(t);
 const observed=await f.host.recordReceipt(f.receipt,scope,{principal});
 const next={...f.state,revision:2,revoked_receipt_hashes:[observed.receipt_hash]};
 await f.host.replaceTrustState(next,{principal});
 const reopened=createFileVerificationHost(f.opts);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).reason,'revoked');
 await assert.rejects(reopened.replaceTrustState({...f.state,revision:3},{principal}),/rollback forbidden/);
 await assert.rejects(reopened.replaceTrustState(next,{principal}),/revision conflict/);
 assert.equal((await reopened.readHistory(scope,{principal})).records.length,1);
 const negative=await reopened.recordReceipt(signed({...f.body,result:'unknown'}),scope,{principal});
 assert.equal(negative.valid,true);assert.equal(negative.accepted,false);assert.equal(negative.recorded,true);
 await f.put(f.dep.ref,raw('dep','Changed bytes'),reopened);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 assert.equal((await reopened.readHistory(scope,{principal})).records.length,2);
});
test('separate admin, history and path ACLs; reserved history cannot be forged through execute',async t=>{
 const f=await setup(t);
 f.setAdmin(false);
 await assert.rejects(f.host.replaceTrustState({...f.state,revision:2},{principal}),/forbidden/);
 f.setAdmin(true);
 await assert.rejects(f.host.replaceTrustState({...f.state,revision:2},{principal:{...principal,authentication:{provider:'fixture',assurance:'verified'}}}),/Elevated/);
 f.setHistory(false);
 assert.equal((await f.host.recordReceipt(f.receipt,scope,{principal})).recorded,undefined);
 await assert.rejects(f.host.readHistory(scope,{principal}),/forbidden/);
 f.setHistory(true);
 f.setRead(async({path})=>path!==f.dep.ref);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 assert.equal((await f.host.recordReceipt(f.receipt,scope,{principal})).recorded,false);
 await assert.rejects(f.host.execute({type:'event',workspace_id:'w1',path:'verification/HISTORY/fake.json',idempotency_key:'fake',content:'{}'},{principal}),/reserved/);
 await assert.rejects(f.host.execute({type:'event',workspace_id:'w1',path:'ordinary.json',idempotency_key:'vi-history-v1:fake',content:'{}'},{principal}),/reserved/);
});
test('two host instances serialize a mutation with a complete verification snapshot',async t=>{
 const f=await setup(t);
 const second=createFileVerificationHost(f.opts);
 let entered, release;
 const started=new Promise(r=>{entered=r;}), unblocked=new Promise(r=>{release=r;});
 let first=true, finished=false;
 f.setRead(async({path})=>{if(first&&path===f.dep.ref){first=false;entered();await unblocked;}return true;});
 const verification=f.host.verifyReceipt(f.receipt,scope,{principal});
 await started;
 const writer=f.put(f.dep.ref,raw('dep','New dependency'),second).then(()=>{finished=true;});
 try{await new Promise(r=>setTimeout(r,40));assert.equal(finished,false);}
 finally{release();}
 assert.equal((await verification).accepted,true);
 await writer;
 assert.equal((await second.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
});
test('missing trust, wrong pinned key, and invalid events fail closed',async t=>{
 const f=await setup(t);
 const bad={...f.state,revision:2,policies:[{...f.state.policies[0],public_key_der:ledger.publicKey.export({type:'spki',format:'der'}).toString('hex')}]};
 await assert.rejects(f.host.replaceTrustState(bad,{principal}),/pin mismatch/);
 const observed=await f.host.recordReceipt(f.receipt,scope,{principal});
 assert.equal(observed.recorded,true);
 fs.unlinkSync(path.join(f.root,'trust.json'));
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 const log=path.join(f.root,'events','w1.jsonl');
 fs.appendFileSync(log,'{"tampered":true}\n');
 await assert.rejects(createFileVerificationHost(f.opts).readHistory(scope,{principal}),/invalid|chain|event/i);
});

test('key revocation is durable, monotonic, and independent of receipt history',async t=>{
 const f=await setup(t);
 const revoked={...f.state,revision:2,revoked_key_hashes:[policy.public_key_hash]};
 await f.host.replaceTrustState(revoked,{principal});
 const reopened=createFileVerificationHost(f.opts);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).reason,'revoked');
 assert.equal((await reopened.recordReceipt(f.receipt,scope,{principal})).recorded,false);
 await assert.rejects(reopened.replaceTrustState({...f.state,revision:3},{principal}),/rollback forbidden/);
 assert.deepEqual((await reopened.readHistory(scope,{principal})).records,[]);
});

function bundleFixture(){
 const b=JSON.parse(fs.readFileSync(new URL('../conformance/reference-bundle.ucw.json',import.meta.url)));
 b.manifest.name='host-fixture';b.manifest.version='1.0.0';
 b.manifest.export_profile='sale';b.manifest.provisioning=[];b.manifest.parameters=[];
 b.files=['a','b'].map(n=>({path:'rules/'+n+'.md',content:serializeDocument({type:'rule',name:n,title:n,description:'Synthetic',timestamp:now},'Rule text.\n')}));
 b.manifest.file_count=b.files.length;b.manifest.primitive_inventory={rule:2};
 const hash=contentHash(b.files);b.manifest.provenance.content_hash=hash;
 b.manifest.dependencies={primitives:['rule'],extensions:[],migrations:[],integrity:{content_hash:hash,ssss_core_version:b.manifest.ssss_core_version},bundles:[]};
 const raw=Buffer.from(JSON.stringify(b)),evidence=Buffer.from('Synthetic evidence');
 const options={workspaceId:'w1',expectedHashes:{'rules/a.md':null,'rules/b.md':null},requiredTransportVersion:2};
 const g=prepareProofBundleGraph(raw,evidence,options);
 const assertionHash=H('independently chosen import assertion');
 const selected={options,policyHash:verificationPolicyHash(policy),assertionHash,assumptionHashes:[]};
 const receipt=signed({schema_version:1,workspace_id:'w1',subject_hash:g.manifest.bundle_hash,assertion_hash:assertionHash,evidence_hash:g.manifest.evidence_hash,evidence_kind:'formal',dependency_hashes:g.dependency_hashes,assumption_hashes:[],policy_hash:selected.policyHash,verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,verifier_config_hash:policy.verifier_config_hash,key_id:policy.key_id,result:'verified',issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'});
 return {input:{bundleBytes:raw,evidenceBytes:evidence,sidecar:{manifest:g.manifest,receipt}},selected};
}
test('file host imports exact trusted intent with native kernel and durable event chain',async t=>{
 const f=await setup(t),b=bundleFixture();
 const host=createFileVerificationHost({...f.opts,resolveBundleImport:async ({intentId,workspaceId})=>intentId==='install'&&workspaceId==='w1'?b.selected:null});
 assert.equal((await f.host.importBundle(b.input,{intentId:'install',principal})).reason,'unsupported_host');
 assert.equal((await host.importBundle(b.input,{intentId:'other',principal})).accepted,false);
 const result=await host.importBundle(b.input,{intentId:'install',principal});
 assert.equal(result.imported?.ok,true,JSON.stringify(result));assert.equal(result.committed,2);
 for(const n of ['a','b'])assert.ok(fs.existsSync(path.join(f.root,'vault/rules/'+n+'.md')));
 const reopen=createFileVerificationHost({...f.opts,resolveBundleImport:async()=>b.selected});
 assert.equal((await reopen.importBundle(b.input,{intentId:'install',principal})).reason,'target_precondition_mismatch');
 assert.equal((await reopen.readHistory(scope,{principal})).chain_integrity,true);
});
test('file host checks full mutation and read ACLs before import, then revocation',async t=>{
 const f=await setup(t),b=bundleFixture();
 let denied='rules/b.md';
 const host=createFileVerificationHost({...f.opts,resolveBundleImport:async()=>b.selected,authorizeMutation:async({command})=>command.path!==denied});
 const request={intentId:'install',principal};
 assert.equal((await host.importBundle(b.input,request)).reason,'forbidden');
 assert.equal(fs.existsSync(path.join(f.root,'vault/rules')),false);
 denied=null;
 f.setRead(async({path})=>path!=='rules/b.md');
 assert.equal((await host.importBundle(b.input,request)).reason,'target_unavailable');
 assert.equal(fs.existsSync(path.join(f.root,'vault/rules')),false);
 f.setRead(async()=>true);
 await host.replaceTrustState({...f.state,revision:2,revoked_key_hashes:[policy.public_key_hash]},{principal});
 assert.equal((await host.importBundle(b.input,request)).reason,'revoked');
 assert.equal(fs.existsSync(path.join(f.root,'vault/rules')),false);
});
test('file host serializes import against a second instance trust administrator',async t=>{
 const f=await setup(t),b=bundleFixture();
 let enter,release;const entered=new Promise(r=>enter=r),unblocked=new Promise(r=>release=r);
 const host=createFileVerificationHost({...f.opts,resolveBundleImport:async()=>b.selected});
 f.setRead(async({path})=>{if(path==='rules/a.md'){enter();await unblocked;}return true;});
 const importing=host.importBundle(b.input,{intentId:'install',principal});
 // Avoid hanging a fixture if verification fails before reaching the gate.
 await Promise.race([entered,importing.then(r=>{throw Error('Import did not reach target read: '+JSON.stringify(r));})]);
 let finished=false;
 const revoking=f.host.replaceTrustState({...f.state,revision:2,revoked_key_hashes:[policy.public_key_hash]},{principal}).then(()=>finished=true);
 try{await new Promise(r=>setTimeout(r,40));assert.equal(finished,false);}finally{release();}
 const result=await importing;assert.equal(result.imported?.ok,true,JSON.stringify(result));assert.equal(result.committed,2);
 await revoking;assert.equal((await host.importBundle(b.input,{intentId:'install',principal})).reason,'revoked');
});


test('strict file host persists ML-DSA-87 trust and signs its receipt history',async t=>{
 const f=await setup(t,true);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,true);
 assert.equal((await f.host.verifyReceipt({...f.receipt,schema_version:1},scope,{principal})).accepted,false);
 assert.equal((await f.host.recordReceipt(f.receipt,scope,{principal})).recorded,true);
 const reopened=createFileVerificationHost(f.opts);
 const history=await reopened.readHistory(scope,{principal});
 assert.equal(history.chain_integrity,true);
 assert.equal(history.records.length,1);
 assert.equal(history.records[0].receipt.schema_version,2);
});

test('dedicated vault snapshot is explicitly authorized, complete and read-only',async t=>{
 const f=await setup(t);
 assert.equal((await f.host.readSnapshot({principal})).reason,'unsupported_host');
 let revision=1,allowed=true;
 const host=createFileVerificationHost({...f.opts,authorizeSnapshot:async()=>({allowed,acl_revision:revision})});
 assert.equal((await host.readSnapshot({principal:{...principal,workspaceIds:['foreign']}})).reason,'unauthorized');
 const first=await host.readSnapshot({principal});
 assert.equal(first.valid,true,JSON.stringify(first));assert.equal(first.scope,'dedicated_workspace_vault');
 assert.equal(first.entries.length,8);assert.equal(first.trust_revision,1);
 assert.equal(first.deletion_authorized,false);assert.equal(first.execution_authorized,false);
 for(const e of first.entries)assert.equal(bytesHash(e.bytes),e.hash);
 assert.deepEqual(first.entries.map(e=>e.path),first.entries.map(e=>e.path).sort());
 assert.equal((await host.readSnapshot({principal})).snapshot_hash,first.snapshot_hash);
 first.entries[0].bytes.fill(0);
 assert.equal((await host.readSnapshot({principal})).snapshot_hash,first.snapshot_hash);
 assert.deepEqual((await host.readHistory(scope,{principal})).records,[]);
 allowed=false;const denied=await host.readSnapshot({principal});assert.equal(denied.reason,'forbidden');assert.equal(Object.hasOwn(denied,'entries'),false);
 allowed=true;f.setRead(async({path})=>path!==f.dep.ref);
 assert.deepEqual(await host.readSnapshot({principal}),denied);
 f.setRead(async()=>true);
 revision++;
 assert.notEqual((await host.readSnapshot({principal})).snapshot_hash,first.snapshot_hash);
 await f.put(f.dep.ref,raw('dep','new fixture bytes'));
 const changed=await host.readSnapshot({principal});assert.equal(changed.valid,true);assert.notEqual(changed.snapshot_hash,first.snapshot_hash);
 await host.replaceTrustState({...f.state,revision:2},{principal});
 const rotated=await host.readSnapshot({principal});assert.equal(rotated.trust_revision,2);assert.notEqual(rotated.snapshot_hash,changed.snapshot_hash);
});
test('snapshot fails closed on revision drift, oversized and symlink entries',async t=>{
 const f=await setup(t);
 let rev=1;
 const host=createFileVerificationHost({...f.opts,authorizeSnapshot:async()=>({allowed:true,acl_revision:rev})});
 f.setRead(async()=>{rev++;return true;});
 const drift=await host.readSnapshot({principal});assert.equal(drift.reason,'snapshot_changed');assert.equal(Object.hasOwn(drift,'entries'),false);
 f.setRead(async()=>true);
 const target=path.join(f.root,'vault','oversized.md');
 fs.writeFileSync(target,Buffer.alloc(65537));
 assert.equal((await host.readSnapshot({principal})).reason,'inventory_budget');
 fs.unlinkSync(target);
 fs.symlinkSync('artifacts/subject.md',path.join(f.root,'vault','alias.md'));
 const alias=await host.readSnapshot({principal});assert.equal(alias.valid,false);assert.equal(Object.hasOwn(alias,'entries'),false);
});
test('snapshot holds native gate against a participating second-instance writer',async t=>{
 const f=await setup(t),host=createFileVerificationHost({...f.opts,authorizeSnapshot:async()=>({allowed:true,acl_revision:1})});
 let enter,release;const entered=new Promise(r=>enter=r),unblocked=new Promise(r=>release=r);
 let first=true;
 f.setRead(async({action})=>{if(first&&action==='read_verification_snapshot'){first=false;enter();await unblocked;}return true;});
 const reading=host.readSnapshot({principal});
 await Promise.race([entered,reading.then(r=>{throw Error('Snapshot did not reach ACL: '+JSON.stringify(r));})]);
 let finished=false;
 const writer=f.put(f.dep.ref,raw('dep','new bytes'),createFileVerificationHost(f.opts)).then(()=>finished=true);
 try{await new Promise(r=>setTimeout(r,40));assert.equal(finished,false);}finally{release();}
 const result=await reading;assert.equal(result.valid,true);assert.equal(result.entries.find(e=>e.path===f.dep.ref).hash,f.dep.hash);
 await writer;
 assert.notEqual((await host.readSnapshot({principal})).snapshot_hash,result.snapshot_hash);
});

test('strict inventory traversal has bounded metadata enumeration',async t=>{
 const f=await setup(t),vfs=new FileSystemVfs(path.join(f.root,'vault'));
 const paths=[];
 await assert.rejects(async()=>{for await(const e of vfs.inventoryPaths({maxEntries:1}))paths.push(e);},/entry limit/);
 const all=[];
 for await(const e of vfs.inventoryPaths())all.push(e);
 assert.equal(all.length,8);
 assert.ok(all.every(e=>Object.keys(e).sort().join(',')==='path,size'&&e.size>0));
});

test('historical policy preservation migrates legacy state and never restores retired trust',async t=>{
 const f=await setup(t);
 // Reconstruct the old format only inside the isolated fixture.
 fs.writeFileSync(path.join(f.root,'trust.json'),JSON.stringify(f.state));
 let allowed=true;
 const opts={...f.opts,authorizeSnapshot:async()=>({allowed:true,acl_revision:1}),authorizeHistoricalPolicies:async()=>allowed};
 const host=createFileVerificationHost(opts);
 const before=await host.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(before.valid,true);assert.equal(before.historical_policies.length,1);
 const ordinary=await host.readSnapshot({principal});assert.equal(Object.hasOwn(ordinary,'historical_policies'),false);
 const rotated=crypto.generateKeyPairSync('ml-dsa-87');
 const nextPolicy={...policy,key_id:'rotated',public_key_hash:verificationKeyHash(rotated.publicKey)};
 await host.replaceTrustState({...f.state,revision:2,policies:[{policy:nextPolicy,public_key_der:rotated.publicKey.export({type:'spki',format:'der'}).toString('hex')}]},{principal});
 const reopened=createFileVerificationHost(opts);
 const after=await reopened.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(after.valid,true);assert.equal(after.historical_only,true);
 assert.equal(after.historical_policies.length,2);assert.equal(after.trust_revision,2);
 assert.notEqual(after.snapshot_hash,before.snapshot_hash);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 assert.ok(after.historical_policies.some(e=>verificationPolicyHash(e.policy)===verificationPolicyHash(policy)));
 assert.ok(after.historical_policies.some(e=>e.policy.public_key_hash===nextPolicy.public_key_hash));
 await reopened.replaceTrustState({...f.state,revision:3,policies:[]},{principal});
 assert.equal((await reopened.readSnapshot({principal,includeHistoricalPolicies:true})).historical_policies.length,2);
 allowed=false;
 const denied=await reopened.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(denied.reason,'forbidden');assert.equal(Object.hasOwn(denied,'entries'),false);
 assert.equal((await reopened.readSnapshot({principal})).valid,true);
 assert.equal((await f.host.readSnapshot({principal,includeHistoricalPolicies:true})).reason,'unsupported_host');
 allowed=true;
 const stored=JSON.parse(fs.readFileSync(path.join(f.root,'trust.json'),'utf8'));
 stored.historical_policies[0].public_key_der='00';
 fs.writeFileSync(path.join(f.root,'trust.json'),JSON.stringify(stored));
 assert.equal((await reopened.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
});
test('historical snapshot rechecks separate archive authorization under workspace lock',async t=>{
 const f=await setup(t);let calls=0;
 const host=createFileVerificationHost({...f.opts,authorizeSnapshot:async()=>({allowed:true,acl_revision:1}),authorizeHistoricalPolicies:async()=>++calls===1});
 const denied=await host.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(denied.reason,'snapshot_changed');assert.equal(Object.hasOwn(denied,'historical_policies'),false);
});

test('witnessed trust binds policy catalog to a PQ checkpoint; reopen, retirement and rollback fail closed',async t=>{
 const f=await setup(t,true,true),journal=f.trustFixture;
 const first=await f.host.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(first.valid,true,JSON.stringify(first));assert.equal(first.trust_checkpoint.seq,1);
 assert.equal(first.trust_checkpoint.workspace_id,journal.workspaceId);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,true);
 assert.equal(fs.existsSync(path.join(f.root,'trust.json')),false);
 const reopened=createFileVerificationHost(f.opts);
 const a=await reopened.replaceTrustState({...f.state,revision:2,policies:[],revoked_key_hashes:[f.state.policies[0].policy.public_key_hash]},{principal});
 assert.equal(a.trust_checkpoint.seq,2);
 const after=await reopened.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(after.valid,true);assert.equal(after.historical_policies.length,1);
 assert.deepEqual(after.trust_checkpoint,a.trust_checkpoint);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(reopened.replaceTrustState({...f.state,revision:3},{principal}),/rollback forbidden/);
 assert.throws(()=>createFileVerificationHost({...f.opts,trustWitness:undefined}),/binding mismatch/);
 const file=path.join(f.root,'trust-events',journal.workspaceId+'.jsonl');
 const rows=fs.readFileSync(file,'utf8').trimEnd().split('\n');
 fs.writeFileSync(file,rows[0]+'\n');
 assert.equal((await reopened.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 assert.equal((await reopened.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(reopened.replaceTrustState({...f.state,revision:2},{principal}));
});

test('witnessed trust denies unavailable witness and serializes conflicting rotations',async t=>{
 const f=await setup(t,true,true),journal=f.trustFixture;
 const second=createFileVerificationHost(f.opts);
 const candidate={...f.state,revision:2};
 const results=await Promise.allSettled([f.host.replaceTrustState(candidate,{principal}),second.replaceTrustState(candidate,{principal})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(results.filter(x=>x.status==='rejected').length,1);
 assert.equal((await f.host.readSnapshot({principal,includeHistoricalPolicies:true})).trust_checkpoint.seq,2);
 journal.setAllowed(false);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 assert.equal((await f.host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 await assert.rejects(f.host.replaceTrustState({...candidate,revision:3},{principal}));
 journal.setAllowed(true);
 assert.equal((await second.readSnapshot({principal,includeHistoricalPolicies:true})).trust_checkpoint.seq,2);
});

test('witnessed trust rejects a modified record and recovers only from exact acknowledged bytes',async t=>{
 const f=await setup(t,true,true),j=f.trustFixture;
 await f.host.replaceTrustState({...f.state,revision:2},{principal});
 const file=path.join(f.root,'trust-events',j.workspaceId+'.jsonl');
 const original=fs.readFileSync(file,'utf8'),rows=original.trimEnd().split('\n');
 const record=JSON.parse(rows[1]);record.payload.envelope.state.resolved_assumption_hashes=[];
 rows[1]=JSON.stringify(record);
 fs.writeFileSync(file,rows.join('\n')+'\n');
 assert.equal((await f.host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 assert.equal((await f.host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 fs.writeFileSync(file,original);
 const recovered=createFileVerificationHost(f.opts);
 assert.equal((await recovered.readSnapshot({principal,includeHistoricalPolicies:true})).trust_checkpoint.seq,2);
});

test('interrupted witness acknowledgement leaves an unwitnessed suffix that no host adopts',async t=>{
 const f=await setup(t,true,true),w=f.opts.trustWitness;
 const before=await w.read();
 const blocked=createFileVerificationHost({...f.opts,trustWitness:{read:()=>w.read(),advance:async()=>{throw Error('fixture interrupted advance');}}});
 await assert.rejects(blocked.replaceTrustState({...f.state,revision:2},{principal}),/interrupted advance/);
 assert.deepEqual(await w.read(),before);
 assert.equal((await f.host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 assert.equal((await blocked.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(f.host.replaceTrustState({...f.state,revision:2},{principal}),/Unwitnessed trust journal suffix/);
});

test('explicit recovery acknowledges only the exact pending signed transition',async t=>{
 const f=await setup(t,true,true),w=f.opts.trustWitness;
 let allow=false;
 const opts={...f.opts,authorizeTrustRecovery:async({action})=>action==='inspect'||allow};
 const broken=createFileVerificationHost({...opts,trustWitness:{read:()=>w.read(),advance:async()=>{throw Error('interrupted');}}});
 await assert.rejects(broken.replaceTrustState({...f.state,revision:2,policies:[]},{principal}),/interrupted/);
 const host=createFileVerificationHost(opts);
 assert.equal((await host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
 const p=await host.trustRecoveryPlan({principal});
 assert.equal(p.status,'pending_acknowledgement');assert.equal(p.plan.trust_revision,2);
 assert.equal(p.plan.previous.seq,1);assert.equal(p.plan.next.seq,2);
 await assert.rejects(host.reconcileTrustCommit(p.plan,{principal}),/forbidden/);
 allow=true;
 await assert.rejects(host.reconcileTrustCommit({...p.plan,event_id:'wrong'},{principal}),/conflict/);
 await assert.rejects(host.reconcileTrustCommit(p.plan,{principal:{...principal,workspaceIds:['foreign']}}),/administrator/);
 assert.deepEqual(await w.read(),p.plan.previous);
 const result=await host.reconcileTrustCommit(p.plan,{principal});
 assert.equal(result.status,'reconciled');assert.deepEqual(result.trust_checkpoint,p.plan.next);
 assert.equal((await host.trustRecoveryPlan({principal})).status,'consistent');
 assert.equal((await host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,true);
 assert.equal((await host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(host.reconcileTrustCommit(p.plan,{principal}),/conflict/);
});

test('recovery refuses truncated or modified history and unsupported authority',async t=>{
 const f=await setup(t,true,true);
 await assert.rejects(f.host.trustRecoveryPlan({principal}),/unsupported/);
 const h=createFileVerificationHost({...f.opts,authorizeTrustRecovery:async()=>true});
 await h.replaceTrustState({...f.state,revision:2},{principal});
 const file=path.join(f.root,'trust-events',f.trustFixture.workspaceId+'.jsonl'),original=fs.readFileSync(file,'utf8');
 const rows=original.trimEnd().split('\n');
 fs.writeFileSync(file,rows[0]+'\n');
 await assert.rejects(h.trustRecoveryPlan({principal}),/checkpoint mismatch/);
 fs.writeFileSync(file,original);
 assert.equal((await h.trustRecoveryPlan({principal})).status,'consistent');
});

test('missing acknowledged suffix restored only from exact signed witness replica and elevated approval',async t=>{
 const f=await setup(t,true,true),j=f.trustFixture;
 await f.host.replaceTrustState({...f.state,revision:2,policies:[],revoked_key_hashes:[f.state.policies[0].policy.public_key_hash]},{principal});
 await f.host.replaceTrustState({...f.state,revision:3,policies:[],revoked_key_hashes:[f.state.policies[0].policy.public_key_hash]},{principal});
 const file=path.join(f.root,'trust-events',j.workspaceId+'.jsonl'),original=fs.readFileSync(file,'utf8');
 const rows=original.trimEnd().split('\n');
 fs.writeFileSync(file,rows[0]+'\n');
 let approved=false;
 const host=createFileVerificationHost({...f.opts,authorizeTrustRecovery:async({action})=>action==='inspect'||(action==='restore'&&approved)});
 const p=await host.trustRestorePlan({principal});
 assert.equal(p.status,'missing_acknowledged_records');assert.equal(p.plan.after.seq,1);assert.equal(p.plan.end.seq,3);assert.equal(p.plan.missing,2);
 const events=[];for await(const {event} of j.replica.replay({workspaceId:j.workspaceId}))if(event.seq>1)events.push(event);
 const batch={workspace_id:j.workspaceId,after:p.plan.after,end:p.plan.end,events};
 await assert.rejects(host.restoreTrustJournal(batch,{principal}),/forbidden/);
 approved=true;
 await assert.rejects(host.restoreTrustJournal(batch,{principal:{...principal,workspaceIds:['foreign']}}),/administrator/);
 await assert.rejects(host.restoreTrustJournal({...batch,events:events.slice(0,1)},{principal}));
 await assert.rejects(host.restoreTrustJournal({...batch,end:{...batch.end,hash:'a'.repeat(64)}},{principal}),/exact witnessed/);
 const tampered=structuredClone(batch);tampered.events[0].payload.envelope.state.revoked_key_hashes=[];
 await assert.rejects(host.restoreTrustJournal(tampered,{principal}));
 assert.equal(fs.readFileSync(file,'utf8'),rows[0]+'\n');
 const result=await host.restoreTrustJournal(batch,{principal});
 assert.equal(result.status,'restored');assert.equal(result.appended,2);assert.equal(result.revision,3);
 assert.deepEqual(result.trust_checkpoint,p.plan.end);
 assert.equal(fs.readFileSync(file,'utf8'),original);
 assert.equal((await host.trustRestorePlan({principal})).status,'consistent');
 assert.equal((await host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,true);
 assert.equal((await host.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(host.restoreTrustJournal(batch,{principal}),/prefix/);
 await host.replaceTrustState({...f.state,revision:4,policies:[],revoked_key_hashes:[f.state.policies[0].policy.public_key_hash]},{principal});
 assert.equal((await host.trustRestorePlan({principal})).checkpoint.seq,4);
});

test('restoration never overwrites corrupt local bytes or accepts an unwitnessed suffix',async t=>{
 const f=await setup(t,true,true),j=f.trustFixture,host=createFileVerificationHost({...f.opts,authorizeTrustRecovery:async()=>true});
 const file=path.join(f.root,'trust-events',j.workspaceId+'.jsonl'),original=fs.readFileSync(file,'utf8');
 const event=JSON.parse(original);event.payload.envelope.state.resolved_assumption_hashes=[];
 fs.writeFileSync(file,JSON.stringify(event)+'\n');
 const corrupted=fs.readFileSync(file,'utf8');
 await assert.rejects(host.trustRestorePlan({principal}),/Invalid local recovery prefix/);
 const events=[];for await(const {event} of j.replica.replay({workspaceId:j.workspaceId}))events.push(event);
 const batch={workspace_id:j.workspaceId,after:null,end:await f.opts.trustWitness.read(),events};
 await assert.rejects(host.restoreTrustJournal(batch,{principal}),/prefix/);
 assert.equal(fs.readFileSync(file,'utf8'),corrupted);
 fs.writeFileSync(file,original);
 const w=f.opts.trustWitness,broken=createFileVerificationHost({...f.opts,trustWitness:{read:()=>w.read(),advance:async()=>{throw Error('fixture interrupted');}}});
 await assert.rejects(broken.replaceTrustState({...f.state,revision:2},{principal}),/interrupted/);
 await assert.rejects(host.trustRestorePlan({principal}),/not a missing suffix/);
 await assert.rejects(host.restoreTrustJournal(batch,{principal}),/prefix/);
 assert.equal((await host.readSnapshot({principal,includeHistoricalPolicies:true})).valid,false);
});

test('explicit legacy baseline migration preserves retired policies and original revision without retroactive witnessing',async t=>{
 const f=await setup(t,true);
 const state={...f.state,revision:2,policies:[],revoked_key_hashes:[f.state.policies[0].policy.public_key_hash]};
 await f.host.replaceTrustState(state,{principal});
 const old=fs.readFileSync(path.join(f.root,'trust.json'));
 const source=createFileVerificationHost({...f.opts,authorizeTrustMigration:async({action})=>action==='export'});
 const baseline=await source.exportTrustMigration({principal});
 assert.equal(baseline.envelope.state.revision,2);assert.equal(baseline.envelope.historical_policies.length,1);
 assert.equal(baseline.origin,'legacy_unwitnessed_baseline');
 const target=await setup(t,true,true,false);
 let approved=false;
 const targetHost=createFileVerificationHost({...target.opts,authorizeTrustMigration:async({action,source_hash})=>approved&&action==='import'&&source_hash===baseline.source_hash});
 await assert.rejects(targetHost.importTrustMigration(baseline,{principal,expectedSourceHash:baseline.source_hash}),/forbidden/);
 approved=true;
 await assert.rejects(targetHost.importTrustMigration(baseline,{principal,expectedSourceHash:H('wrong')}),/Invalid legacy/);
 const changed=structuredClone(baseline);changed.envelope.state.revoked_key_hashes=[];
 await assert.rejects(targetHost.importTrustMigration(changed,{principal,expectedSourceHash:baseline.source_hash}),/digest mismatch/);
 const result=await targetHost.importTrustMigration(baseline,{principal,expectedSourceHash:baseline.source_hash});
 assert.equal(result.revision,2);assert.equal(result.trust_checkpoint.seq,1);
 assert.deepEqual(result.trust_origin,{kind:'legacy_unwitnessed_baseline',source_revision:2,source_hash:baseline.source_hash});
 const snapshot=await targetHost.readSnapshot({principal,includeHistoricalPolicies:true});
 assert.equal(snapshot.valid,true);assert.equal(snapshot.trust_revision,2);assert.equal(snapshot.historical_policies.length,1);
 assert.deepEqual(snapshot.trust_origin,result.trust_origin);
 assert.equal((await targetHost.verifyReceipt(f.receipt,scope,{principal})).accepted,false);
 await assert.rejects(targetHost.importTrustMigration(baseline,{principal,expectedSourceHash:baseline.source_hash}),/empty witnessed journal/);
 await assert.rejects(targetHost.replaceTrustState({...state,revision:3,revoked_key_hashes:[]},{principal}),/rollback forbidden/);
 const next=await targetHost.replaceTrustState({...state,revision:3},{principal});
 assert.equal(next.trust_checkpoint.seq,2);assert.equal(next.revision,3);
 const reopened=createFileVerificationHost(target.opts);
 assert.deepEqual((await reopened.readSnapshot({principal,includeHistoricalPolicies:true})).trust_origin,result.trust_origin);
 assert.deepEqual(fs.readFileSync(path.join(f.root,'trust.json')),old);
});

test('witnessed trust cannot silently migrate an existing unanchored root',async t=>{
 const f=await setup(t,true);
 assert.throws(()=>createFileVerificationHost({...f.opts,trustWitness:{read:async()=>null,advance:async()=>true}}),/binding mismatch/);
});


