/** Transport-neutral, independently administered SSSS checkpoint witness.
 * Host mounts handle() behind actual authentication. No public listener or key
 * provisioning. A replica-only archive and durable CAS are owner dependencies.
 */
import crypto from 'node:crypto';
import {assertReplicaCheckpoint,sameReplicaCheckpoint,postQuantumEventResolver,verifyEventBatch} from './event-chain.mjs';
import {withEventHostLock,exportEventBatch} from './events.mjs';
import {validateVerifiedPrincipal} from './authorization.mjs';

const domain='ssss-checkpoint-witness-v1';
const keyPin=key=>'sha256:'+crypto.createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex');
const exact=(o,keys)=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const nonceOk=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
function pinnedPublicKey(publicKey,pin){
 if(!(publicKey instanceof crypto.KeyObject)||publicKey.type!=='public'||publicKey.asymmetricKeyType!=='ml-dsa-87'||keyPin(publicKey)!==pin)throw Error('Witness public key pin mismatch');
 return publicKey;
}
function checkpoint(value,workspaceId){
 assertReplicaCheckpoint(value,workspaceId);
 if(value===null)return null;
 if(!exact(value,['workspace_id','seq','hash']))throw Error('Invalid witness checkpoint shape');
 return Object.freeze({workspace_id:value.workspace_id,seq:value.seq,hash:value.hash});
}
function bytes({workspaceId,nonce,action,previous,next,head,pin}){
 return Buffer.from(JSON.stringify([domain,workspaceId,nonce,action,previous===null?null:[previous.seq,previous.hash],next===null?null:[next.seq,next.hash],head===null?null:[head.seq,head.hash],pin]));
}
function requestShape(input,workspaceId){
 const r=structuredClone(input);
 if(!r||r.workspaceId!==workspaceId||!nonceOk(r.nonce))throw Error('Invalid witness request');
 if(r.action==='read'&&exact(r,['action','workspaceId','nonce']))return {...r,previous:null,next:null};
 if(r.action!=='advance'||!exact(r,['action','workspaceId','nonce','previous','next','event']))throw Error('Invalid witness request');
 r.previous=checkpoint(r.previous,workspaceId);r.next=checkpoint(r.next,workspaceId);
 if(!r.next||r.next.seq!==(r.previous?.seq??0)+1||r.next.hash===r.previous?.hash)throw Error('Nonconsecutive witness request');
 return r;
}
function allowedPrincipal(p,workspaceId,action){
 return validateVerifiedPrincipal(p).valid&&p.kind!=='system'&&['verified','elevated','hardware'].includes(p.authentication.assurance)&&
 p.workspaceIds.includes(workspaceId)&&Array.isArray(p.capabilities)&&p.capabilities.includes('ssss:witness:'+action);
}

/** One exact signed event per CAS. No implicit genesis/reset, adoption or retry.
 * The host must mount a replica-only store and separately protected durable CAS
 * and must hold the only write capability to both. An unanchored suffix fails
 * closed after crash; operator recovery must verify the exact pending event.
 */
export function createCheckpointWitnessService({workspaceId,replica,witness,resolveKey,lockPath,authorize,publicKey,pin,signBytes}={}){
 assertReplicaCheckpoint(null,workspaceId);
 const key=pinnedPublicKey(publicKey,pin);
 if(typeof replica?.verify!=='function'||typeof replica?.appendReplicaBatch!=='function'||typeof witness?.read!=='function'||typeof witness?.advance!=='function'||
 typeof resolveKey!=='function'||typeof authorize!=='function'||typeof signBytes!=='function'||typeof lockPath!=='string'||!lockPath)throw Error('Witness owner dependencies required');
 const pq=postQuantumEventResolver(resolveKey);
 async function readHead(){
  const head=checkpoint(await witness.read(),workspaceId);
  const report=await replica.verify({workspaceId,resolveKey:pq,requirePostQuantum:true,expectedCheckpoint:head??undefined});
  if(!report.ok||report.legacy!==0||report.events!==(head?.seq??0)||report.signatures_verified!==(head?.seq??0)||
     !sameReplicaCheckpoint(report.checkpoint,head))throw Error('Independent witness history mismatch');
  return head;
 }
 async function check(p,r){
  if(!allowedPrincipal(p,workspaceId,r.action)||await authorize(p,Object.freeze({workspaceId,action:r.action,previous:r.previous,next:r.next}))!==true)throw Error('Witness access denied');
 }
 return Object.freeze({async handle(principal,input){
  const p=structuredClone(principal),r=requestShape(input,workspaceId);
  await check(p,r);
  return withEventHostLock(lockPath,async()=>{
   let head=await readHead();
   await check(p,r);
   if(r.action==='advance'){
    if(!sameReplicaCheckpoint(head,r.previous))throw Error('Witness CAS conflict');
    const batch={workspace_id:workspaceId,after:r.previous,end:r.next,events:[r.event]};
    const verified=verifyEventBatch(batch,{workspaceId,after:head,resolveKey:pq});
    if(verified.records[0]?.signature?.alg!=='ML-DSA-87')throw Error('Witness rejects non-PQ events');
    await check(p,r);
    const appended=await replica.appendReplicaBatch(batch,{workspaceId,resolveKey:pq});
    if(appended.appended!==1||!sameReplicaCheckpoint(appended.checkpoint,r.next))throw Error('Witness replica append unconfirmed');
    if(await witness.advance(head,r.next)!==true)throw Error('Witness durable CAS unconfirmed');
    head=await readHead();
    if(!sameReplicaCheckpoint(head,r.next))throw Error('Witness readback mismatch');
   }
   const receipt={workspaceId,nonce:r.nonce,action:r.action,previous:r.previous,next:r.next,head,pin};
   const sig=await signBytes(bytes(receipt));
   if(!(sig instanceof Uint8Array)||sig.byteLength!==4627||!crypto.verify(null,bytes(receipt),key,sig))throw Error('Witness signature unavailable');
   return Object.freeze({...receipt,signature:Buffer.from(sig).toString('base64url')});
  });
 }});
}

/** Host client with independently pinned witness key. The transport must use
 * authenticated/confidential owner routing. A random challenge prevents stale
 * response replay. A process-local floor is additional defense, NOT durable
 * evidence against rollback of the independent witness itself.
 */
export function createCheckpointWitnessClient({workspaceId,publicKey,pin,request,minimumCheckpoint=null}={}){
 assertReplicaCheckpoint(null,workspaceId);
 const key=pinnedPublicKey(publicKey,pin);
 if(typeof request!=='function')throw Error('Witness transport required');
 let floor=checkpoint(minimumCheckpoint,workspaceId),queue=Promise.resolve();
 async function perform(action,previous=null,next=null,event=null){
  const nonce=crypto.randomBytes(32).toString('hex');
  const r=await request({workspaceId,nonce,action,...(action==='advance'?{previous,next,event}: {})});
  if(!exact(r,['workspaceId','nonce','action','previous','next','head','pin','signature'])||r.workspaceId!==workspaceId||
     r.nonce!==nonce||r.action!==action||r.pin!==pin||typeof r.signature!=='string'||r.signature.length!==6170||!(/^[A-Za-z0-9_-]+$/).test(r.signature))throw Error('Invalid witness response');
  const head=checkpoint(r.head,workspaceId),old=checkpoint(r.previous,workspaceId),proposed=checkpoint(r.next,workspaceId);
  if(!sameReplicaCheckpoint(old,previous)||!sameReplicaCheckpoint(proposed,next))throw Error('Witness request mismatch');
  const sig=Buffer.from(r.signature,'base64url');
  if(sig.byteLength!==4627||sig.toString('base64url')!==r.signature||!crypto.verify(null,bytes({...r,previous:old,next:proposed,head}),key,sig))throw Error('Unverified witness response');
  if(floor&&(!head||head.seq<floor.seq||head.seq===floor.seq&&!sameReplicaCheckpoint(head,floor)))throw Error('Witness rollback or fork');
  if(action==='advance'&&!sameReplicaCheckpoint(head,next))throw Error('Witness CAS not acknowledged');
  floor=head;
  return head;
 }
 function serialize(work){const result=queue.then(work);queue=result.catch(()=>{});return result;}
 return Object.freeze({
  read:()=>serialize(()=>perform('read')),
  advance:(previous,next,event)=>serialize(async()=>{
   const old=checkpoint(previous,workspaceId),proposed=checkpoint(next,workspaceId);
   if(!proposed||proposed.seq!==(old?.seq??0)+1)return false;
   await perform('advance',old,proposed,structuredClone(event));return true;
  })
 });
}

/** Wrap the native application commit owner without replacing its kernel.
 * Every caller sharing the source must use this exclusive owner lock. The
 * writer and witness must be independently administered and authenticated.
 * No automatic adoption of an unwitnessed suffix, including after timeout.
 */
export function createWitnessedEventCommit({workspaceId,store,resolveKey,witness,commit,lockPath}={}){
 assertReplicaCheckpoint(null,workspaceId);
 if(typeof store?.verify!=='function'||typeof store?.replay!=='function'||typeof resolveKey!=='function'||
 typeof witness?.read!=='function'||typeof witness?.advance!=='function'||typeof commit!=='function'||typeof lockPath!=='string'||!lockPath)throw Error('Witnessed commit dependencies required');
 const pq=postQuantumEventResolver(resolveKey);
 const read=()=>witness.read();
 async function verify(head){
  const r=await store.verify({workspaceId,resolveKey:pq,requirePostQuantum:true,expectedCheckpoint:head??undefined});
  if(!r.ok||r.legacy!==0||r.events!==(r.checkpoint?.seq??0)||r.signatures_verified!==r.events)throw Error('Writer history unverified');
  return r.checkpoint;
 }
 return Object.freeze({
  readCheckpoint:read,
  async commit(input){
   return withEventHostLock(lockPath,async()=>{
    const old=checkpoint(await read(),workspaceId);
    if(!sameReplicaCheckpoint(await verify(old),old))throw Error('Writer head is not independently witnessed');
    const result=await commit(input);
    if(result?.success!==true)throw Error('Native commit unconfirmed');
    const next=checkpoint(await verify(old),workspaceId);
    // A native dry run or idempotent replay never advances the witness.
    if(result.dry_run===true||result.replay===true||result.unchanged===true){
     if(!sameReplicaCheckpoint(old,next))throw Error('Unexpected event during non-mutation');
     return result;
    }
    if(!next||next.seq!==(old?.seq??0)+1||typeof result.event_id!=='string'||!result.event_id)throw Error('Unexpected native event progression');
    const batch=await exportEventBatch(store,{workspaceId,after:old,limit:1,resolveKey:pq});
    if(batch.more||!sameReplicaCheckpoint(batch.end,next)||batch.events.length!==1||batch.events[0].event_id!==result.event_id)throw Error('Native commit event mismatch');
    if(await witness.advance(old,next,batch.events[0])!==true||!sameReplicaCheckpoint(await read(),next)||!sameReplicaCheckpoint(await verify(next),next))throw Error('Independent commit acknowledgement unavailable');
    return result;
   });
  }
 });
}
