/** Experimental native records and read-time dependency validation.
 * No verifier execution, truth promotion, or authorization from records.
 */
import { readFileSync } from 'node:fs';
import { createValidator } from './validator.mjs';
import { isSafeDocumentPath } from './registry.mjs';
import { bytesHash } from './vfs.mjs';
import { verificationPolicyHash } from './verification-receipt.mjs';

const extension = JSON.parse(readFileSync(new URL('../registry/experimental/verification.json', import.meta.url), 'utf8'));
const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const kinds = new Set(['formal','empirical','semantic','provenance']);
const types = new Set(['assertion','assumption','evidence','dependency','obligation']);
const base = ['type','title','description','timestamp','record_id','workspace_id','record_version'];
const exact = (o, keys) => !!o && Object.getPrototypeOf(o) === Object.prototype &&
  Object.keys(o).length === keys.length && keys.every(k=>Object.hasOwn(o,k));
const text = x => typeof x === 'string' && x.trim().length > 0;
const hash = x => typeof x === 'string' && digest.test(x) && x.length === 71;
const identifier = x => typeof x === 'string' && id.test(x) && x.length <= 128 && !/[\r\n]/.test(x);
const artifact = x => typeof x === 'string' && x.length <= 1024 && isSafeDocumentPath(x) && !/[\x00-\x1f\x7f]/.test(x);
export function verificationRecordPath(kind, recordId) {
  if (!types.has(kind) || !identifier(recordId)) throw new TypeError('Invalid verification record identity');
  return 'verification/'+kind+'/'+recordId+'.md';
}
function typedPath(path, kind) {
  if (!artifact(path) || !path.startsWith('verification/'+kind+'/') || !path.endsWith('.md')) return false;
  const name=path.slice(('verification/'+kind+'/').length,-3);
  return identifier(name) && verificationRecordPath(kind,name)===path;
}
function pins(value, kind) {
  return Array.isArray(value) && value.length <= 4096 && Array.from(value).every((entry,i)=>
    exact(entry,['ref','hash']) && typedPath(entry.ref,kind) && hash(entry.hash) &&
    (!i || value[i-1].ref < entry.ref));
}
function validateRecord({data, definition}) {
  if (definition.registry !== 'vi') return [];
  const kind=definition.qualified_type.slice(3);
  const errors=[];
  const issue=(field,message)=>errors.push({field,issue:message});
  const required=extension.document_primitives[definition.qualified_type]?.required_fields;
  if (!required || !types.has(kind)) return [{field:'type',issue:'Unknown verification record'}];
  const allowed=[...new Set([...base,...required])];
  if (!exact(data,allowed)) issue('frontmatter','Verification records require exactly declared fields');
  if (data.type !== definition.qualified_type || data.record_version !== 1 ||
      !identifier(data.record_id) || !identifier(data.workspace_id)) issue('record_id','Invalid identity or version');
  if (![data.title,data.description,data.timestamp].every(text)) issue('frontmatter','Required metadata must be nonempty strings');
  if (kind==='assertion' || kind==='assumption') {
    if(!text(data.statement)) issue('statement','Nonempty assertion or assumption text required');
  }
  if(kind==='assertion' && (!artifact(data.subject_ref) || !hash(data.subject_hash))) issue('subject_ref','Invalid subject pin');
  if(kind==='evidence' || kind==='dependency') {
    if(!artifact(data.artifact_ref) || !hash(data.artifact_hash)) issue('artifact_ref','Invalid artifact pin');
  }
  if(kind==='evidence' && !kinds.has(data.evidence_kind)) issue('evidence_kind','Invalid evidence kind');
  if(kind==='obligation') {
    if(!typedPath(data.assertion_ref,'assertion') || !hash(data.assertion_hash)) issue('assertion_ref','Invalid assertion pin');
    if(!typedPath(data.evidence_ref,'evidence') || !hash(data.evidence_hash)) issue('evidence_ref','Invalid evidence pin');
    if(!hash(data.policy_hash)) issue('policy_hash','Invalid policy pin');
    if(!pins(data.assumptions,'assumption')) issue('assumptions','Assumption pins must be unique and path-sorted');
  }
  if((kind==='obligation' || kind==='dependency') && !pins(data.dependencies,'dependency')) issue('dependencies','Dependency pins must be unique and path-sorted');
  return errors;
}
/** Explicit opt-in; default core registry and legacy conformance stay unchanged. */
export function createVerificationValidator(options={}) {
  const { extensions=[], validateExtension, registrySet, ...rest }=options;
  if(registrySet) throw new TypeError('Compose the verification registry through extensions');
  return createValidator({...rest,extensions:[...extensions,structuredClone(extension)],
    validateExtension:args=>[...validateRecord(args),...(validateExtension?.(args)||[])]});
}

/** A host supplies a consistent, read-authorized snapshot and independent trust
 * lookup. A plain VFS read loop is NOT a consistent snapshot. No receipt fields
 * are passed in; every expected digest comes from the authorized snapshot.
 * Read-time invalidation: any missing/changed pin prevents acceptance.
 */
export function createVerificationContextResolver({withSnapshot}={}) {
  if(typeof withSnapshot!=='function') throw new TypeError('Authorized snapshot provider required');
  const validator=createVerificationValidator();
  return async scope=>withSnapshot(scope,async snapshot=>{
    if(!snapshot || typeof snapshot.readAuthorized!=='function' || typeof snapshot.resolveTrust!=='function') throw new Error('Incomplete authorized snapshot');
    const cache=new Map(), visited=new Set(), visiting=new Set(), dependencies=new Set();
    let totalBytes=0;
    const read=async path=>{
      if(!artifact(path)) throw new Error('Invalid reference');
      if(cache.has(path)) return cache.get(path);
      if(cache.size>=4096) throw new Error('Snapshot reference budget exceeded');
      const raw=await snapshot.readAuthorized(path);
      if(!Buffer.isBuffer(raw)) throw new Error('Reference unavailable or unauthorized');
      if(raw.length>16*1024*1024 || (totalBytes+=raw.length)>64*1024*1024) throw new Error('Snapshot byte budget exceeded');
      const bytes=Buffer.from(raw);
      const entry={bytes,hash:bytesHash(bytes)};
      cache.set(path,entry);
      return entry;
    };
    const pinned=async(path,expected)=>{
      const entry=await read(path);
      if(entry.hash!==expected) throw new Error('Stale reference');
      return entry;
    };
    const record=async(path,kind,expected)=>{
      if(!typedPath(path,kind)) throw new Error('Invalid record path');
      const entry=expected===undefined?await read(path):await pinned(path,expected);
      const content=new TextDecoder('utf-8',{fatal:true}).decode(entry.bytes);
      const v=validator.validateDocument(content);
      if(!v.valid || v.type!=='vi:'+kind || v.data.workspace_id!==scope.workspaceId ||
         path!==verificationRecordPath(kind,v.data.record_id)) throw new Error('Invalid or foreign record');
      return {...entry,data:v.data};
    };
    const walk=async(pin,depth)=>{
      if(depth>64 || visiting.has(pin.ref)) throw new Error('Dependency depth or cycle');
      // Check every incoming pin, even if the node was visited along another edge.
      const node=await record(pin.ref,'dependency',pin.hash);
      if(visited.has(pin.ref)) return;
      visiting.add(pin.ref);
      await pinned(node.data.artifact_ref,node.data.artifact_hash);
      dependencies.add(node.hash);
      for(const child of node.data.dependencies) await walk(child,depth+1);
      visiting.delete(pin.ref);
      visited.add(pin.ref);
    };
    const obligation=await record(verificationRecordPath('obligation',scope.obligationId),'obligation');
    const o=obligation.data;
    const assertion=await record(o.assertion_ref,'assertion',o.assertion_hash);
    const evidence=await record(o.evidence_ref,'evidence',o.evidence_hash);
    if(assertion.data.subject_ref!==scope.subjectPath) throw new Error('Subject scope mismatch');
    const subject=await pinned(scope.subjectPath,assertion.data.subject_hash);
    await pinned(evidence.data.artifact_ref,evidence.data.artifact_hash);
    dependencies.add(obligation.hash);
    for(const pin of o.dependencies) await walk(pin,1);
    const assumptions=new Set();
    for(const pin of o.assumptions) assumptions.add((await record(pin.ref,'assumption',pin.hash)).hash);
    const assumptionHashes=[...assumptions].sort();
    // Trust is supplied by the host (not by a status flag in a document).
    const trust=await snapshot.resolveTrust({policyHash:o.policy_hash,assumptionHashes:Object.freeze(assumptionHashes.slice())});
    if(!trust || trust.policy?.workspace_id!==scope.workspaceId ||
       trust.policy?.evidence_kind!==evidence.data.evidence_kind ||
       verificationPolicyHash(trust.policy)!==o.policy_hash) throw new Error('Trust policy unavailable or changed');
    return {policy:trust.policy,publicKey:trust.publicKey,requirePostQuantum:trust.requirePostQuantum,
      key_revoked:trust.key_revoked,revoked_receipt_hashes:trust.revoked_receipt_hashes,
      resolved_assumption_hashes:trust.resolved_assumption_hashes,
      subject_hash:subject.hash,assertion_hash:assertion.hash,evidence_hash:evidence.hash,
      dependency_hashes:[...dependencies].sort(),assumption_hashes:assumptionHashes};
  });
}
