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
import { JsonlEventStore, createCanonicalEvent } from './events.mjs';
import { eventSigner, eventLink, verifyEventBatch, sameReplicaCheckpoint, postQuantumEventResolver, assertReplicaCheckpoint } from './event-chain.mjs';
import { createWitnessedEventCommit } from './checkpoint-witness.mjs';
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
  return validatePolicies(s.policies,workspaceId,256);
}
function validatePolicies(entries,workspaceId,limit){
  if(!Array.isArray(entries)||entries.length>limit)throw new Error('Invalid policy catalog');
  const policies=new Map();
  for(const entry of entries){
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

// Trust transitions are a distinct, purpose-bound native SSSS event stream.
// The independent witness must be provisioned for this derived workspace ID.
export function verificationTrustJournalWorkspace(workspaceId){
  if(typeof workspaceId!=='string'||!WORKSPACE.test(workspaceId)||/[\r\n]/.test(workspaceId))throw Error('Invalid trust workspace');
  return 'vi-trust-'+crypto.createHash('sha256').update(workspaceId).digest('hex');
}
function parseTrustEnvelope(stored,workspaceId){
  const legacy=stored?.schema_version===1;
  if(!legacy&&(!exact(stored,['schema_version','state','historical_policies'])||stored.schema_version!==2))throw new Error('Invalid trust envelope');
  const state=legacy?stored:stored.state,policies=validateState(state,workspaceId);
  const historical=legacy?state.policies:stored.historical_policies;
  const catalog=validatePolicies(historical,workspaceId,4096);
  if([...policies.keys()].some(h=>!catalog.has(h)))throw new Error('Active policy missing from historical catalog');
  if(!legacy&&historical.some((e,i)=>i>0&&verificationPolicyHash(historical[i-1].policy)>=verificationPolicyHash(e.policy)))throw new Error('Noncanonical historical catalog');
  return {state,policies,historical};
}
// A legacy baseline commitment is semantic and canonical: exact policy/key
// identities, state revision and all revocation/assumption sets. It does not
// claim that any pre-migration policy transition was independently witnessed.
function legacyTrustBaseline(stored,workspaceId){
  const parsed=parseTrustEnvelope(stored,workspaceId);
  const order=entries=>[...entries].sort((a,b)=>verificationPolicyHash(a.policy).localeCompare(verificationPolicyHash(b.policy)));
  const envelope={schema_version:2,state:parsed.state,historical_policies:order(parsed.historical)};
  if(Buffer.byteLength(JSON.stringify(parsed.state))>4*1024*1024||Buffer.byteLength(JSON.stringify(envelope)+'\n')>16*1024*1024)throw Error('Legacy trust envelope too large');
  const ids=entries=>order(entries).map(e=>[verificationPolicyHash(e.policy),e.public_key_der]);
  const s=parsed.state;
  const source_hash=bytesHash(Buffer.from(JSON.stringify(['ssss-legacy-trust-baseline-v1',workspaceId,s.revision,ids(s.policies),
    s.revoked_key_hashes,s.revoked_receipt_hashes,s.resolved_assumption_hashes,ids(parsed.historical)])));
  return {envelope,source_hash};
}
function nextTrustEnvelope(next,previous,workspaceId){
  validateState(next,workspaceId);
  const prior=previous?.state;
  if(next.revision!==(prior?.revision??0)+1)throw new Error('Trust revision conflict');
  for(const k of ['revoked_key_hashes','revoked_receipt_hashes']){
    if((prior?.[k]??[]).some(h=>!next[k].includes(h)))throw new Error('Revocation rollback forbidden');
  }
  if(Buffer.byteLength(JSON.stringify(next))>4*1024*1024)throw new Error('Trust state too large');
  const historical=new Map((previous?.historical??[]).map(e=>[verificationPolicyHash(e.policy),e]));
  for(const e of next.policies)historical.set(verificationPolicyHash(e.policy),e);
  if(historical.size>4096)throw new Error('Historical policy catalog limit exceeded');
  const envelope={schema_version:2,state:next,historical_policies:[...historical].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,e])=>e)};
  if(Buffer.byteLength(JSON.stringify(envelope)+'\n')>16*1024*1024)throw new Error('Trust envelope too large');
  return envelope;
}

export function createFileVerificationHost(options={}){
  const {root,workspaceId,authorizeMutation,authorizeVerification,authorizeRead,authorizeTrustAdmin,authorizeHistory,
    clock=()=>new Date().toISOString(),eventSigning,resolveEventKey,resolveBundleImport,authorizeSnapshot,authorizeHistoricalPolicies,authorizeVerificationRevision,lock,requirePostQuantum=false,trustWitness,authorizeTrustRecovery,authorizeTrustMigration}=options;
  if(typeof root!=='string'||!root||typeof workspaceId!=='string'||!WORKSPACE.test(workspaceId)||workspaceId.length>128||/[\r\n]/.test(workspaceId)||
     ![authorizeMutation,authorizeVerification,authorizeRead,authorizeTrustAdmin,authorizeHistory].every(x=>typeof x==='function'))
    throw new TypeError('Dedicated workspace root and trusted authorization callbacks required');
  if (typeof requirePostQuantum !== 'boolean') throw new TypeError('Invalid post-quantum policy');
  if (requirePostQuantum) {
    if (typeof resolveEventKey !== 'function') throw new Error('Post-quantum host requires ML-DSA-87 event signing and key resolution');
    eventSigner(eventSigning, { requirePostQuantum: true });
  }
  if(trustWitness!==undefined&&(!requirePostQuantum||typeof trustWitness?.read!=='function'||typeof trustWitness?.advance!=='function'))throw Error('Witnessed trust requires strict PQ host and independent witness');
  const directory=privateDirectory(root);
  const vaultRoot=privateDirectory(path.join(directory,'vault'));
  const eventsRoot=privateDirectory(path.join(directory,'events'));
  const statePath=path.join(directory,'trust.json');
  // Bind a dedicated directory to one workspace, including before trust is configured.
  const bindingPath=path.join(directory,'workspace.json');
  const journalWorkspace=trustWitness===undefined?null:verificationTrustJournalWorkspace(workspaceId);
  const binding=JSON.stringify(journalWorkspace?{schema_version:2,workspace_id:workspaceId,trust_journal_workspace:journalWorkspace}:{schema_version:1,workspace_id:workspaceId});
  try{writeFileSyncDurable(bindingPath,binding);fsyncDirectory(directory);}
  catch(e){if(e.code!=='EEXIST')throw e;}
  const bindingStat=fs.lstatSync(bindingPath);
  if(!bindingStat.isFile()||bindingStat.isSymbolicLink()||fs.readFileSync(bindingPath,'utf8')!==binding)throw new Error('Workspace root binding mismatch');
  const gate=fn=>withFileLock(path.join(directory,'workspace.lock'),fn,lock);
  const vfs=new FileSystemVfs(vaultRoot);
  const events=new JsonlEventStore(eventsRoot,{signing:eventSigning,requirePostQuantum});
  const trustEvents=journalWorkspace?new JsonlEventStore(privateDirectory(path.join(directory,'trust-events')),{signing:eventSigning,requirePostQuantum:true,allowWitnessedRestore:true}):null;
  const pqTrustResolver=journalWorkspace?postQuantumEventResolver(resolveEventKey):null;
  const trustCommit=journalWorkspace?createWitnessedEventCommit({
    workspaceId:journalWorkspace,store:trustEvents,resolveKey:resolveEventKey,witness:trustWitness,
    lockPath:path.join(directory,'trust-commit.lock'),
    commit:async ({envelope,actor,migrationHash=null})=>{
      if(!principalAllowed(actor,workspaceId,true)||await authorizeTrustAdmin({workspaceId,principal:structuredClone(actor)})!==true)throw Error('Trust administration forbidden');
      if(migrationHash!==null&&(typeof authorizeTrustMigration!=='function'||await authorizeTrustMigration({workspaceId,principal:structuredClone(actor),action:'import',source_hash:migrationHash,source_revision:envelope.state.revision})!==true))throw Error('Trust migration forbidden');
      const id=crypto.randomUUID(),timestamp=clock();
      if(typeof timestamp!=='string'||!Number.isFinite(Date.parse(timestamp)))throw Error('Invalid trust transition timestamp');
      const draft=createCanonicalEvent({workspace_id:journalWorkspace,event_id:id,event_type:migrationHash===null?'ssss.verification.trust.transition':'ssss.verification.trust.migration',
        action:'event',subject:'verification/trust',principal:{id:actor.id,kind:actor.kind},operation_id:id,idempotency_key:id,
        timestamp,payload:{workspace_id:workspaceId,envelope,...(migrationHash===null?{}:{source_hash:migrationHash})}});
      const event=await trustEvents.append(draft);
      return {success:true,event_id:event.event_id};
    }
  }):null;
  async function replayTrustJournal({allowPending=false,restoredRecords=[]}={}){
      if(fs.lstatSync(statePath,{throwIfNoEntry:false}))throw Error('Unwitnessed trust file cannot be used in witnessed mode');
      const head=await trustWitness.read();
      assertReplicaCheckpoint(head,journalWorkspace);
      let tail=null,current=null,pendingRecord=null,origin=null;
      const report=await trustEvents.verify({workspaceId:journalWorkspace,resolveKey:pqTrustResolver,requirePostQuantum:true});
      if(!report.ok||report.legacy||report.signatures_verified!==report.events||report.events!==(report.checkpoint?.seq??0))throw Error('Invalid local trust journal');
      const ids=new Set();
      async function* records(){
        yield* trustEvents.replay({workspaceId:journalWorkspace});
        for(const event of restoredRecords)yield {event};
      }
      for await(const {event} of records()){
        if(ids.has(event.event_id))throw Error('Duplicate trust journal event');
        ids.add(event.event_id);
        const beyond=(tail?.seq??0)>=(head?.seq??0);
        if(beyond&&(!allowPending||pendingRecord||!sameReplicaCheckpoint(tail,head)))throw Error('Unwitnessed trust journal suffix');
        const next={workspace_id:journalWorkspace,...eventLink(event)};
        const verified=verifyEventBatch({workspace_id:journalWorkspace,after:tail,end:next,events:[event]},{workspaceId:journalWorkspace,after:tail,resolveKey:pqTrustResolver});
        const record=verified.records[0],p=record.payload;
        const migration=record.event_type==='ssss.verification.trust.migration';
        if((!migration&&record.event_type!=='ssss.verification.trust.transition')||record.action!=='event'||record.subject!=='verification/trust'||
           !exact(record.principal,['id','kind'])||typeof record.principal.id!=='string'||!record.principal.id||
           !['human','agent','service','system'].includes(record.principal.kind)||typeof record.timestamp!=='string'||!Number.isFinite(Date.parse(record.timestamp))||
           !exact(p,migration?['workspace_id','envelope','source_hash']:['workspace_id','envelope'])||p.workspace_id!==workspaceId||p.envelope?.schema_version!==2)throw Error('Invalid trust journal transition');
        const parsed=parseTrustEnvelope(p.envelope,workspaceId);
        if(migration){
          if(tail||current||!isDigest(p.source_hash)||legacyTrustBaseline(p.envelope,workspaceId).source_hash!==p.source_hash)throw Error('Invalid legacy trust baseline');
          origin={kind:'legacy_unwitnessed_baseline',source_revision:parsed.state.revision,source_hash:p.source_hash};
        }else{
          const expected=nextTrustEnvelope(parsed.state,current,workspaceId);
          const identities=entries=>entries.map(e=>[verificationPolicyHash(e.policy),e.public_key_der]);
          if(JSON.stringify(identities(expected.historical_policies))!==JSON.stringify(identities(parsed.historical)))throw Error('Trust journal historical catalog mismatch');
        }
        tail=verified.checkpoint;current=parsed;
        if(beyond)pendingRecord=record;
        else if(tail.seq===head?.seq&&!sameReplicaCheckpoint(tail,head))throw Error('Trust journal checkpoint mismatch');
      }
      if((!pendingRecord&&!sameReplicaCheckpoint(tail,head))||!sameReplicaCheckpoint(await trustWitness.read(),head))throw Error('Trust journal checkpoint mismatch');
      return {head,tail,current,pendingRecord,origin};
  }
  async function readState(){
    if(journalWorkspace){
      const {current,tail,origin}=await replayTrustJournal();
      return current?{...current,trust_checkpoint:tail,trust_origin:origin}:null;
    }
    const s=fs.lstatSync(statePath,{throwIfNoEntry:false});
    if(!s)return null;
    if(!s.isFile()||s.isSymbolicLink()||s.size>16*1024*1024||(s.mode&0o077))throw new Error('Invalid trust state file');
    return parseTrustEnvelope(JSON.parse(fs.readFileSync(statePath,'utf8')),workspaceId);
  }
  async function pending(){return vfs.intentJournal().hasPending();}
  // The outer public methods hold the same gate as all participating writes
  // and trust updates for the entire resolution + signature check.
  const resolver=createVerificationContextResolver({withSnapshot:async(scope,fn)=>{
    if(await pending())throw new Error('Pending recovery');
    const current=await readState();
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
    const next=structuredClone(state),actor=structuredClone(principal);
    return gate(async()=>{
      if(!principalAllowed(actor,workspaceId,true)||await authorizeTrustAdmin({workspaceId,principal:structuredClone(actor)})!==true)throw new Error('Trust administration forbidden');
      const previous=await readState();
      const envelope=nextTrustEnvelope(next,previous,workspaceId);
      if(trustCommit){
        if(await pending())throw Error('Pending recovery');
        // The native witnessed commit rechecks administration just before append.
        await trustCommit.commit({envelope,actor});
        const observed=await readState();
        if(observed?.state.revision!==next.revision||JSON.stringify(observed.state)!==JSON.stringify(next))throw Error('Witnessed trust readback mismatch');
        return {revision:next.revision,trust_checkpoint:observed.trust_checkpoint};
      }
      const bytes=Buffer.from(JSON.stringify(envelope)+'\n');
      if(bytes.length>16*1024*1024)throw new Error('Trust envelope too large');
      const temp=path.join(directory,'.trust-'+crypto.randomUUID()+'.tmp');
      try{writeFileSyncDurable(temp,bytes);fs.renameSync(temp,statePath);fsyncDirectory(directory);}
      finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
      return {revision:next.revision};
    });
  }
  // A controlled fresh-root migration preserves the source revision and
  // revocations. The first witness event anchors the baseline prospectively.
  // Neither export nor import modifies the original legacy root.
  async function exportTrustMigration({principal}={}){
    if(journalWorkspace||typeof authorizeTrustMigration!=='function')throw Error('Legacy trust migration export unsupported');
    const actor=structuredClone(principal);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated trust administrator required');
    return gate(async()=>{
      if(await pending())throw Error('Pending workspace recovery');
      if(await authorizeTrustAdmin({workspaceId,principal:structuredClone(actor)})!==true)throw Error('Trust migration forbidden');
      const current=await readState();
      if(!current)throw Error('Missing legacy trust');
      const baseline=legacyTrustBaseline({schema_version:2,state:current.state,historical_policies:[...current.historical].sort((a,b)=>verificationPolicyHash(a.policy).localeCompare(verificationPolicyHash(b.policy)))},workspaceId);
      if(await authorizeTrustAdmin({workspaceId,principal:structuredClone(actor)})!==true||
         await authorizeTrustMigration({workspaceId,principal:structuredClone(actor),action:'export',source_hash:baseline.source_hash,source_revision:current.state.revision})!==true)throw Error('Trust migration forbidden');
      return {...structuredClone(baseline),origin:'legacy_unwitnessed_baseline'};
    });
  }
  async function importTrustMigration(baseline,{principal,expectedSourceHash}={}){
    if(!journalWorkspace||typeof authorizeTrustMigration!=='function')throw Error('Witnessed trust migration import unsupported');
    const actor=structuredClone(principal),requested=structuredClone(baseline);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated trust administrator required');
    if(!exact(requested,['envelope','source_hash','origin'])||requested.origin!=='legacy_unwitnessed_baseline'||!isDigest(expectedSourceHash)||
       requested.source_hash!==expectedSourceHash)throw Error('Invalid legacy trust migration');
    const checked=legacyTrustBaseline(requested.envelope,workspaceId);
    if(checked.source_hash!==expectedSourceHash)throw Error('Legacy trust baseline digest mismatch');
    return gate(async()=>{
      if(await pending())throw Error('Pending workspace recovery');
      if(await readState())throw Error('Trust migration requires empty witnessed journal');
      await trustCommit.commit({envelope:checked.envelope,actor,migrationHash:expectedSourceHash});
      const observed=await readState();
      if(!observed||observed.state.revision!==checked.envelope.state.revision||observed.trust_origin?.source_hash!==expectedSourceHash)throw Error('Trust migration readback mismatch');
      return {revision:observed.state.revision,trust_checkpoint:observed.trust_checkpoint,trust_origin:observed.trust_origin};
    });
  }
  // Recovery is not a new trust grant. It can acknowledge exactly one
  // already-signed, fully replayed transition under separate owner approval.
  // Truncated, forked, malformed and multi-event suffixes remain blocked.
  async function trustRecoveryPlan({principal}={}){
    if(!journalWorkspace||typeof authorizeTrustRecovery!=='function')throw Error('Trust recovery unsupported');
    const actor=structuredClone(principal);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated recovery administrator required');
    return gate(async()=>{
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'inspect'})!==true)throw Error('Trust recovery forbidden');
      if(await pending())throw Error('Pending workspace recovery');
      const {head,tail,current,pendingRecord}=await replayTrustJournal({allowPending:true});
      const plan=pendingRecord?{workspace_id:workspaceId,previous:head,next:tail,event_id:pendingRecord.event_id,event_type:pendingRecord.event_type,source_hash:pendingRecord.payload.source_hash??null,trust_revision:current.state.revision}:null;
      return {status:plan?'pending_acknowledgement':'consistent',checkpoint:head,plan};
    });
  }
  async function reconcileTrustCommit(plan,{principal}={}){
    if(!journalWorkspace||typeof authorizeTrustRecovery!=='function')throw Error('Trust recovery unsupported');
    const actor=structuredClone(principal),requested=structuredClone(plan);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated recovery administrator required');
    if(!exact(requested,['workspace_id','previous','next','event_id','event_type','source_hash','trust_revision'])||requested.workspace_id!==workspaceId||
       !Number.isSafeInteger(requested.trust_revision)||requested.trust_revision<1||typeof requested.event_id!=='string'||!requested.event_id)throw Error('Invalid trust recovery plan');
    assertReplicaCheckpoint(requested.previous,journalWorkspace);
    assertReplicaCheckpoint(requested.next,journalWorkspace);
    if(!requested.next||requested.next.seq!==(requested.previous?.seq??0)+1)throw Error('Invalid trust recovery progression');
    return gate(async()=>{
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'inspect'})!==true)throw Error('Trust recovery forbidden');
      if(await pending())throw Error('Pending workspace recovery');
      const {head,tail,current,pendingRecord}=await replayTrustJournal({allowPending:true});
      if(!pendingRecord||pendingRecord.event_id!==requested.event_id||pendingRecord.event_type!==requested.event_type||(pendingRecord.payload.source_hash??null)!==requested.source_hash||current.state.revision!==requested.trust_revision||
         !sameReplicaCheckpoint(head,requested.previous)||!sameReplicaCheckpoint(tail,requested.next))throw Error('Trust recovery plan conflict');
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'acknowledge',plan:structuredClone(requested)})!==true)throw Error('Trust recovery forbidden');
      // The independent witness performs its own exact compare-and-swap.
      if(!sameReplicaCheckpoint(await trustWitness.read(),head)||await trustWitness.advance(head,tail,pendingRecord)!==true)throw Error('Trust recovery acknowledgement unavailable');
      const observed=await readState();
      if(!observed||!sameReplicaCheckpoint(observed.trust_checkpoint,tail))throw Error('Trust recovery readback mismatch');
      return {status:'reconciled',trust_checkpoint:tail,revision:observed.state.revision};
    });
  }
  // Read-only inventory of missing acknowledged records. The owner obtains
  // the original signed suffix from its independently administered replica.
  async function trustRestorePlan({principal}={}){
    if(!journalWorkspace||typeof authorizeTrustRecovery!=='function')throw Error('Trust recovery unsupported');
    const actor=structuredClone(principal);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated recovery administrator required');
    return gate(async()=>{
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'inspect'})!==true)throw Error('Trust recovery forbidden');
      if(await pending())throw Error('Pending workspace recovery');
      if(fs.lstatSync(statePath,{throwIfNoEntry:false}))throw Error('Unwitnessed trust file cannot be used in witnessed mode');
      const head=await trustWitness.read();
      assertReplicaCheckpoint(head,journalWorkspace);
      const report=await trustEvents.verify({workspaceId:journalWorkspace,resolveKey:pqTrustResolver,requirePostQuantum:true});
      if(!report.ok||report.legacy||report.signatures_verified!==report.events||report.events!==(report.checkpoint?.seq??0))throw Error('Invalid local recovery prefix');
      if(!sameReplicaCheckpoint(await trustWitness.read(),head))throw Error('Trust restoration checkpoint changed');
      if(sameReplicaCheckpoint(report.checkpoint,head)){
        await readState();
        return {status:'consistent',checkpoint:head,plan:null};
      }
      if(!head||(report.checkpoint?.seq??0)>=head.seq)throw Error('Local trust journal is not a missing suffix');
      return {status:'missing_acknowledged_records',checkpoint:head,plan:{workspace_id:workspaceId,after:report.checkpoint,end:head,missing:head.seq-(report.checkpoint?.seq??0)}};
    });
  }
  async function restoreTrustJournal(batch,{principal}={}){
    if(!journalWorkspace||typeof authorizeTrustRecovery!=='function')throw Error('Trust recovery unsupported');
    const actor=structuredClone(principal),input=structuredClone(batch);
    if(!principalAllowed(actor,workspaceId,true))throw Error('Elevated recovery administrator required');
    if(!input||input.workspace_id!==journalWorkspace||!Array.isArray(input.events)||!input.events.length||input.more===true)throw Error('Complete acknowledged recovery suffix required');
    assertReplicaCheckpoint(input.after,journalWorkspace);
    assertReplicaCheckpoint(input.end,journalWorkspace);
    return gate(async()=>{
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'inspect'})!==true)throw Error('Trust recovery forbidden');
      if(await pending())throw Error('Pending workspace recovery');
      const head=await trustWitness.read();
      assertReplicaCheckpoint(head,journalWorkspace);
      if(!head||!sameReplicaCheckpoint(input.end,head))throw Error('Recovery suffix must reach exact witnessed checkpoint');
      const report=await trustEvents.verify({workspaceId:journalWorkspace,resolveKey:pqTrustResolver,requirePostQuantum:true});
      if(!report.ok||report.legacy||report.signatures_verified!==report.events||!sameReplicaCheckpoint(report.checkpoint,input.after))throw Error('Invalid local recovery prefix');
      const verified=verifyEventBatch(input,{workspaceId:journalWorkspace,after:report.checkpoint,resolveKey:pqTrustResolver});
      // Replay all candidate trust transitions before writing any record.
      const candidate=await replayTrustJournal({restoredRecords:verified.records});
      if(!sameReplicaCheckpoint(candidate.head,head)||!sameReplicaCheckpoint(candidate.tail,head))throw Error('Trust restoration checkpoint changed');
      const plan={workspace_id:workspaceId,after:report.checkpoint,end:head,missing:verified.records.length};
      if(await authorizeTrustRecovery({workspaceId,principal:structuredClone(actor),action:'restore',plan:structuredClone(plan)})!==true)throw Error('Trust recovery forbidden');
      if(!sameReplicaCheckpoint(await trustWitness.read(),head))throw Error('Trust restoration checkpoint changed');
      const restored=await trustEvents.restoreWitnessedBatch(input,{workspaceId:journalWorkspace,resolveKey:pqTrustResolver,expectedCheckpoint:head});
      const observed=await readState();
      if(!observed||!sameReplicaCheckpoint(observed.trust_checkpoint,head))throw Error('Trust restoration readback mismatch');
      return {status:'restored',appended:restored.appended,trust_checkpoint:head,revision:observed.state.revision};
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
        current=await readState();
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
  // Scope-bound read-time revision fence. All participating VFS and trust
  // mutations share this gate. ACL epoch/revision comes from the authorization
  // owner, not the request. The signed local data checkpoint detects ABA writes.
  // It is not an independent data witness or a lease after this call returns.
  async function verifyReceiptAtRevision(receipt,scope,{principal,expectedRevision}={}){
    if(typeof authorizeVerificationRevision!=='function'||typeof resolveEventKey!=='function')return fail('unsupported_host');
    if(expectedRevision!==undefined&&!isDigest(expectedRevision))return fail('invalid_request');
    let copy,request,actor;
    try{copy=structuredClone(receipt);request=structuredClone(scope);actor=structuredClone(principal);}catch{return fail('invalid_request');}
    if(!validScope(request,workspaceId)||!principalAllowed(actor,workspaceId))return fail('unauthorized');
    const fixedScope={workspaceId,subjectPath:request.subjectPath,obligationId:request.obligationId};
    const observe=async()=>{
      if(await pending()||await authorizeVerification({...fixedScope,principal:structuredClone(actor)})!==true)return null;
      const grant=await authorizeVerificationRevision({...fixedScope,principal:structuredClone(actor),action:'read_verification_revision'});
      if(!exact(grant,['allowed','epoch','acl_revision'])||grant.allowed!==true||typeof grant.epoch!=='string'||
         !/^[A-Za-z0-9_-]{1,128}$/.test(grant.epoch)||!Number.isSafeInteger(grant.acl_revision)||grant.acl_revision<0)return null;
      const current=await readState();
      const chain=await events.verify({workspaceId,requirePostQuantum,resolveKey:requirePostQuantum?postQuantumEventResolver(resolveEventKey):resolveEventKey});
      if(!current||!chain.ok||chain.legacy||!chain.checkpoint||chain.signatures_verified!==chain.events||chain.events!==chain.checkpoint.seq)return null;
      if(await pending()||(current.trust_checkpoint&&!sameReplicaCheckpoint(await trustWitness.read(),current.trust_checkpoint)))return null;
      const revision=bytesHash(Buffer.from(JSON.stringify(['ssss-verification-revision-v1',fixedScope,actor.id,actor.kind,
        grant.epoch,grant.acl_revision,chain.checkpoint,current.state,current.trust_checkpoint??null,current.trust_origin??null])));
      return {revision,trust_provenance:current.trust_checkpoint?'witnessed':'local_unwitnessed',data_provenance:'local_signed_chain'};
    };
    try{return await gate(async()=>{
      const first=await observe();
      if(!first)return fail('revision_unavailable');
      if(expectedRevision!==undefined&&first.revision!==expectedRevision)return fail('revision_changed');
      const result=await checked(copy,fixedScope,structuredClone(actor));
      const last=await observe();
      if(!last||last.revision!==first.revision)return fail('revision_changed');
      return result.valid?{...result,...last,revision_scope:'participating_workspace',execution_authorized:false}:result;
    });}catch{return fail('revision_unavailable');}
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
  async function readSnapshot({principal,includeHistoricalPolicies=false}={}){
    const denied=reason=>({valid:false,reason,deletion_authorized:false,execution_authorized:false});
    if(typeof includeHistoricalPolicies!=='boolean')return denied('invalid_request');
    if(typeof authorizeSnapshot!=='function'||(includeHistoricalPolicies&&typeof authorizeHistoricalPolicies!=='function'))return denied('unsupported_host');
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
        const archiveAllowed=async()=>!includeHistoricalPolicies||await authorizeHistoricalPolicies({workspaceId,principal:structuredClone(actor),action:'read_historical_policies'})===true;
        if(!await archiveAllowed())return denied('forbidden');
        const current=await readState();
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
        if(!await archiveAllowed()||await approval()!==acl||await pending())return denied('snapshot_changed');
        if(current.trust_checkpoint&&!sameReplicaCheckpoint(await trustWitness.read(),current.trust_checkpoint))return denied('snapshot_changed');
        const historical=includeHistoricalPolicies?structuredClone(current.historical):null;
        const snapshot_hash=bytesHash(Buffer.from(JSON.stringify([current.trust_checkpoint?'ssss-dedicated-vault-snapshot-v3':'ssss-dedicated-vault-snapshot-v2',workspaceId,current.state,acl,entries.map(e=>[e.path,e.hash]),historical,...(current.trust_checkpoint?[current.trust_checkpoint,current.trust_origin]:[])])));
        return {valid:true,scope:'dedicated_workspace_vault',workspace_id:workspaceId,entries,trust_revision:current.state.revision,acl_revision:acl,snapshot_hash,...(historical?{historical_policies:historical,historical_only:true,...(current.trust_checkpoint?{trust_checkpoint:current.trust_checkpoint,...(current.trust_origin?{trust_origin:current.trust_origin}:{})}:{})}:{}),deletion_authorized:false,execution_authorized:false};
      });
    }catch{return denied('snapshot_unavailable');}
  }
  return Object.freeze({execute,recover,replaceTrustState,verifyReceipt,verifyReceiptAtRevision,recordReceipt,readHistory,importBundle,readSnapshot,trustRecoveryPlan,reconcileTrustCommit,exportTrustMigration,importTrustMigration,trustRestorePlan,restoreTrustJournal});
}
