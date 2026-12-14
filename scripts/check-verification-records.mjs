import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createKernel } from '../src/kernel.mjs';
import { MemoryVfs, bytesHash } from '../src/vfs.mjs';
import { MemoryEventStore } from '../src/events.mjs';
import { createValidator } from '../src/validator.mjs';
import { validateRegistryAgainstSchema } from '../src/schema-validator.mjs';
import { serializeDocument } from '../src/frontmatter.mjs';
import { verificationPolicyHash, verificationKeyHash, verificationReceiptBytes } from '../src/verification-receipt.mjs';
import { createVerificationValidator, verificationRecordPath, createVerificationContextResolver } from '../src/verification-records.mjs';

const H=x=>bytesHash(Buffer.from(x));
const now='2026-12-12T02:00:00.000Z';
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
const policy={workspace_id:'w1',verifier_id:'fixture',verifier_version:'1.0',verifier_config_hash:H('cfg'),
 key_id:'key',public_key_hash:verificationKeyHash(publicKey),evidence_kind:'formal'};
const principal={id:'fixture',kind:'human',workspaceIds:['w1'],capabilities:['*:*'],authentication:{provider:'fixture',assurance:'verified'}};
const scope={workspaceId:'w1',subjectPath:'artifacts/subject.md',obligationId:'o1'};
const data=(kind,id,fields)=>({type:'vi:'+kind,title:id,description:'Synthetic fixture',timestamp:now,record_id:id,workspace_id:'w1',record_version:1,...fields});
const pathFor=verificationRecordPath;
const pin=(ref,content)=>({ref,hash:H(content)});
const sortPins=p=>p.sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:0);
const rawAsset=(name,content)=>serializeDocument({type:'asset',title:name,description:'Fixture',timestamp:now,name,mime_type:'text/plain',encoding:'utf-8'},content);
async function setup(){
  const vfs=new MemoryVfs(), eventStore=new MemoryEventStore();
  const denied=new Set();
  let snapshotTrust=null, auth=true, seq=0;
  const resolver=createVerificationContextResolver({withSnapshot:async (request,fn)=>{
    // Immutable copy of one in-memory fixture revision, not production storage.
    const map=new Map();
    for await(const entry of vfs.list())map.set(entry.path,(await vfs.read(entry.path)).bytes);
    const trust=snapshotTrust;
    return fn({readAuthorized:async path=>denied.has(path)?null:map.get(path),
      resolveTrust:async()=>trust});
  }});
  const validator=createVerificationValidator();
  const kernel=createKernel({vfs,eventStore,validator,clock:()=>now,
    authorizeVerification:async()=>auth,resolveVerificationContext:resolver});
  async function put(path,content){
    const before=await vfs.read(path);
    return kernel.execute({type:'operation',workspace_id:'w1',path,content,
      expected_before_hash:before?.hash??null,idempotency_key:'fixture-'+(++seq)},{principal});
  }
  async function write(path,content){const out=await put(path,content);assert.equal(out.success,true,JSON.stringify(out));return content;}
  async function writeRecord(kind,id,fields){const ref=pathFor(kind,id), content=serializeDocument(data(kind,id,fields),'');await write(ref,content);return pin(ref,content);}
  const subject=await write(scope.subjectPath,rawAsset('subject','A subject.'));
  const proofPath='artifacts/proof.md';
  const proof=await write(proofPath,rawAsset('proof','Synthetic proof bytes; not a real proof.'));
  const leafPath='artifacts/leaf.md';
  const leaf=await write(leafPath,rawAsset('leaf','Dependency revision 1.'));
  const otherPath='artifacts/other.md';
  const other=await write(otherPath,rawAsset('other','Dependency revision 1.'));
  const assertion=await writeRecord('assertion','a1',{subject_ref:scope.subjectPath,subject_hash:H(subject),statement:'Fixture assertion'});
  const assumption=await writeRecord('assumption','a1',{statement:'Fixture assumption'});
  const evidence=await writeRecord('evidence','e1',{artifact_ref:proofPath,artifact_hash:H(proof),evidence_kind:'formal'});
  const child=await writeRecord('dependency','leaf',{artifact_ref:leafPath,artifact_hash:H(leaf),dependencies:[]});
  const parent=await writeRecord('dependency','parent',{artifact_ref:otherPath,artifact_hash:H(other),dependencies:[child]});
  const obligationFields={assertion_ref:assertion.ref,assertion_hash:assertion.hash,evidence_ref:evidence.ref,evidence_hash:evidence.hash,
    policy_hash:verificationPolicyHash(policy),assumptions:[assumption],dependencies:sortPins([parent,child])};
  const obligation=await writeRecord('obligation','o1',obligationFields);
  const trust={policy,publicKey,key_revoked:false,revoked_receipt_hashes:[],resolved_assumption_hashes:[assumption.hash]};
  snapshotTrust=trust;
  const ctx=await resolver({...scope,principal});
  const body={schema_version:1,workspace_id:'w1',subject_hash:ctx.subject_hash,assertion_hash:ctx.assertion_hash,
    evidence_hash:ctx.evidence_hash,evidence_kind:'formal',dependency_hashes:ctx.dependency_hashes,assumption_hashes:ctx.assumption_hashes,
    policy_hash:verificationPolicyHash(policy),verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,
    verifier_config_hash:policy.verifier_config_hash,key_id:policy.key_id,result:'verified',
    issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'};
  const receipt={...body,signature:crypto.sign(null,verificationReceiptBytes(body),privateKey).toString('base64url')};
  return {vfs,eventStore,kernel,validator,put,write,writeRecord,resolver,receipt,ctx,trust,assertion,assumption,evidence,child,parent,obligation,
    obligationFields,leafPath,proofPath,otherPath,denied,setTrust:t=>{snapshotTrust=t;},denyAuth:()=>{auth=false;},
    verify:(r=receipt,request=scope)=>kernel.verifyReceipt(r,request,{principal})};
}
test('opt-in extension validates and legacy registry remains unchanged',()=>{
 const ext=JSON.parse(readFileSync(new URL('../registry/experimental/verification.json',import.meta.url)));
 assert.equal(validateRegistryAgainstSchema(ext).valid,true);
 assert.equal(createValidator().resolve('vi:assertion'),null);
 const v=createVerificationValidator();
 for(const kind of ['assertion','assumption','evidence','dependency','obligation'])assert.equal(v.resolve('vi:'+kind).portability,'tenant_private');
 assert.equal(v.validateData(data('assumption','a',{statement:'x',verified:true})).valid,false);
 assert.equal(v.validateData(data('assumption','a',{statement:'x',record_version:2})).valid,false);
 assert.equal(v.validateData(data('dependency','d',{artifact_ref:'../private',artifact_hash:H('x'),dependencies:[]})).valid,false);
 assert.throws(()=>pathFor('dependency','../x'));
});
test('native kernel creates all record kinds, pins current context and verifies without writes',async()=>{
 const f=await setup();
 assert.deepEqual(f.ctx.dependency_hashes,[f.obligation.hash,f.parent.hash,f.child.hash].sort());
 const before=[];for await(const e of f.eventStore.replay({workspaceId:'w1'}))before.push(e);
 assert.equal((await f.verify()).accepted,true);
 const after=[];for await(const e of f.eventStore.replay({workspaceId:'w1'}))after.push(e);
 assert.equal(after.length,before.length);
 assert.equal((await f.verify(f.receipt,{...scope,subjectPath:f.otherPath})).accepted,false);
});
test('stale nested artifact, subject and evidence each invalidate the original receipt',async()=>{
 for(const name of ['leafPath','proofPath','subjectPath']){
  const f=await setup(), target=name==='subjectPath'?scope.subjectPath:f[name];
  await f.write(target,rawAsset('changed','Changed bytes'));
  assert.equal((await f.verify()).accepted,false,name);
 }
});
test('changed or deleted records, revoked trust, and unresolved assumptions fail closed',async()=>{
 const f=await setup();
 f.setTrust({...f.trust,resolved_assumption_hashes:[]});
 assert.equal((await f.verify()).reason,'unresolved_assumptions');
 f.setTrust({...f.trust,key_revoked:true});
 assert.equal((await f.verify()).reason,'revoked');
 f.setTrust(f.trust);
 await f.writeRecord('assumption','a1',{statement:'Changed assumption'});
 assert.equal((await f.verify()).accepted,false);
 const g=await setup();
 const result=await g.kernel.execute({type:'delete',workspace_id:'w1',path:g.child.ref,expected_before_hash:g.child.hash,idempotency_key:'delete-child'},{principal});
 assert.equal(result.success,true);
 assert.equal((await g.verify()).accepted,false);
});
test('authorization is checked for every reference including nested artifacts',async()=>{
 const f=await setup();
 f.denied.add(f.leafPath);
 assert.equal((await f.verify()).accepted,false);
 f.denied.clear();
 assert.equal((await f.verify()).accepted,true);
 f.denyAuth();
 assert.equal((await f.verify()).reason,'forbidden');
});
test('registry rejects bad obligation pins and malformed dependency arrays',async()=>{
 const f=await setup();
 for(const fields of [
   {...f.obligationFields,assertion_hash:H('wrong')},
   {...f.obligationFields,assumptions:[f.assumption,f.assumption]},
   {...f.obligationFields,dependencies:[{ref:f.evidence.ref,hash:f.evidence.hash}]},
   {...f.obligationFields,dependencies:[{ref:f.child.ref,hash:'bad'}]}
 ]){
   const content=serializeDocument(data('obligation','o1',fields),'');
   assert.equal((await f.put(f.obligation.ref,content)).success,false);
 }
 assert.equal((await f.verify()).accepted,true);
});
test('changing obligation revision invalidates even if remaining context is unchanged',async()=>{
 const f=await setup();
 const updated={...data('obligation','o1',f.obligationFields),description:'New obligation revision'};
 await f.write(f.obligation.ref,serializeDocument(updated,''));
 assert.equal((await f.verify()).reason,'binding_mismatch');
});

test('foreign workspace, wrong identity, stale edge and cyclic dependency cannot pass',async()=>{
 const f=await setup();
 for(const patch of [{workspace_id:'w2'},{record_id:'different'}]){
  const content=serializeDocument({...data('obligation','o1',f.obligationFields),...patch},'');
  await f.write(f.obligation.ref,content);
  assert.equal((await f.verify()).accepted,false);
 }
 const g=await setup();
 const cyclic=await g.writeRecord('dependency','cycle',{artifact_ref:g.leafPath,artifact_hash:(await g.vfs.read(g.leafPath)).hash,
   dependencies:[{ref:pathFor('dependency','cycle'),hash:H('synthetic cycle edge')}]});
 await g.writeRecord('obligation','o1',{...g.obligationFields,dependencies:[cyclic]});
 assert.equal((await g.verify()).accepted,false);
 const h=await setup();
 // A node reached twice must still satisfy the second incoming pin.
 await h.writeRecord('obligation','o1',{...h.obligationFields,dependencies:sortPins([h.parent,{...h.child,hash:H('stale edge')}])});
 assert.equal((await h.verify()).accepted,false);
});
test('snapshot availability and independent policy changes fail closed',async()=>{
 assert.throws(()=>createVerificationContextResolver(),/snapshot provider required/);
 const f=await setup();
 f.setTrust(null);
 assert.equal((await f.verify()).accepted,false);
 f.setTrust({...f.trust,policy:{...policy,verifier_version:'2.0'}});
 assert.equal((await f.verify()).accepted,false);
});
