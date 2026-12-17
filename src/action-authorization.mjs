/** Experimental action authorization v1; no external effects or signing keys. */
import crypto from 'node:crypto';
import { types } from 'node:util';
import { sha256, assertReplicaCheckpoint, sameReplicaCheckpoint, verifyEventBatch, eventLink } from './event-chain.mjs';
import { withFileLock } from './file-lock.mjs';
import { fsyncDirectory } from './durable-fs.mjs';
import path from 'node:path';
import { verificationKeyHash } from './verification-receipt.mjs';
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH=/^sha256:[a-f0-9]{64}$/;
const isId=x=>typeof x==='string'&&x.length<=128&&ID.test(x)&&!/[\r\n]/.test(x);
const isHash=x=>typeof x==='string'&&x.length===71&&HASH.test(x);
// Reject exotic objects before any reflection can invoke user-controlled traps.
const exact=(o,fields)=>!!o&&!types.isProxy(o)&&Object.getPrototypeOf(o)===Object.prototype&&Reflect.ownKeys(o).length===fields.length&&fields.every(k=>{const d=Object.getOwnPropertyDescriptor(o,k);return d?.enumerable===true&&Object.hasOwn(d,'value');});
const intentFields=['schema_version','principal_id','principal_kind','workspace_id','tool_id','target_id','args_hash','before_hash','after_hash','policy_hash','tool_hash','effect','impact'];
const scopeFields=['principal_id','principal_kind','workspace_id','tool_id','target_id','policy_hash','tool_hash','effect','impact'];
const grantFields=['schema_version','intent_hash','nonce','issuer_id','key_id','issued_at','expires_at'];
const approvalFields=['schema_version','grant_hash','issuer_id','key_id','issued_at','expires_at'];
const encode=(domain,fields,o)=>Buffer.from(JSON.stringify([domain,...fields.map(k=>o[k])]),'utf8');
const digest=b=>'sha256:'+sha256(b);
const time=t=>Number.isSafeInteger(t)&&t>=0;
const interval=o=>time(o.issued_at)&&time(o.expires_at)&&o.expires_at>o.issued_at;
const validScope=o=>['principal_id','workspace_id','tool_id','target_id'].every(k=>isId(o[k]))&&['human','agent','service','system'].includes(o.principal_kind)&&isHash(o.policy_hash)&&isHash(o.tool_hash)&&['local_atomic','external_non_atomic'].includes(o.effect)&&['normal','high'].includes(o.impact);
const validIntent=o=>exact(o,intentFields)&&o.schema_version===1&&validScope(o)&&['args_hash','before_hash','after_hash'].every(k=>isHash(o[k]));
export function actionIntentHash(intent){if(!validIntent(intent))throw new TypeError('Invalid action intent');return digest(encode('ssss-action-intent-v1',intentFields,intent));}
export function actionGrantBytes(body){if(!exact(body,grantFields)||body.schema_version!==1||!isHash(body.intent_hash)||![body.nonce,body.issuer_id,body.key_id].every(isId)||!interval(body))throw new TypeError('Invalid action grant');return encode('ssss-action-grant-v1',grantFields,body);}
export function actionApprovalBytes(body){if(!exact(body,approvalFields)||body.schema_version!==1||!isHash(body.grant_hash)||![body.issuer_id,body.key_id].every(isId)||!interval(body))throw new TypeError('Invalid action approval');return encode('ssss-action-approval-v1',approvalFields,body);}
function authority(a){return !!a&&isId(a.issuer_id)&&isId(a.key_id)&&isHash(a.public_key_hash)&&a.publicKey instanceof crypto.KeyObject&&a.publicKey.type==='public'&&a.publicKey.asymmetricKeyType==='ml-dsa-87'&&verificationKeyHash(a.publicKey)===a.public_key_hash;}
function signature(receipt,fields,bytesFor,trust,now){
 if(!exact(receipt,[...fields,'signature'])||!authority(trust)||receipt.issuer_id!==trust.issuer_id||receipt.key_id!==trust.key_id||typeof receipt.signature!=='string'||receipt.signature.length!==6170||!/^[A-Za-z0-9_-]+$/.test(receipt.signature))return null;
 const {signature:encoded,...body}=receipt;const bytes=bytesFor(body);const sig=Buffer.from(encoded,'base64url');
 if(now<body.issued_at||now>=body.expires_at||sig.length!==4627||sig.toString('base64url')!==encoded||!crypto.verify(null,bytes,trust.publicKey,sig))return null;
 return digest(Buffer.concat([bytes,sig]));
}
/** Host supplies the actual normalized action and independent current trust. */
export function verifyActionAuthorization(grant,approval,context){
 const deny=reason=>({allowed:false,reason});
 try{
  if(!context||!validIntent(context.intent)||!time(context.now)||typeof context.halted!=='boolean'||!Array.isArray(context.revoked_nonces)||!context.revoked_nonces.every(isId)||!Array.isArray(context.revoked_key_ids)||!context.revoked_key_ids.every(isId))return deny('missing_trusted_context');
  if(context.halted)return deny('halted');
  if(!exact(grant,[...grantFields,'signature'])||grant.intent_hash!==actionIntentHash(context.intent))return deny('intent_mismatch');
  if(context.revoked_nonces.includes(grant.nonce)||context.revoked_key_ids.includes(grant.key_id))return deny('revoked');
  const grantHash=signature(grant,grantFields,actionGrantBytes,context.issuer,context.now);if(!grantHash)return deny('invalid_grant');
  if(context.intent.impact==='high'){
   if(!authority(context.approver)||context.approver.public_key_hash===context.issuer.public_key_hash||context.approver.issuer_id===context.issuer.issuer_id||context.approver.key_id===context.issuer.key_id)return deny('independent_approval_required');
   if(!exact(approval,[...approvalFields,'signature'])||approval.grant_hash!==grantHash||context.revoked_key_ids.includes(approval.key_id)||!signature(approval,approvalFields,actionApprovalBytes,context.approver,context.now))return deny('invalid_approval');
  }else if(approval!==undefined&&approval!==null)return deny('unexpected_approval');
  return {allowed:true,grant_hash:grantHash};
 }catch{return deny('invalid_authorization');}
}
/** Single-target, process-local reference only. No I/O, callbacks or external actions. */
export function createReferenceActionBroker({scope,initialStateHash,issuer,approver,clock}={}){
 if(!exact(scope,scopeFields)||!validScope(scope)||!isHash(initialStateHash)||!authority(issuer)||typeof clock!=='function')throw new TypeError('Invalid trusted broker configuration');
 const policy=Object.freeze({...scope});const trustedIssuer=Object.freeze({...issuer});const trustedApprover=approver?Object.freeze({...approver}):undefined;
 let current=initialStateHash,halted=false,lastNow=-1;const used=new Set(),revoked=new Set(),revokedKeys=new Set();
 return Object.freeze({
  state:()=>Object.freeze({state_hash:current,halted,consumed:used.size}),
  halt:()=>{halted=true;},
  revokeNonce:nonce=>{if(!isId(nonce))throw new TypeError('Invalid nonce');revoked.add(nonce);},
  revokeKey:key=>{if(!isId(key))throw new TypeError('Invalid key');revokedKeys.add(key);},
  commit(input){
   const deny=reason=>({committed:false,reason});
   if(halted)return deny('halted');
   if(!exact(input,['intent','grant'])&&!exact(input,['intent','grant','approval']))return deny('invalid_commit_envelope');
   let {intent,grant}=input;
   let approval=Object.hasOwn(input,'approval')?input.approval:undefined;
   if(!validIntent(intent)||scopeFields.some(k=>intent[k]!==policy[k]))return deny('scope_mismatch');
   if(intent.effect!=='local_atomic')return deny('unsupported_external_effect');
   if(!exact(grant,[...grantFields,'signature'])||used.has(grant.nonce))return deny('replayed_or_missing_grant');
   if(approval!=null&&!exact(approval,[...approvalFields,'signature']))return deny('invalid_approval');
   intent=Object.freeze({...intent});grant=Object.freeze({...grant});approval=approval==null?approval:Object.freeze({...approval});
   if(intent.before_hash!==current)return deny('stale_state');
   let now;try{now=clock();}catch{return deny('clock_unavailable');}
   if(!time(now)||now<lastNow)return deny('clock_invalid_or_rollback');lastNow=now;
   const result=verifyActionAuthorization(grant,approval,{intent,now,issuer:trustedIssuer,approver:trustedApprover,halted,revoked_nonces:[...revoked],revoked_key_ids:[...revokedKeys]});
   if(!result.allowed)return deny(result.reason);
   // No awaits or effect callbacks: the in-memory CAS and nonce consumption are one step.
   if(halted||used.has(grant.nonce)||current!==intent.before_hash)return deny('state_changed');
   used.add(grant.nonce);current=intent.after_hash;
   return Object.freeze({committed:true,grant_hash:result.grant_hash,state_hash:current});
  }
 });
}


/**
 * Experimental signed state-hash journal. The host must exclusively own the
 * dedicated event store, lock path, independent witness, clock and controls.
 * No actual resource mutation or external effect is performed.
 */
export function createJournalActionBroker({scope,initialStateHash,issuer,approver,clock,control,store,lockPath,witness,resolveKey,journalWorkspace,maxReplayRecords=Infinity,nonceProof}={}){
 if(!exact(scope,scopeFields)||!validScope(scope)||!isHash(initialStateHash)||!authority(issuer)||
   (approver!==undefined&&!authority(approver))||typeof clock!=='function'||typeof control!=='function'||
   typeof resolveKey!=='function'||typeof lockPath!=='string'||!lockPath||!store||
   typeof store.append!=='function'||typeof store.replay!=='function'||typeof witness?.read!=='function'||
   typeof witness?.advance!=='function'||typeof journalWorkspace!=='string'||
   (nonceProof!==undefined&&typeof nonceProof!=='function')||
   (maxReplayRecords!==Infinity&&(!Number.isSafeInteger(maxReplayRecords)||maxReplayRecords<1)))throw new TypeError('Invalid journal broker configuration');
 assertReplicaCheckpoint(null,journalWorkspace);
 const policy=Object.freeze({...scope}),trustedIssuer=Object.freeze({...issuer}),trustedApprover=approver&&Object.freeze({...approver});
 const indexed=nonceProof!==undefined;
 const config=digest(Buffer.from(JSON.stringify([indexed?'ssss-action-journal-indexed-v1':'ssss-action-journal-v1',...scopeFields.map(k=>policy[k]),initialStateHash,
  trustedIssuer.issuer_id,trustedIssuer.key_id,trustedIssuer.public_key_hash,
  trustedApprover?.issuer_id??null,trustedApprover?.key_id??null,trustedApprover?.public_key_hash??null])));
 const pqResolver=(id,workspace,alg,seq)=>alg==='ML-DSA-87'?resolveKey(id,workspace,alg,seq):null;
 async function load(){
  const head=await witness.read();
  assertReplicaCheckpoint(head,journalWorkspace);
  const pin=head===null?null:Object.freeze({...head});
  if((pin?.seq??0)>maxReplayRecords)throw Error('Action journal exceeds replay capacity');
  let tail=null,state=initialStateHash,lastNow=-1,root=actionNonceEmptyRoot;const used=new Set(),ids=new Set();
  for await(const {event:record} of store.replay({workspaceId:journalWorkspace})){
   if((tail?.seq??0)>=(pin?.seq??0))throw Error('Unwitnessed action journal suffix');
   const next={workspace_id:journalWorkspace,...eventLink(record)};
   const checked=verifyEventBatch({workspace_id:journalWorkspace,after:tail,end:next,events:[record]},{workspaceId:journalWorkspace,after:tail,resolveKey:pqResolver});
   const event=checked.records[0];
   if(ids.has(event.event_id))throw Error('Duplicate action journal event');
   ids.add(event.event_id);tail=checked.checkpoint;
   const p=event.payload;
   const fields=['config','nonce','grant_hash','before_hash','after_hash','at'];
   if(indexed)fields.push('nonce_root','nonce_proof');
   if(event.event_type!=='ssss.action.commit'||!exact(p,fields)||
     p.config!==config||!isId(p.nonce)||used.has(p.nonce)||!isHash(p.grant_hash)||p.before_hash!==state||
     !isHash(p.after_hash)||!time(p.at)||p.at<lastNow)throw Error('Invalid action journal transition');
   if(indexed){
    const updated=insertActionNonce(root,p.nonce,p.nonce_proof);
    if(!updated||updated!==p.nonce_root)throw Error('Invalid nonce commitment transition');
    root=updated;
   }
   used.add(p.nonce);state=p.after_hash;lastNow=p.at;
  }
  if(!sameReplicaCheckpoint(tail,pin))throw Error('Action journal checkpoint mismatch');
  return {pin,state,lastNow,used,root};
 }
 return Object.freeze({
  async commit(input){
   const deny=reason=>({committed:false,reason});
   if(!exact(input,['intent','grant'])&&!exact(input,['intent','grant','approval']))return deny('invalid_commit_envelope');
   let {intent,grant}=input;let approval=Object.hasOwn(input,'approval')?input.approval:undefined;
   if(!validIntent(intent)||scopeFields.some(k=>intent[k]!==policy[k]))return deny('scope_mismatch');
   if(intent.effect!=='local_atomic')return deny('unsupported_external_effect');
   if(!exact(grant,[...grantFields,'signature']))return deny('invalid_grant');
   if(approval!=null&&!exact(approval,[...approvalFields,'signature']))return deny('invalid_approval');
   intent=Object.freeze({...intent});grant=Object.freeze({...grant});approval=approval==null?approval:Object.freeze({...approval});
   let attempted=false;
   try{return await withFileLock(lockPath,async()=>{
    const old=await load();
    if(old.used.has(grant.nonce))return deny('replayed_grant');
    if(intent.before_hash!==old.state)return deny('stale_state');
    if((old.pin?.seq??0)>=maxReplayRecords)return deny('journal_capacity');
    let indexFields={};
    if(indexed){
     const proof=await nonceProof(Object.freeze({root:old.root,nonce:grant.nonce,checkpoint:old.pin}));
     const roots=noncePath(grant.nonce,proof);
     if(!roots||roots.empty!==old.root)return deny('invalid_nonce_proof');
     indexFields={nonce_root:roots.present,nonce_proof:Array.from({length:nonceDepth},(_,n)=>Object.getOwnPropertyDescriptor(proof,String(n)).value)};
    }
    // Fetch the proof before sampling time and current authorization controls.
    const now=clock();if(!time(now)||now<old.lastNow)return deny('clock_invalid_or_rollback');
    const controls=control();
    const auth=verifyActionAuthorization(grant,approval,{...controls,intent,now,issuer:trustedIssuer,approver:trustedApprover});
    if(!auth.allowed)return deny(auth.reason);
    const payload={config,nonce:grant.nonce,grant_hash:auth.grant_hash,before_hash:old.state,after_hash:intent.after_hash,at:now,...indexFields};
    attempted=true;
    const appended=await store.append({workspace_id:journalWorkspace,event_id:crypto.randomUUID(),event_type:'ssss.action.commit',payload});
    const next={workspace_id:journalWorkspace,...eventLink(appended)};
    const checked=verifyEventBatch({workspace_id:journalWorkspace,after:old.pin,end:next,events:[appended]},{workspaceId:journalWorkspace,after:old.pin,resolveKey:pqResolver});
    if(JSON.stringify(checked.records[0].payload)!==JSON.stringify(payload))throw Error('Journal payload mismatch');
    if(await witness.advance(old.pin,next)!==true||!sameReplicaCheckpoint(await witness.read(),next))throw Error('Witness acknowledgement unavailable');
    const observed=await load();
    if(!sameReplicaCheckpoint(observed.pin,next)||observed.state!==intent.after_hash||!observed.used.has(grant.nonce)||(indexed&&observed.root!==payload.nonce_root))throw Error('Journal readback mismatch');
    return {committed:true,grant_hash:auth.grant_hash,state_hash:observed.state,checkpoint:next};
   });}catch{return attempted?{committed:false,reason:'journal_outcome_unknown',outcome_unknown:true}:deny('journal_unavailable');}
  }
 });
}


/** Experimental sparse nonce commitment. The root must be independently
 * authenticated and bound to the journal checkpoint/configuration. This
 * verifier is used by the opt-in indexed journal mode.
 * Siblings are ordered leaf-to-root; SHA-384 provides 384 path bits.
 */
const nonceDepth=384;
const nonceDigest=(tag,...parts)=>crypto.createHash('sha384').update(Buffer.from([tag])).update(Buffer.concat(parts)).digest();
const nonceBranch=(left,right)=>nonceDigest(2,left,right);
const nonceEmpty=[nonceDigest(0)];
for(let n=0;n<nonceDepth;n++)nonceEmpty.push(nonceBranch(nonceEmpty[n],nonceEmpty[n]));
const nonceRoot=b=>'sha384:'+b.toString('hex');
const nonceHashOk=x=>typeof x==='string'&&x.length===103&&/^sha384:[a-f0-9]{96}$/.test(x);
export const actionNonceEmptyRoot=nonceRoot(nonceEmpty[nonceDepth]);
function noncePath(nonce,siblings){
 if(!isId(nonce)||!Array.isArray(siblings)||types.isProxy(siblings)||Object.getPrototypeOf(siblings)!==Array.prototype||
   siblings.length!==nonceDepth||Reflect.ownKeys(siblings).length!==nonceDepth+1)return null;
 const path=[];
 for(let n=0;n<nonceDepth;n++){
  const d=Object.getOwnPropertyDescriptor(siblings,String(n));
  if(!d?.enumerable||!Object.hasOwn(d,'value')||!nonceHashOk(d.value))return null;
  path.push(Buffer.from(d.value.slice(7),'hex'));
 }
 const key=nonceDigest(3,Buffer.from(nonce,'utf8'));
 let empty=nonceEmpty[0],present=nonceDigest(1,key);
 for(let n=0;n<nonceDepth;n++){
  const bit=nonceDepth-1-n;
  const right=(key[bit>>3]>>(7-(bit&7)))&1;
  const neighbor=path[n];
  empty=right?nonceBranch(neighbor,empty):nonceBranch(empty,neighbor);
  present=right?nonceBranch(neighbor,present):nonceBranch(present,neighbor);
 }
 return {empty:nonceRoot(empty),present:nonceRoot(present)};
}
/** Verify membership (true) or nonmembership (false) against a trusted root. */
export function verifyActionNonceProof(root,nonce,siblings,present){
 if(!nonceHashOk(root)||typeof present!=='boolean')return false;
 try{const roots=noncePath(nonce,siblings);return !!roots&&root===roots[present?'present':'empty'];}catch{return false;}
}
/** Compute the insertion commitment only from a verified nonmembership proof. */
export function insertActionNonce(root,nonce,siblings){
 if(!nonceHashOk(root))return null;
 try{const roots=noncePath(nonce,siblings);return roots?.empty===root?roots.present:null;}catch{return null;}
}


/** Durable, derived content-addressed nonce index. No authoritative head is
 * stored: callers supply the independently verified root. Uncommitted nodes
 * are harmless and can be reused. Never use the index as a witness.
 */
export async function openActionNonceStore(file){
 if(typeof file!=='string'||!file||file===':memory:')throw new TypeError('Persistent nonce index path required');
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(file,{timeout:10000});
 try{
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS nonce_nodes (hash TEXT PRIMARY KEY, l TEXT NOT NULL, r TEXT NOT NULL) STRICT;');
  const read=db.prepare('SELECT l,r FROM nonce_nodes WHERE hash=?');
  const add=db.prepare('INSERT OR IGNORE INTO nonce_nodes(hash,l,r) VALUES(?,?,?)');
  const bytes=h=>Buffer.from(h.slice(7),'hex');
  const branch=(l,r)=>nonceRoot(nonceBranch(bytes(l),bytes(r)));
  function children(h){
   const row=read.get(h);
   if(!row||!nonceHashOk(row.l)||!nonceHashOk(row.r)||branch(row.l,row.r)!==h)throw Error('Missing or corrupt nonce node');
   return row;
  }
  function proof(root,nonce){
   if(!nonceHashOk(root)||!isId(nonce))throw new TypeError('Invalid nonce query');
   const key=nonceDigest(3,Buffer.from(nonce,'utf8'));
   let h=root;const siblings=[];
   for(let level=nonceDepth;level>0;level--){
    const empty=nonceRoot(nonceEmpty[level-1]);
    const {l,r}=h===nonceRoot(nonceEmpty[level])?{l:empty,r:empty}:children(h);
    const bit=nonceDepth-level,right=(key[bit>>3]>>(7-(bit&7)))&1;
    siblings.push(right?l:r);h=right?r:l;
   }
   siblings.reverse();
   const present=h===nonceRoot(nonceDigest(1,key));
   if(!verifyActionNonceProof(root,nonce,siblings,present))throw Error('Invalid nonce leaf');
   return {present,siblings};
  }
  function stage(root,nonce,siblings){
   const next=insertActionNonce(root,nonce,siblings);
   if(!next)throw Error('Invalid nonce insertion proof');
   const key=nonceDigest(3,Buffer.from(nonce,'utf8'));
   let h=nonceRoot(nonceDigest(1,key));
   db.exec('BEGIN IMMEDIATE');
   try{
    for(let n=0;n<nonceDepth;n++){
     const bit=nonceDepth-1-n,right=(key[bit>>3]>>(7-(bit&7)))&1;
     const neighbor=Object.getOwnPropertyDescriptor(siblings,String(n)).value;
     const l=right?neighbor:h,r=right?h:neighbor;
     h=branch(l,r);add.run(h,l,r);children(h);
    }
    if(h!==next)throw Error('Nonce root mismatch');
    db.exec('COMMIT');
   }catch(error){db.exec('ROLLBACK');throw error;}
   return next;
  }
  return Object.freeze({proof,stage,
   prepare({root,nonce}){const p=proof(root,nonce);if(p.present)throw Error('Nonce already present');stage(root,nonce,p.siblings);return p.siblings;},
   close:()=>db.close()});
 }catch(error){db.close();throw error;}
}


/** Host-owned durable witness adapter. Deploy in a separately administered
 * trust domain for independent witnessing; this file alone is not rollback
 * resistant against an administrator able to replace it.
 * Genesis creation is explicit; opening a missing witness fails closed.
 */
export async function openActionJournalWitness(file,{workspaceId,initialize=false}={}){
 if(typeof file!=='string'||!file||file===':memory:'||typeof initialize!=='boolean')throw new TypeError('Persistent witness path required');
 assertReplicaCheckpoint(null,workspaceId);
 const fs=await import('node:fs');
 const {DatabaseSync}=await import('node:sqlite');
 const stat=fs.lstatSync(file,{throwIfNoEntry:false});
 if(stat&&!stat.isFile())throw Error('Witness must be a regular file');
 if(!stat&&!initialize)throw Error('Witness not initialized');
 if(!stat){const fd=fs.openSync(file,'wx',0o600);fs.closeSync(fd);}
 const db=new DatabaseSync(file,{timeout:10000});
 try{
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  if(!stat){
   db.exec('BEGIN IMMEDIATE');
   try{
    db.exec('CREATE TABLE action_witness (slot INTEGER PRIMARY KEY CHECK(slot=1), workspace TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>=0), hash TEXT) STRICT;');
    // Never reset an existing witness.
    db.prepare('INSERT INTO action_witness(slot,workspace,seq,hash) VALUES(1,?,0,NULL)').run(workspaceId);
    db.exec('COMMIT');
   }catch(error){db.exec('ROLLBACK');throw error;}
   fsyncDirectory(path.dirname(file));
  }
  const get=db.prepare('SELECT workspace,seq,hash FROM action_witness WHERE slot=1');
  const update=db.prepare('UPDATE action_witness SET seq=?,hash=? WHERE slot=1');
  function read(){
   const r=get.get();
   if(!r||r.workspace!==workspaceId)throw Error('Witness workspace mismatch or missing genesis');
   if(r.seq===0&&r.hash===null)return null;
   const pin={workspace_id:r.workspace,seq:r.seq,hash:r.hash};assertReplicaCheckpoint(pin,workspaceId);return pin;
  }
  read();
  function advance(old,next){
   assertReplicaCheckpoint(old,workspaceId);assertReplicaCheckpoint(next,workspaceId);
   if(!next||next.seq!==(old?.seq??0)+1||next.hash===old?.hash)return false;
   db.exec('BEGIN IMMEDIATE');
   try{
    if(!sameReplicaCheckpoint(read(),old)){db.exec('ROLLBACK');return false;}
    if(update.run(next.seq,next.hash).changes!==1)throw Error('Witness update failed');
    db.exec('COMMIT');return true;
   }catch(error){db.exec('ROLLBACK');throw error;}
  }
  return Object.freeze({read,advance,close:()=>db.close()});
 }catch(error){db.close();throw error;}
}


/** Witness-side chain validation using its own trusted read-only event source
 * and ML-DSA key resolver. Checks signatures/continuity, not action policy.
 * The underlying witness must still be independently protected from rollback.
 */
export function createVerifiedActionJournalWitness({witness,store,workspaceId,resolveKey}={}){
 assertReplicaCheckpoint(null,workspaceId);
 if(typeof witness?.read!=='function'||typeof witness?.advance!=='function'||
    typeof store?.verify!=='function'||typeof resolveKey!=='function')throw new TypeError('Invalid verified witness configuration');
 return Object.freeze({
  read:()=>witness.read(),
  async advance(old,next){
   try{
    assertReplicaCheckpoint(old,workspaceId);assertReplicaCheckpoint(next,workspaceId);
    if(!next||next.seq!==(old?.seq??0)+1||!sameReplicaCheckpoint(await witness.read(),old))return false;
    const report=await store.verify({workspaceId,expectedCheckpoint:old??undefined,resolveKey,requirePostQuantum:true});
    if(!report.ok||report.legacy!==0||report.events!==next.seq||
       report.signatures_verified!==next.seq||!sameReplicaCheckpoint(report.checkpoint,next))return false;
    return await witness.advance(old,next)===true;
   }catch{return false;}
  }
 });
}
