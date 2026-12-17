/** Experimental, single-workspace local-filesystem verification host.
 * All writers and trust administrators must use this gate. Not a mesh lock,
 * not safe against out-of-band filesystem writers. No automatic deployment.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from './file-lock.mjs';
import { writeFileSyncDurable, fsyncDirectory } from './durable-fs.mjs';
import { FileSystemVfs, bytesHash } from './vfs.mjs';
import { JsonlEventStore } from './events.mjs';
import { eventSigner } from './event-chain.mjs';
import { createKernel } from './kernel.mjs';
import { validateVerifiedPrincipal } from './authorization.mjs';
import { isSafeDocumentPath } from './registry.mjs';
import { createVerificationValidator, createVerificationContextResolver, verificationRecordPath } from './verification-records.mjs';
import { verificationPolicyHash, verificationKeyHash } from './verification-receipt.mjs';
import { importProofBundle } from './proof-carrying-bundle.mjs';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HISTORY = 'verification/history/';
const KEY_PREFIX = 'vi-history-v1:';
const fail = reason => ({valid:false,accepted:false,reason});
const exact = (o, keys) => !!o && Object.getPrototypeOf(o) === Object.prototype &&
  Object.keys(o).length === keys.length && keys.every(k=>Object.hasOwn(o,k));
const isDigest = x => typeof x==='string' && x.length===71 && DIGEST.test(x);
const digestList = x => Array.isArray(x) && x.length<=4096 &&
  Array.from(x).every((h,i)=>isDigest(h)&&(!i||x[i-1]<h));
const stateFields=['schema_version','workspace_id','revision','policies','revoked_key_hashes','revoked_receipt_hashes','resolved_assumption_hashes'];
function validateState(s,workspaceId) {
  if(!exact(s,stateFields)||s.schema_version!==1||s.workspace_id!==workspaceId||
     !Number.isSafeInteger(s.revision)||s.revision<1||!Array.isArray(s.policies)||s.policies.length>256||
     !['revoked_key_hashes','revoked_receipt_hashes','resolved_assumption_hashes'].every(k=>digestList(s[k]))) throw new Error('Invalid trust state');
  const policies=new Map();
  for(const entry of s.policies){
    if(!exact(entry,['policy','public_key_der'])||entry.policy?.workspace_id!==workspaceId||
       typeof entry.public_key_der!=='string'||entry.public_key_der.length > 6000 || entry.public_key_der.length % 2 !== 0 || !/^[a-f0-9]+$/.test(entry.public_key_der)) throw new Error('Invalid trust policy entry');
    const publicKey=crypto.createPublicKey({key:Buffer.from(entry.public_key_der,'hex'),format:'der',type:'spki'});
    if(publicKey.export({format:'der',type:'spki'}).toString('hex')!==entry.public_key_der || verificationKeyHash(publicKey)!==entry.policy.public_key_hash) throw new Error('Public key pin mismatch');
    const hash=verificationPolicyHash(entry.policy);
    if(policies.has(hash)) throw new Error('Duplicate trust policy');
    policies.set(hash,{policy:entry.policy,publicKey});
  }
  return policies;
}
function privateDirectory(p) {
  fs.mkdirSync(p,{recursive:true,mode:0o700});
  const s=fs.lstatSync(p);
  if(!s.isDirectory()||s.isSymbolicLink()||(s.mode&0o022)||
     (typeof process.getuid==='function'&&s.uid!==process.getuid())) throw new Error('Verification directory must be owner-controlled');
  return fs.realpathSync(p);
}
function principalAllowed(principal,workspaceId,elevated=false){
  return validateVerifiedPrincipal(principal).valid&&principal.workspaceIds.includes(workspaceId)&&
    (elevated?['elevated','hardware']:['verified','elevated','hardware']).includes(principal.authentication.assurance);
}
function validScope(scope,workspaceId) {
  if(scope?.workspaceId!==workspaceId||!isSafeDocumentPath(scope.subjectPath)||scope.subjectPath.length>1024||/[\x00-\x1f\x7f]/.test(scope.subjectPath)||scope.subjectPath.toLowerCase().startsWith(HISTORY))return false;
  try{verificationRecordPath('obligation',scope.obligationId);return true;}catch{return false;}
}
function historyPath(hash){return HISTORY+hash.slice(7)+'.json';}

export function createFileVerificationHost(options={}){
  const {root,workspaceId,authorizeMutation,authorizeVerification,authorizeRead,authorizeTrustAdmin,authorizeHistory,
    clock=()=>new Date().toISOString(),eventSigning,resolveEventKey,resolveBundleImport,authorizeSnapshot,lock,requirePostQuantum=false}=options;
  if(typeof root!=='string'||!root||typeof workspaceId!=='string'||!WORKSPACE.test(workspaceId)||workspaceId.length>128||/[\r\n]/.test(workspaceId)||
     ![authorizeMutation,authorizeVerification,authorizeRead,authorizeTrustAdmin,authorizeHistory].every(x=>typeof x==='function'))
    throw new TypeError('Dedicated workspace root and trusted authorization callbacks required');
  if (typeof requirePostQuantum !== 'boolean') throw new TypeError('Invalid post-quantum policy');
  if (requirePostQuantum) {
    if (typeof resolveEventKey !== 'function') throw new Error('Post-quantum host requires ML-DSA-87 event signing and key resolution');
    eventSigner(eventSigning, { requirePostQuantum: true });
  }
  const directory=privateDirectory(root);
  const vaultRoot=privateDirectory(path.join(directory,'vault'));
  const eventsRoot=privateDirectory(path.join(directory,'events'));
  const statePath=path.join(directory,'trust.json');
  // Bind a dedicated directory to one workspace, including before trust is configured.
  const bindingPath=path.join(directory,'workspace.json');
  const binding=JSON.stringify({schema_version:1,workspace_id:workspaceId});
  try{writeFileSyncDurable(bindingPath,binding);fsyncDirectory(directory);}
  catch(e){if(e.code!=='EEXIST')throw e;}
  const bindingStat=fs.lstatSync(bindingPath);
  if(!bindingStat.isFile()||bindingStat.isSymbolicLink()||fs.readFileSync(bindingPath,'utf8')!==binding)throw new Error('Workspace root binding mismatch');
  const gate=fn=>withFileLock(path.join(directory,'workspace.lock'),fn,lock);
  const vfs=new FileSystemVfs(vaultRoot);
  const events=new JsonlEventStore(eventsRoot,{signing:eventSigning,requirePostQuantum});
  function readState(){
    const s=fs.lstatSync(statePath,{throwIfNoEntry:false});
    if(!s)return null;
    if(!s.isFile()||s.isSymbolicLink()||s.size>4*1024*1024||(s.mode&0o077))throw new Error('Invalid trust state file');
    const state=JSON.parse(fs.readFileSync(statePath,'utf8'));
    return {state,policies:validateState(state,workspaceId)};
  }
  async function pending(){return vfs.intentJournal().hasPending();}
  // The outer public methods hold the same gate as all participating writes
  // and trust updates for the entire resolution + signature check.
  const resolver=createVerificationContextResolver({withSnapshot:async(scope,fn)=>{
    if(await pending())throw new Error('Pending recovery');
    const current=readState();
    if(!current)throw new Error('Trust not configured');
    return fn({
      readAuthorized:async ref=>{
        if(await authorizeRead({...scope,path:ref})!==true)return null;
        return (await vfs.read(ref))?.bytes??null;
      },
      resolveTrust:async({policyHash,assumptionHashes})=>{
        const entry=current.policies.get(policyHash);
        if(!entry || (requirePostQuantum && entry.publicKey.asymmetricKeyType !== 'ml-dsa-87'))return null;
        return {...entry,requirePostQuantum,key_revoked:current.state.revoked_key_hashes.includes(entry.policy.public_key_hash),
          revoked_receipt_hashes:current.state.revoked_receipt_hashes,
          resolved_assumption_hashes:assumptionHashes.filter(h=>current.state.resolved_assumption_hashes.includes(h))};
      }
    });
  }});
  const kernel=createKernel({vfs,eventStore:events,validator:createVerificationValidator(),clock,
    authorizeVerification,resolveVerificationContext:resolver});
  async function checked(receipt,scope,principal){
    if(!validScope(scope,workspaceId))return fail('invalid_request');
    if(!principalAllowed(principal,workspaceId))return fail('unauthorized');
    return kernel.verifyReceipt(receipt,scope,{principal});
  }
  async function replaceTrustState(state,{principal}={}){
    if(!principalAllowed(principal,workspaceId,true))throw new Error('Elevated trust administrator required');
    const next=structuredClone(state);
    return gate(async()=>{
      if(await authorizeTrustAdmin({workspaceId,principal})!==true)throw new Error('Trust administration forbidden');
      validateState(next,workspaceId);
      const prior=readState()?.state;
      if(next.revision!==(prior?.revision??0)+1)throw new Error('Trust revision conflict');
      for(const k of ['revoked_key_hashes','revoked_receipt_hashes']){
        if((prior?.[k]??[]).some(h=>!next[k].includes(h)))throw new Error('Revocation rollback forbidden');
      }
      const bytes=Buffer.from(JSON.stringify(next)+'\n');
      if(bytes.length>4*1024*1024)throw new Error('Trust state too large');
      const temp=path.join(directory,'.trust-'+crypto.randomUUID()+'.tmp');
      try{writeFileSyncDurable(temp,bytes);fs.renameSync(temp,statePath);fsyncDirectory(directory);}
      finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
      return {revision:next.revision};
    });
  }
  async function execute(command,{principal}={}){
    if(!principalAllowed(principal,workspaceId))throw new Error('Workspace principal required');
    const cmd=structuredClone(command);
    if(cmd?.workspace_id!==workspaceId||!isSafeDocumentPath(cmd.path)||
       cmd.path.toLowerCase().startsWith(HISTORY)||cmd.path.toLowerCase()==='verification/history'||
       (typeof cmd.idempotency_key==='string'&&cmd.idempotency_key.startsWith(KEY_PREFIX)))throw new Error('Invalid or reserved mutation scope');
    return gate(async()=>{
      if(await authorizeMutation({workspaceId,principal,command:cmd})!==true)throw new Error('Mutation forbidden');
      // Recovery is explicit and authorized separately; never verify pending state.
      if(await pending())throw new Error('Pending recovery; authorized recovery required');
      return kernel.execute(cmd,{principal});
    });
  }
  // An opt-in import intent is resolved by the trusted host, not by the
  // incoming sidecar. The same workspace lock protects the trust state,
  // authorized target reads, all-plan authorization and the native commits.
  async function importBundle(input,{intentId,principal}={}){
    const denied=reason=>({...fail(reason),committed:0});
    if(typeof resolveBundleImport!=='function')return denied('unsupported_host');
    if(!principalAllowed(principal,workspaceId))return denied('unauthorized');
    if(typeof intentId!=='string'||!WORKSPACE.test(intentId)||intentId.length>128||/[\r\n]/.test(intentId))return denied('invalid_request');
    const actor=structuredClone(principal);
    return importProofBundle(input,{withImportGate:fn=>gate(async()=>{
      if(await pending())return denied('pending_recovery');
      let selected,current;
      try{
        current=readState();
        selected=await resolveBundleImport({workspaceId,intentId,principal:structuredClone(actor)});
      }catch{return denied('missing_trusted_context');}
      if(!current||!selected||!exact(selected,['options','policyHash','assertionHash','assumptionHashes'])||
         selected.options?.workspaceId!==workspaceId||!isDigest(selected.policyHash)||
         !isDigest(selected.assertionHash)||!digestList(selected.assumptionHashes))return denied('missing_trusted_context');
      const entry=current.policies.get(selected.policyHash);
      if(!entry || (requirePostQuantum && entry.publicKey.asymmetricKeyType !== 'ml-dsa-87'))return denied('missing_trusted_context');
      const assumptions=[...selected.assumptionHashes];
      const trust={...entry,requirePostQuantum,expected_policy_hash:selected.policyHash,assertion_hash:selected.assertionHash,
        assumption_hashes:assumptions,resolved_assumption_hashes:assumptions.filter(h=>current.state.resolved_assumption_hashes.includes(h)),
        revoked_receipt_hashes:current.state.revoked_receipt_hashes,
        key_revoked:current.state.revoked_key_hashes.includes(entry.policy.public_key_hash),now:clock()};
      const allowedPath=p=>isSafeDocumentPath(p)&&!p.toLowerCase().startsWith(HISTORY)&&p.toLowerCase()!=='verification/history';
      const checkedPaths=new Set();
      return fn({authorized:true,vaultRoot,options:selected.options,trust,
        authorizePlan:async plan=>{
          for(const command of plan){
            if(command.workspace_id!==workspaceId||command.type!=='operation'||!allowedPath(command.path)||
               command.idempotency_key.startsWith(KEY_PREFIX)||
               await authorizeMutation({workspaceId,principal:structuredClone(actor),command:structuredClone(command)})!==true)return false;
            checkedPaths.add(command.path);
          }
          return true;
        },
        readAuthorizedTarget:async({workspaceId:wid,path:p})=>{
          if(wid!==workspaceId||!checkedPaths.has(p)||!allowedPath(p)||
             await authorizeRead({workspaceId,principal:structuredClone(actor),path:p,intentId,action:'bundle_import'})!==true)return null;
          return {authorized:true,bytes:(await vfs.read(p))?.bytes??null};
        },
        engine:{processOperation:async(command,root,context)=>{
          if(root!==vaultRoot||command.workspace_id!==workspaceId||!checkedPaths.has(command.path)||
             await pending())throw new Error('Import gate scope or recovery conflict');
          return kernel.execute(command,{...context,principal:actor});
        }}
      });
    })});
  }
  async function recover({principal}={}){
    if(!principalAllowed(principal,workspaceId,true))throw new Error('Elevated recovery administrator required');
    return gate(async()=>{
      if(await authorizeTrustAdmin({workspaceId,principal})!==true)throw new Error('Recovery forbidden');
      return kernel.recover();
    });
  }
  async function verifyReceipt(receipt,scope,{principal}={}){
    let copy,request;
    try{copy=structuredClone(receipt);request=structuredClone(scope);}catch{return fail('invalid_request');}
    return gate(()=>checked(copy,request,principal));
  }
  async function recordReceipt(receipt,scope,{principal}={}){
    let copy,request;
    try{copy=structuredClone(receipt);request=structuredClone(scope);}catch{return fail('invalid_request');}
    return gate(async()=>{
      if(!validScope(request,workspaceId)||!principalAllowed(principal,workspaceId))return fail('unauthorized');
      if(await authorizeHistory({...request,principal,action:'record'})!==true)return fail('forbidden');
      const result=await checked(copy,request,principal);
      if(!result.valid)return {...result,recorded:false};
      // Only valid attestations are recorded. A negative attestation is not
      // promoted. History is evidence of an observation, not current validity.
      const payload={schema_version:1,kind:'vi.receipt.observed',obligation_id:request.obligationId,
        subject_path:request.subjectPath,receipt_hash:result.receipt_hash,receipt:copy};
      // Stable ordering for retries independent of incoming JSON field order.
      payload.receipt=Object.fromEntries(Object.entries(copy).sort(([a],[b])=>a<b?-1:a>b?1:0));
      const content=JSON.stringify(payload);
      const key=KEY_PREFIX+bytesHash(Buffer.from(JSON.stringify([workspaceId,principal.id,content]))).slice(7);
      // Use the native kernel event path, including write:event authorization.
      const outcome=await kernel.execute({type:'event',workspace_id:workspaceId,path:historyPath(result.receipt_hash),
        idempotency_key:key,content},{principal});
      return {...result,recorded:outcome.success===true,event_id:outcome.event_id??null,
        ...(outcome.success?{}:{storage_error:outcome.error?.code??'unknown'})};
    });
  }
  async function readHistory(scope,{principal,limit=100}={}){
    const request=structuredClone(scope);
    if(!validScope(request,workspaceId)||!principalAllowed(principal,workspaceId))throw new Error('Invalid history scope');
    if(!Number.isInteger(limit)||limit<1||limit>1000)throw new Error('Invalid history limit');
    return gate(async()=>{
      if(await authorizeHistory({...request,principal,action:'read'})!==true)throw new Error('History forbidden');
      if(await pending())throw new Error('Pending recovery');
      const integrity=await events.verify({workspaceId,requirePostQuantum,resolveKey:requirePostQuantum ? (id, workspace, alg, seq) => alg === 'ML-DSA-87' ? resolveEventKey(id, workspace, alg, seq) : null : resolveEventKey});
      if(!integrity.ok)throw new Error('History event chain invalid');
      const records=[];
      for await(const {event} of events.replay({workspaceId})){
        const p=event.payload;
        if(event.action!=='event'||p?.kind!=='vi.receipt.observed'||p.schema_version!==1||
           p.subject_path!==request.subjectPath||p.obligation_id!==request.obligationId||
           !isDigest(p.receipt_hash)||event.subject!==historyPath(p.receipt_hash)||
           !event.idempotency_key?.startsWith(KEY_PREFIX))continue;
        records.push({event_id:event.event_id,observed_at:event.timestamp,receipt_hash:p.receipt_hash,receipt:p.receipt});
        if(records.length>limit)records.shift();
      }
      // Historical observations are deliberately not labeled current/verified.
      return {records,chain_integrity:true,signatures_verified:integrity.signatures_verified};
    });
  }
  // In-process opt-in full dedicated-vault read. No partial inventory, history,
  // external stores, deletion permission, or protection from out-of-band writers.
  // The authorization owner must supply a monotonic ACL revision.
  async function readSnapshot({principal}={}){
    const denied=reason=>({valid:false,reason,deletion_authorized:false,execution_authorized:false});
    if(typeof authorizeSnapshot!=='function')return denied('unsupported_host');
    if(!principalAllowed(principal,workspaceId))return denied('unauthorized');
    let actor;
    try{actor=structuredClone(principal);}catch{return denied('unauthorized');}
    const approval=async()=>{
      const v=await authorizeSnapshot({workspaceId,principal:structuredClone(actor),action:'read_verification_snapshot'});
      return exact(v,['allowed','acl_revision'])&&v.allowed===true&&Number.isSafeInteger(v.acl_revision)&&v.acl_revision>=0?v.acl_revision:null;
    };
    try{
      return await gate(async()=>{
        if(await pending())return denied('pending_recovery');
        const acl=await approval();
        if(acl===null)return denied('forbidden');
        const current=readState();
        if(!current)return denied('missing_trust');
        const entries=[];let total=0;
        for await(const item of vfs.inventoryPaths()){
          if(item.path.toLowerCase().startsWith(HISTORY)||item.path.toLowerCase()==='verification/history')return denied('reserved_history_path');
          if(await authorizeRead({workspaceId,principal:structuredClone(actor),path:item.path,action:'read_verification_snapshot'})!==true)return denied('forbidden');
          if(item.size>65536||(total+=item.size)>16*1024*1024)return denied('inventory_budget');
          const value=await vfs.read(item.path);
          if(!value||value.bytes.length!==item.size||bytesHash(value.bytes)!==value.hash)return denied('inventory_changed');
          entries.push({path:item.path,hash:value.hash,bytes:Buffer.from(value.bytes)});
        }
        entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
        if(await approval()!==acl||await pending())return denied('snapshot_changed');
        const snapshot_hash=bytesHash(Buffer.from(JSON.stringify(['ssss-dedicated-vault-snapshot-v1',workspaceId,current.state,acl,entries.map(e=>[e.path,e.hash])])));
        return {valid:true,scope:'dedicated_workspace_vault',workspace_id:workspaceId,entries,trust_revision:current.state.revision,acl_revision:acl,snapshot_hash,deletion_authorized:false,execution_authorized:false};
      });
    }catch{return denied('snapshot_unavailable');}
  }
  return Object.freeze({execute,recover,replaceTrustState,verifyReceipt,recordReceipt,readHistory,importBundle,readSnapshot});
}
