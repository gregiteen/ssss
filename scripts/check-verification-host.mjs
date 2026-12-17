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
import { createFileVerificationHost } from '../src/verification-host.mjs';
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
async function setup(t, strict=false){
 const keys=strict?crypto.generateKeyPairSync('ml-dsa-87'):{publicKey,privateKey};
 const eventKeys=strict?crypto.generateKeyPairSync('ml-dsa-87'):ledger;
 const selectedPolicy={...policy,public_key_hash:verificationKeyHash(keys.publicKey)};
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-vi-host-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let readHook=async()=>true, admin=true, history=true;
 const opts={root,workspaceId:'w1',clock:()=>now,authorizeMutation:async()=>true,authorizeVerification:async()=>true,
   authorizeRead:scope=>readHook(scope),authorizeTrustAdmin:async()=>admin,authorizeHistory:async()=>history,
   requirePostQuantum:strict,eventSigning:{keyId:'fixture-ledger',privateKey:eventKeys.privateKey},
   resolveEventKey:(id,workspace)=>id==='fixture-ledger'&&workspace==='w1'?eventKeys.publicKey:null};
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
 await host.replaceTrustState(state,{principal});
 const body={schema_version:strict?2:1,workspace_id:'w1',subject_hash:subject.hash,assertion_hash:a.hash,evidence_hash:e.hash,evidence_kind:'formal',
   dependency_hashes:[d.hash,o.hash].sort(),assumption_hashes:[assumption.hash],policy_hash:verificationPolicyHash(selectedPolicy),
   verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,verifier_config_hash:policy.verifier_config_hash,key_id:policy.key_id,
   result:'verified',issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'};
 return {root,opts,host,body,receipt:{...body,signature:crypto.sign(null,verificationReceiptBytes(body),keys.privateKey).toString('base64url')},state,put,dep,setRead:f=>{readHook=f;},setAdmin:v=>{admin=v;},setHistory:v=>{history=v;}};
}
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
