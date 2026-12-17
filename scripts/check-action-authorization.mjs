import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {actionIntentHash,actionGrantBytes,actionApprovalBytes,verifyActionAuthorization,createReferenceActionBroker} from '../src/action-authorization.mjs';
import {verificationKeyHash} from '../src/verification-receipt.mjs';
const H=x=>'sha256:'+crypto.createHash('sha256').update(x).digest('hex');
const key=crypto.generateKeyPairSync('ml-dsa-87'),review=crypto.generateKeyPairSync('ml-dsa-87');
const trust=(k,id)=>({issuer_id:id,key_id:id+'-key',public_key_hash:verificationKeyHash(k.publicKey),publicKey:k.publicKey});
const issuer=trust(key,'policy'),approver=trust(review,'review');
const scope={principal_id:'agent',principal_kind:'agent',workspace_id:'demo',tool_id:'fixture',target_id:'record',policy_hash:H('policy'),tool_hash:H('tool'),effect:'local_atomic',impact:'normal'};
const intent=(patch={})=>({schema_version:1,...scope,args_hash:H('args'),before_hash:H('before'),after_hash:H('after'),...patch});
const grant=(i,nonce='nonce',patch={})=>{const b={schema_version:1,intent_hash:actionIntentHash(i),nonce,issuer_id:issuer.issuer_id,key_id:issuer.key_id,issued_at:100,expires_at:200,...patch};return {...b,signature:crypto.sign(null,actionGrantBytes(b),key.privateKey).toString('base64url')};};
const ctx=i=>({intent:i,now:150,issuer,approver,halted:false,revoked_nonces:[],revoked_key_ids:[]});
const approval=g=>{const {signature,...b}=g;const h=H(Buffer.concat([actionGrantBytes(b),Buffer.from(signature,'base64url')]));const a={schema_version:1,grant_hash:h,issuer_id:approver.issuer_id,key_id:approver.key_id,issued_at:100,expires_at:180};return {...a,signature:crypto.sign(null,actionApprovalBytes(a),review.privateKey).toString('base64url')};};
const broker=(s=scope,clock=()=>150)=>createReferenceActionBroker({scope:s,initialStateHash:H('before'),issuer,approver,clock});
test('action binding rejects every independently changed field',()=>{const i=intent(),g=grant(i);assert.equal(verifyActionAuthorization(g,null,ctx(i)).allowed,true);for(const [field,value] of Object.entries({principal_id:'other',principal_kind:'human',workspace_id:'other',tool_id:'other',target_id:'other',args_hash:H('other'),before_hash:H('other'),after_hash:H('other'),policy_hash:H('other'),tool_hash:H('other'),effect:'external_non_atomic',impact:'high'}))assert.equal(verifyActionAuthorization(g,null,ctx({...i,[field]:value})).allowed,false,field);});
test('grant validity, canonical input, clock, key pin and revocation fail closed',()=>{const i=intent(),g=grant(i);for(const c of [{...ctx(i),now:99},{...ctx(i),now:200},{...ctx(i),halted:true},{...ctx(i),revoked_nonces:[g.nonce]},{...ctx(i),revoked_key_ids:[g.key_id]},{...ctx(i),issuer:{...issuer,public_key_hash:H('wrong')}},{...ctx(i),issuer:{...issuer,publicKey:crypto.generateKeyPairSync('ed25519').publicKey}},{...ctx(i),revoked_nonces:null}])assert.equal(verifyActionAuthorization(g,null,c).allowed,false);for(const bad of [{...g,signature:g.signature.slice(1)},{...g,nonce:'different'},{...g,extra:true},{...g,signature:g.signature.slice(0,-1)+'!'}])assert.equal(verifyActionAuthorization(bad,null,ctx(i)).allowed,false);});
test('high impact requires distinct authority and exact grant approval',()=>{const i=intent({impact:'high'}),g=grant(i),a=approval(g);assert.equal(verifyActionAuthorization(g,null,ctx(i)).allowed,false);assert.equal(verifyActionAuthorization(g,a,ctx(i)).allowed,true);assert.equal(verifyActionAuthorization(g,a,{...ctx(i),approver:issuer}).allowed,false);assert.equal(verifyActionAuthorization(grant(i,'different'),a,ctx(i)).allowed,false);assert.equal(verifyActionAuthorization(g,a,{...ctx(i),now:180}).allowed,false);assert.equal(verifyActionAuthorization(g,a,{...ctx(i),revoked_key_ids:[a.key_id]}).allowed,false);});
test('reference CAS consumes one nonce; stale state and replay never change state',async()=>{const b=broker(),i=intent(),g=grant(i);const results=await Promise.all(Array.from({length:20},()=>Promise.resolve().then(()=>b.commit({intent:i,grant:g}))));assert.equal(results.filter(r=>r.committed).length,1);assert.equal(b.state().consumed,1);assert.equal(b.commit({intent:i,grant:grant(i,'new')}).reason,'stale_state');assert.equal(b.state().state_hash,H('after'));});
test('halt, scope and revocation deny before any change',()=>{const b=broker(),i=intent(),g=grant(i);b.revokeNonce(g.nonce);assert.equal(b.commit({intent:i,grant:g}).reason,'revoked');const wrong=intent({target_id:'wrong'});assert.equal(b.commit({intent:wrong,grant:grant(wrong)}).reason,'scope_mismatch');b.halt();assert.equal(b.commit({intent:i,grant:grant(i,'new')}).reason,'halted');assert.equal(b.state().consumed,0);assert.equal(b.state().state_hash,H('before'));});
test('external effect is never claimed as atomic success',()=>{const s={...scope,effect:'external_non_atomic'},i=intent(s),b=broker(s);assert.equal(b.commit({intent:i,grant:grant(i)}).reason,'unsupported_external_effect');assert.equal(b.state().consumed,0);});

test('trusted clock failure and rollback cannot revalidate an expired grant',()=>{let now=200;const b=broker(scope,()=>now),i=intent(),g=grant(i);assert.equal(b.commit({intent:i,grant:g}).committed,false);now=150;assert.equal(b.commit({intent:i,grant:g}).reason,'clock_invalid_or_rollback');assert.equal(b.state().consumed,0);const offline=broker(scope,()=>{throw Error('clock');});assert.equal(offline.commit({intent:i,grant:g}).reason,'clock_unavailable');});
test('high impact reference commit requires independent approval before consuming nonce',()=>{const s={...scope,impact:'high'},i=intent(s),g=grant(i),b=broker(s);assert.equal(b.commit({intent:i,grant:g}).committed,false);assert.equal(b.state().consumed,0);assert.equal(b.commit({intent:i,grant:g,approval:approval(g)}).committed,true);assert.equal(b.state().consumed,1);});

test('authorization wire inputs reject proxies without executing their traps',()=>{
  const i=intent(),g=grant(i),b=broker();
  let traps=0;
  const wrapped=value=>new Proxy(value,{getPrototypeOf(target){traps++;return Reflect.getPrototypeOf(target);},get(target,key,receiver){traps++;return Reflect.get(target,key,receiver);}});
  assert.throws(()=>actionIntentHash(wrapped(i)),/Invalid action intent/);
  assert.equal(verifyActionAuthorization(wrapped(g),null,ctx(i)).allowed,false);
  assert.equal(b.commit({intent:wrapped(i),grant:g}).committed,false);
  assert.equal(b.commit({intent:i,grant:wrapped(g)}).committed,false);
  const hi=intent({impact:'high'}),hg=grant(hi),ha=approval(hg);
  assert.equal(verifyActionAuthorization(hg,wrapped(ha),ctx(hi)).allowed,false);
  assert.equal(traps,0);
  assert.equal(b.state().consumed,0);
  assert.equal(b.state().state_hash,H('before'));
});


test('commit envelope must be inert and malformed envelopes deny rather than throw',()=>{
 const b=broker(),i=intent(),g=grant(i);let invoked=0;
 const getter={get intent(){invoked++;return i;},grant:g};
 const proxy=new Proxy({intent:i,grant:g},{get(t,k,r){invoked++;return Reflect.get(t,k,r);}});
 for(const input of [getter,proxy,null,[],{intent:i,grant:g,extra:true},Object.create({intent:i,grant:g})])assert.equal(b.commit(input).committed,false);
 assert.equal(invoked,0);assert.equal(b.state().consumed,0);
 assert.equal(b.commit({intent:i,grant:g}).committed,true);
});


import { createJournalActionBroker } from '../src/action-authorization.mjs';
import { JsonlEventStore } from '../src/events.mjs';
import { sameReplicaCheckpoint } from '../src/event-chain.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
function journalFixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-action-journal-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const signing=crypto.generateKeyPairSync('ml-dsa-87');
 let pin=null,fail=false;
 const witness={read:async()=>pin,advance:async(old,next)=>{if(fail||!sameReplicaCheckpoint(old,pin))return false;pin=next;return true;}};
 const make=(overrides={})=>createJournalActionBroker({scope,initialStateHash:H('before'),issuer,approver,clock:()=>150,
  control:()=>({halted:false,revoked_nonces:[],revoked_key_ids:[]}),
  store:new JsonlEventStore(path.join(root,'events'),{signing:{keyId:'journal',privateKey:signing.privateKey},requirePostQuantum:true}),
  lockPath:path.join(root,'broker.lock'),witness,journalWorkspace:'actions',
  resolveKey:(id)=>id==='journal'?signing.publicKey:null,...overrides});
 return {make,witness,fail:()=>{fail=true;},root,signing};
}
test('signed journal serializes concurrent instances and persists replay denial across reopen',async t=>{
 const j=journalFixture(t),i=intent({after_hash:H('before')}),g=grant(i);
 const results=await Promise.all([j.make().commit({intent:i,grant:g}),j.make().commit({intent:i,grant:g})]);
 assert.equal(results.filter(r=>r.committed).length,1,JSON.stringify(results));
 assert.equal((await j.make().commit({intent:i,grant:g})).reason,'replayed_grant');
 assert.equal((await j.witness.read()).seq,1);
});
test('unacknowledged signed suffix denies subsequent commits instead of silently adopting it',async t=>{
 const j=journalFixture(t),i=intent(),g=grant(i);j.fail();
 assert.equal((await j.make().commit({intent:i,grant:g})).outcome_unknown,true);
 assert.equal((await j.make().commit({intent:i,grant:g})).reason,'journal_unavailable');
 assert.equal(await j.witness.read(),null);
});

test('journal rejects rollback, wrong configuration and missing independent witness',async t=>{
 const j=journalFixture(t),i=intent(),g=grant(i);
 assert.equal((await j.make().commit({intent:i,grant:g})).committed,true);
 const next=intent({before_hash:H('after'),after_hash:H('next')}),ng=grant(next,'next');
 assert.equal((await j.make({initialStateHash:H('different')}).commit({intent:next,grant:ng})).reason,'journal_unavailable');
 assert.equal((await j.make({witness:{read:async()=>undefined,advance:async()=>true}}).commit({intent:next,grant:ng})).reason,'journal_unavailable');
 fs.truncateSync(path.join(j.root,'events','actions.jsonl'),0);
 assert.equal((await j.make().commit({intent:i,grant:g})).reason,'journal_unavailable');
});
test('journal checks current halt, revocation, CAS and monotonic committed time',async t=>{
 const j=journalFixture(t),i=intent(),g=grant(i);
 const halted={halted:true,revoked_nonces:[],revoked_key_ids:[]};
 assert.equal((await j.make({control:()=>halted}).commit({intent:i,grant:g})).reason,'halted');
 assert.equal((await j.make({control:()=>({...halted,halted:false,revoked_nonces:[g.nonce]})}).commit({intent:i,grant:g})).reason,'revoked');
 assert.equal((await j.make().commit({intent:i,grant:g})).committed,true);
 assert.equal((await j.make().commit({intent:i,grant:grant(i,'new')})).reason,'stale_state');
 const next=intent({before_hash:H('after'),after_hash:H('next')});
 assert.equal((await j.make({clock:()=>149}).commit({intent:next,grant:grant(next,'next')})).reason,'clock_invalid_or_rollback');
 assert.equal((await j.witness.read()).seq,1);
});


import {fork} from 'node:child_process';
function journalChild(t,j,input,crash,indexed=false){
 const child=fork(new URL('./action-journal-fixture-worker.mjs',import.meta.url),[],{execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
 const pub=({publicKey,...rest})=>({...rest,pem:publicKey.export({type:'spki',format:'pem'})});
 return new Promise((resolve,reject)=>{
  let result,error;
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('Journal fixture timeout'));},30000);
  t.after(()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  child.on('error',reject);
  child.on('exit',(code,signal)=>{clearTimeout(timer);if(error)return reject(Error(error));if(crash&&signal==='SIGKILL')return resolve({crashed:true});if(code!==0||!result)return reject(Error('Unexpected journal fixture exit'));resolve(result);});
  child.on('message',async m=>{
   try{
    if(m.result){result=m.result;return;}if(m.error){error=m.error;return;}
    if(m.method==='advance'&&crash==='before_ack'){child.kill('SIGKILL');return;}
    const value=m.method==='read'?await j.witness.read():await j.witness.advance(...m.args);
    if(m.method==='advance'&&crash==='after_ack'){assert.equal(value,true);child.kill('SIGKILL');return;}
    child.send({type:'reply',id:m.id,value});
   }catch(e){child.kill('SIGKILL');reject(e);}
  });
  child.send({type:'start',root:j.root,indexed,scope,initialStateHash:H('before'),issuer:pub(issuer),approver:pub(approver),
   signing:j.signing.privateKey.export({type:'pkcs8',format:'pem'}),input});
 });
}
test('journal serializes independent processes with parent-owned synthetic witness',async t=>{
 const j=journalFixture(t),i=intent(),g=grant(i),input={intent:i,grant:g};
 const results=await Promise.all([journalChild(t,j,input),journalChild(t,j,input)]);
 assert.equal(results.filter(r=>r.committed).length,1);
 assert.equal(results.filter(r=>r.reason==='replayed_grant').length,1);
 assert.equal((await j.witness.read()).seq,1);
});
test('process death before witness advancement fails closed on restart',async t=>{
 const j=journalFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 assert.equal((await journalChild(t,j,input,'before_ack')).crashed,true);
 assert.equal(await j.witness.read(),null);
 assert.equal((await journalChild(t,j,input)).reason,'journal_unavailable');
});
test('process death after witness advancement preserves replay denial on restart',async t=>{
 const j=journalFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 assert.equal((await journalChild(t,j,input,'after_ack')).crashed,true);
 assert.equal((await j.witness.read()).seq,1);
 assert.equal((await journalChild(t,j,input)).reason,'replayed_grant');
});


test('journal rejects an unwitnessed suffix without consuming further records',async t=>{
 const j=journalFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 assert.equal((await j.make().commit(input)).committed,true);
 const source=new JsonlEventStore(path.join(j.root,'events'));
 let reads=0,appends=0;
 const store={append:async()=>{appends++;throw Error('unexpected append');},async *replay(options){
  for await(const item of source.replay(options)){reads++;yield item;reads++;yield item;reads++;yield item;}
 }};
 assert.equal((await j.make({store}).commit(input)).reason,'journal_unavailable');
 assert.equal(reads,2);assert.equal(appends,0);
});
test('explicit replay capacity denies new writes before append and rejects oversized history',async t=>{
 const j=journalFixture(t),i=intent({after_hash:H('before')});
 const limited=j.make({maxReplayRecords:2});
 assert.equal((await limited.commit({intent:i,grant:grant(i,'one')})).committed,true);
 assert.equal((await limited.commit({intent:i,grant:grant(i,'two')})).committed,true);
 assert.equal((await limited.commit({intent:i,grant:grant(i,'three')})).reason,'journal_capacity');
 assert.equal((await j.witness.read()).seq,2);
 assert.equal((await j.make({maxReplayRecords:1}).commit({intent:i,grant:grant(i,'four')})).reason,'journal_unavailable');
 assert.throws(()=>j.make({maxReplayRecords:0}),/Invalid journal broker configuration/);
 assert.equal((await j.make().commit({intent:i,grant:grant(i,'three')})).committed,true);
});


import {actionNonceEmptyRoot,verifyActionNonceProof,insertActionNonce} from '../src/action-authorization.mjs';
// Independent small-tree fixture; production proof storage is not supplied.
function nonceProofFixture(values,query){
 const hash=(tag,...bytes)=>crypto.createHash('sha384').update(Buffer.concat([Buffer.from([tag]),...bytes])).digest();
 const key=v=>hash(3,Buffer.from(v));
 const index=v=>BigInt('0x'+key(v).toString('hex'));
 const branch=(a,b)=>hash(2,a,b);
 const fmt=b=>'sha384:'+b.toString('hex');
 let empty=hash(0),nodes=new Map(values.map(v=>[index(v),hash(1,key(v))])),q=index(query);
 const siblings=[];
 for(let level=0;level<384;level++){
  siblings.push(fmt(nodes.get(q^1n)??empty));
  const parents=new Map();
  for(const i of nodes.keys()){
   const left=i&~1n,p=i>>1n;
   if(!parents.has(p))parents.set(p,branch(nodes.get(left)??empty,nodes.get(left+1n)??empty));
  }
  nodes=parents;q>>=1n;empty=branch(empty,empty);
 }
 return {root:fmt(nodes.get(0n)??empty),siblings};
}
test('sparse nonce commitments prove absence, insertion and membership against exact trusted root',()=>{
 const values=['first','second','third'];
 let root=actionNonceEmptyRoot,inserted=[];
 for(const nonce of values){
  const f=nonceProofFixture(inserted,nonce);
  assert.equal(f.root,root);
  assert.equal(verifyActionNonceProof(root,nonce,f.siblings,false),true);
  root=insertActionNonce(root,nonce,f.siblings);assert.ok(root);
  inserted.push(nonce);
  const after=nonceProofFixture(inserted,nonce);
  assert.equal(after.root,root);
  assert.equal(verifyActionNonceProof(root,nonce,after.siblings,true),true);
  assert.equal(insertActionNonce(root,nonce,after.siblings),null);
 }
 const missing=nonceProofFixture(values,'absent');
 assert.equal(verifyActionNonceProof(root,'absent',missing.siblings,false),true);
 assert.equal(verifyActionNonceProof(root,'absent',missing.siblings,true),false);
 assert.equal(verifyActionNonceProof(root,'other',missing.siblings,false),false);
 const changed=[...missing.siblings];changed[0]='sha384:'+'0'.repeat(96);
 assert.equal(insertActionNonce(root,'absent',changed),null);
 assert.equal(insertActionNonce(actionNonceEmptyRoot,'absent',missing.siblings),null);
});
test('nonce proof rejects malformed or active input without invoking traps',()=>{
 const {root,siblings}=nonceProofFixture([],'nonce');
 let hits=0;const getter=[...siblings];Object.defineProperty(getter,'0',{enumerable:true,get(){hits++;return siblings[0];}});
 const proxy=new Proxy(siblings,{get(t,k){hits++;return Reflect.get(t,k);}});
 const hole=[...siblings];delete hole[0];
 const extra=[...siblings];extra.x=true;
 for(const bad of [getter,proxy,hole,extra,siblings.slice(1),null]){
  assert.equal(verifyActionNonceProof(root,'nonce',bad,false),false);
  assert.equal(insertActionNonce(root,'nonce',bad),null);
 }
 assert.equal(hits,0);
});


test('indexed journal binds nonce roots to witnessed event chain and rejects stale proofs',async t=>{
 const j=journalFixture(t),i=intent({after_hash:H('before')});
 const proofFor=async({nonce,root})=>{
  const source=new JsonlEventStore(path.join(j.root,'events')),values=[];
  for await(const {event} of source.replay({workspaceId:'actions'}))values.push(event.payload.nonce);
  const proof=nonceProofFixture(values,nonce);assert.equal(proof.root,root);return proof.siblings;
 };
 const indexed=()=>j.make({nonceProof:proofFor});
 const a={intent:i,grant:grant(i,'first')},b={intent:i,grant:grant(i,'second')};
 assert.equal((await indexed().commit(a)).committed,true);
 assert.equal((await j.make({nonceProof:()=>nonceProofFixture([],'second').siblings}).commit(b)).reason,'invalid_nonce_proof');
 assert.equal((await j.witness.read()).seq,1);
 assert.equal((await indexed().commit(b)).committed,true);
 assert.equal((await indexed().commit(a)).reason,'replayed_grant');
 assert.equal((await j.make().commit(b)).reason,'journal_unavailable');
 const events=new JsonlEventStore(path.join(j.root,'events'));let last;
 for await(const {event} of events.replay({workspaceId:'actions'}))last=event;
 assert.equal(last.payload.nonce_root,nonceProofFixture(['first','second'],'third').root);
 assert.equal((await j.witness.read()).seq,2);
});
test('indexed journal rejects unwitnessed append after failed witness CAS',async t=>{
 const j=journalFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 const make=()=>j.make({nonceProof:({nonce})=>nonceProofFixture([],nonce).siblings});
 j.fail();assert.equal((await make().commit(input)).outcome_unknown,true);
 assert.equal(await j.witness.read(),null);
 assert.equal((await make().commit(input)).reason,'journal_unavailable');
});

test('indexed journal samples expiry and halt after asynchronous proof acquisition',async t=>{
 const j=journalFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 let now=150,halted=false;
 const proof=({nonce})=>nonceProofFixture([],nonce).siblings;
 const broker=j.make({clock:()=>now,control:()=>({halted,revoked_nonces:[],revoked_key_ids:[]}),
  nonceProof:async x=>{await Promise.resolve();now=200;return proof(x);}});
 assert.equal((await broker.commit(input)).committed,false);
 assert.equal(await j.witness.read(),null);
 now=150;
 const stopped=j.make({clock:()=>now,control:()=>({halted,revoked_nonces:[],revoked_key_ids:[]}),
  nonceProof:async x=>{await Promise.resolve();halted=true;return proof(x);}});
 assert.equal((await stopped.commit(input)).reason,'halted');
 assert.equal(await j.witness.read(),null);
});


import {openActionNonceStore} from '../src/action-authorization.mjs';
import {DatabaseSync} from 'node:sqlite';
test('persistent nonce index serves exact-root proofs after reopen and denies corrupt nodes',async t=>{
 const j=journalFixture(t),file=path.join(j.root,'nonce.sqlite');
 let idx=await openActionNonceStore(file);
 const empty=actionNonceEmptyRoot,first=idx.proof(empty,'first');
 const r1=idx.stage(empty,'first',first.siblings);
 assert.equal(r1,nonceProofFixture(['first'],'second').root);
 const second=idx.proof(r1,'second'),r2=idx.stage(r1,'second',second.siblings);
 idx.close();idx=await openActionNonceStore(file);
 assert.equal(idx.proof(r1,'first').present,true);
 assert.equal(idx.proof(r1,'second').present,false);
 assert.equal(idx.proof(r2,'second').present,true);
 assert.throws(()=>idx.prepare({root:r2,nonce:'second'}),/already present/);
 idx.close();
 const corrupt=new DatabaseSync(file);
 corrupt.prepare('UPDATE nonce_nodes SET l=? WHERE hash=?').run('sha384:'+'0'.repeat(96),r2);
 corrupt.close();
 idx=await openActionNonceStore(file);
 try{assert.throws(()=>idx.proof(r2,'third'),/corrupt nonce node/);}finally{idx.close();}
});
test('persistent proof store integrates with journal and rebuilds from signed insertion proofs',async t=>{
 const j=journalFixture(t),i=intent({after_hash:H('before')});
 const file=path.join(j.root,'nonce.sqlite');let idx=await openActionNonceStore(file);
 const make=()=>j.make({nonceProof:x=>idx.prepare(x)});
 assert.equal((await make().commit({intent:i,grant:grant(i,'first')})).committed,true);
 idx.close();idx=await openActionNonceStore(file);
 assert.equal((await make().commit({intent:i,grant:grant(i,'second')})).committed,true);
 assert.equal((await make().commit({intent:i,grant:grant(i,'first')})).reason,'replayed_grant');
 idx.close();
 const rebuilt=await openActionNonceStore(path.join(j.root,'rebuilt.sqlite'));
 try{
  const source=new JsonlEventStore(path.join(j.root,'events'));let root=actionNonceEmptyRoot;
  for await(const {event} of source.replay({workspaceId:'actions'})){
   const p=event.payload;root=rebuilt.stage(root,p.nonce,p.nonce_proof);assert.equal(root,p.nonce_root);
  }
  assert.equal(rebuilt.proof(root,'first').present,true);
  assert.equal(rebuilt.proof(root,'second').present,true);
  assert.equal(rebuilt.proof(root,'third').present,false);
 }finally{rebuilt.close();}
});


import {openActionJournalWitness} from '../src/action-authorization.mjs';
test('durable witness requires explicit genesis and preserves exact CAS across reopen',async t=>{
 const j=journalFixture(t),file=path.join(j.root,'witness.sqlite');
 await assert.rejects(openActionJournalWitness(file,{workspaceId:'actions'}),/not initialized/);
 let w=await openActionJournalWitness(file,{workspaceId:'actions',initialize:true});
 assert.equal(w.read(),null);
 const a={workspace_id:'actions',seq:1,hash:'a'.repeat(64)},b={...a,seq:2,hash:'b'.repeat(64)};
 assert.equal(w.advance(null,b),false);
 assert.equal(w.advance(null,a),true);w.close();
 w=await openActionJournalWitness(file,{workspaceId:'actions',initialize:true});
 const other=await openActionJournalWitness(file,{workspaceId:'actions'});
 try{
  assert.deepEqual(w.read(),a);
  assert.equal(w.advance(null,a),false);
  assert.equal(other.advance(a,b),true);
  assert.equal(w.advance(a,{...b,hash:'c'.repeat(64)}),false);
  assert.equal(w.advance(b,a),false);
  assert.deepEqual(w.read(),b);
 }finally{w.close();other.close();}
 await assert.rejects(openActionJournalWitness(file,{workspaceId:'wrong'}),/workspace mismatch/);
});
test('indexed journal and durable witness retain replay denial after all adapters reopen',async t=>{
 const j=journalFixture(t),i=intent({after_hash:H('before')}),file=path.join(j.root,'witness.sqlite'),index=path.join(j.root,'nonce.sqlite');
 let w=await openActionJournalWitness(file,{workspaceId:'actions',initialize:true}),idx=await openActionNonceStore(index);
 const make=()=>j.make({witness:w,nonceProof:x=>idx.prepare(x)});
 const a={intent:i,grant:grant(i,'first')},b={intent:i,grant:grant(i,'second')};
 assert.equal((await make().commit(a)).committed,true);
 w.close();idx.close();
 w=await openActionJournalWitness(file,{workspaceId:'actions'});idx=await openActionNonceStore(index);
 try{
  assert.equal((await make().commit(a)).reason,'replayed_grant');
  assert.equal((await make().commit(b)).committed,true);
  assert.equal(w.read().seq,2);
 }finally{w.close();idx.close();}
});

test('witness never initializes an existing empty file or symlink',async t=>{
 const j=journalFixture(t),file=path.join(j.root,'empty.sqlite'),link=path.join(j.root,'link.sqlite');
 fs.writeFileSync(file,'',{mode:0o600});fs.symlinkSync(file,link);
 await assert.rejects(openActionJournalWitness(file,{workspaceId:'actions',initialize:true}));
 await assert.rejects(openActionJournalWitness(link,{workspaceId:'actions',initialize:true}),/regular file/);
 const fresh=path.join(j.root,'fresh.sqlite'),w=await openActionJournalWitness(fresh,{workspaceId:'actions',initialize:true});
 try{assert.equal(fs.statSync(fresh).mode&0o777,0o600);assert.equal(w.read(),null);}finally{w.close();}
});


async function durableChildFixture(t){
 const j=journalFixture(t),file=path.join(j.root,'witness.sqlite');
 const initial=await openActionJournalWitness(file,{workspaceId:'actions',initialize:true});initial.close();
 const index=await openActionNonceStore(path.join(j.root,'nonce.sqlite'));index.close();
 const use=async(method,...args)=>{
  const w=await openActionJournalWitness(file,{workspaceId:'actions'});
  try{return w[method](...args);}finally{w.close();}
 };
 return {...j,witness:{read:()=>use('read'),advance:(a,b)=>use('advance',a,b)}};
}
test('durable indexed journal serializes separate workers and survives full adapter reopen',async t=>{
 const j=await durableChildFixture(t),i=intent({after_hash:H('before')}),input={intent:i,grant:grant(i,'one')};
 const results=await Promise.all([journalChild(t,j,input,undefined,true),journalChild(t,j,input,undefined,true)]);
 assert.equal(results.filter(r=>r.committed).length,1,JSON.stringify(results));
 assert.equal(results.filter(r=>r.reason==='replayed_grant').length,1);
 assert.equal((await j.witness.read()).seq,1);
 assert.equal((await journalChild(t,j,{intent:i,grant:grant(i,'two')},undefined,true)).committed,true);
 assert.equal((await j.witness.read()).seq,2);
});
test('indexed process death before durable witness advancement cannot adopt staged proof nodes',async t=>{
 const j=await durableChildFixture(t),i=intent(),input={intent:i,grant:grant(i)};
 assert.equal((await journalChild(t,j,input,'before_ack',true)).crashed,true);
 assert.equal(await j.witness.read(),null);
 const idx=await openActionNonceStore(path.join(j.root,'nonce.sqlite'));
 try{assert.equal(idx.proof(actionNonceEmptyRoot,input.grant.nonce).present,false);}finally{idx.close();}
 assert.equal((await journalChild(t,j,input,undefined,true)).reason,'journal_unavailable');
});
test('indexed process death after durable witness advancement retains replay protection',async t=>{
 const j=await durableChildFixture(t),i=intent({after_hash:H('before')}),input={intent:i,grant:grant(i,'one')};
 assert.equal((await journalChild(t,j,input,'after_ack',true)).crashed,true);
 assert.equal((await j.witness.read()).seq,1);
 assert.equal((await journalChild(t,j,input,undefined,true)).reason,'replayed_grant');
 assert.equal((await journalChild(t,j,{intent:i,grant:grant(i,'two')},undefined,true)).committed,true);
 assert.equal((await j.witness.read()).seq,2);
});


import {createVerifiedActionJournalWitness} from '../src/action-authorization.mjs';
test('verified witness rejects claims that are not the exact signed chain head',async t=>{
 const j=journalFixture(t),file=path.join(j.root,'verified-witness.sqlite');
 const w=await openActionJournalWitness(file,{workspaceId:'actions',initialize:true});t.after(()=>w.close());
 const reader=new JsonlEventStore(path.join(j.root,'events'));
 const make=resolveKey=>createVerifiedActionJournalWitness({witness:w,store:reader,workspaceId:'actions',resolveKey});
 const good=make(id=>id==='journal'?j.signing.publicKey:null),bad=make(()=>null);
 const arbitrary={workspace_id:'actions',seq:1,hash:'a'.repeat(64)};
 assert.equal(await good.advance(null,arbitrary),false);
 const i=intent({after_hash:H('before')});
 assert.equal((await j.make({witness:bad}).commit({intent:i,grant:grant(i,'first')})).outcome_unknown,true);
 assert.equal(w.read(),null);
 const report=await reader.verify({workspaceId:'actions',requirePostQuantum:true,resolveKey:id=>id==='journal'?j.signing.publicKey:null});
 assert.equal(report.ok,true);
 assert.equal(await bad.advance(null,report.checkpoint),false);
 assert.equal(await good.advance(null,arbitrary),false);
 assert.equal(w.read(),null);
 // Explicit witness validation of the known signed head, not automatic broker recovery.
 assert.equal(await good.advance(null,report.checkpoint),true);
 assert.equal((await j.make({witness:good}).commit({intent:i,grant:grant(i,'first')})).reason,'replayed_grant');
 assert.equal((await j.make({witness:good}).commit({intent:i,grant:grant(i,'second')})).committed,true);
 assert.equal(w.read().seq,2);
 assert.equal(await good.advance(null,report.checkpoint),false);
});
