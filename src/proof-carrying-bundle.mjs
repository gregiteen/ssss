/** Experimental detached UCW receipt transport. No proof execution here. */
import { bytesHash } from './vfs.mjs';
import { loadRegistries, createRegistryLock, resolvePrimitiveDefinition, resolvePortability } from './registry.mjs';
import { parseDocument } from './frontmatter.mjs';
import { validateBundleAgainstSchema } from './schema-validator.mjs';
import { validateBundle, provisionBundle, importBundle } from './bundle.mjs';
import { verifyVerificationReceipt } from './verification-receipt.mjs';

const MAX_BUNDLE=64*1024*1024, MAX_EVIDENCE=16*1024*1024;
const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x)&&x.length===71;
const fail=reason=>({valid:false,accepted:false,reason});
const exact=(o,keys)=>!!o&&Object.getPrototypeOf(o)===Object.prototype&&
 Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
function bytes(value,max){
 if(!Buffer.isBuffer(value)||!value.length||value.length>max)throw new Error('Invalid transport bytes');
 return Buffer.from(value);
}
function canonical(value,depth=0){
 if(depth>64)throw new Error('JSON depth exceeded');
 if(value===null||typeof value==='boolean'||typeof value==='string')return JSON.stringify(value);
 if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(v=>canonical(v,depth+1)).join(',')+']';
 if(value&&Object.getPrototypeOf(value)===Object.prototype)
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k],depth+1)).join(',')+'}';
 throw new Error('Unsupported JSON value');
}
function planHash(plan,workspaceId,registryHash,parameters,pathPrefix,expectedHashes){
 return bytesHash(Buffer.from(canonical(['ssss-ucw-import-plan-v1',workspaceId,registryHash,parameters,pathPrefix,expectedHashes,plan]),'utf8'));
}
/** Compute exact receipt bindings before signing. No writes or execution.
 * V1 deliberately rejects external bundle dependencies until closed-graph
 * resolution is independently checked. Existing internal document refs are
 * checked by the bundle validator. The registry is host-installed, not carried.
 */
export function prepareProofBundle(bundleBytes,evidenceBytes,options={}){
 const raw=bytes(bundleBytes,MAX_BUNDLE), evidence=bytes(evidenceBytes,MAX_EVIDENCE);
 const {workspaceId,registryDir,parameters={},pathPrefix='',expectedHashes={}}=options;
 if(typeof workspaceId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspaceId)||/[\r\n]/.test(workspaceId))
  throw new Error('Trusted target workspace required');
 const bundle=JSON.parse(decoder.decode(raw));
 canonical(bundle); // reject excessive nesting before schema traversal
 if(!validateBundleAgainstSchema(bundle).valid)throw new Error('Invalid bundle schema');
 if(bundle.files.length>4096)throw new Error('Bundle file count exceeded');
 if(bundle.manifest.dependencies?.bundles?.length)throw new Error('External bundle dependencies unsupported in v1');
 const paths=new Set();
 for(const f of bundle.files){
  // V1 portable names avoid filesystem case-folding and normalization aliases.
  if(!/^[A-Za-z0-9_-][A-Za-z0-9._/-]*\.md$/.test(f.path)||
     f.path.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')||p.endsWith('.'))||
     paths.has(f.path.toLowerCase()))throw new Error('Ambiguous or unsafe portable path');
  paths.add(f.path.toLowerCase());
 }
 const declared=bundle.manifest.required_extensions;
 const registry=loadRegistries(registryDir,declared.length?{only:declared}:{});
 const registryHash=createRegistryLock(registry).integrity;
 // Resolve qualified and aliased primitive names explicitly. Do not rely on
 // a direct registry Map lookup for portability.
 if(bundle.manifest.export_profile!=='backup'){
  for(const f of bundle.files){
   const data=parseDocument(f.content).data;
   const def=resolvePrimitiveDefinition(registry,data.type);
   // V1 excludes untyped index/log metadata from public transport.
   if(!def||resolvePortability(def,data)==='tenant_private')throw new Error('Private or untyped public bundle record');
   if(resolvePortability(def,data)==='resource_bound'){
    const binds=def.resource?.binds||[];
    if(!binds.length||binds.some(k=>data[k]!=='REQUIREMENT'))throw new Error('Resource-bound value in public bundle');
   }
  }
 }
 const validation=validateBundle(bundle,{registryDir});
 if(!validation.valid)throw new Error('Invalid bundle content or portability');
 const result=provisionBundle(bundle,{workspaceId,registryDir,parameters:structuredClone(parameters),
   pathPrefix,expectedHashes:structuredClone(expectedHashes),dryRun:false});
 if(!result.ok||result.plan.length!==bundle.files.length)throw new Error('Unresolved or invalid import plan');
 const targets=new Set();
 for(const e of result.plan){
  if(!/^[A-Za-z0-9_-][A-Za-z0-9._/-]*\.md$/.test(e.path)||
     e.path.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')||p.endsWith('.'))||
     targets.has(e.path.toLowerCase())||e.workspace_id!==workspaceId||e.type!=='operation'||e.dry_run!==false)
   throw new Error('Ambiguous or unsafe import target');
  targets.add(e.path.toLowerCase());
  // Require an explicit independently obtained destination precondition.
  if(!Object.hasOwn(expectedHashes,e.path)||!Object.hasOwn(e,'expected_before_hash')||e.expected_before_hash!==expectedHashes[e.path]||!(e.expected_before_hash===null||digest(e.expected_before_hash)))
   throw new Error('Missing destination precondition');
 }
 const plan=structuredClone(result.plan);
 const planDigest=planHash(plan,workspaceId,registryHash,parameters,pathPrefix,expectedHashes);
 const manifest={schema_version:1,bundle_hash:bytesHash(raw),evidence_hash:bytesHash(evidence),
  registry_hash:registryHash,plan_hash:planDigest,workspace_id:workspaceId};
 return {manifest,plan,dependency_hashes:[...new Set([registryHash,planDigest])].sort()};
}
/** V2 resolves a closed, required dependency graph from supplied raw bytes.
 * Each node is validated/provisioned with the existing single-bundle pipeline.
 * The detached graph binds original bytes, versions, edges and registry locks.
 */
export function prepareProofBundleGraph(bundleBytes,evidenceBytes,options={}){
 const root=bytes(bundleBytes,MAX_BUNDLE), evidence=bytes(evidenceBytes,MAX_EVIDENCE);
 const supplied=options.dependencyBundles??{};
 if(!supplied||Object.getPrototypeOf(supplied)!==Object.prototype||Object.keys(supplied).length>128)throw new Error('Invalid dependency pool');
 const nodes=new Map(), active=new Set(), done=new Set(), graph=[], plan=[], targets=new Set();
 let totalBytes=0;
 const decode=raw=>{
  totalBytes+=raw.length;
  if(totalBytes>MAX_BUNDLE)throw new Error('Aggregate bundle byte budget exceeded');
  const value=JSON.parse(decoder.decode(raw));canonical(value);
  if(!validateBundleAgainstSchema(value).valid)throw new Error('Invalid dependency schema');
  return value;
 };
 const rootBundle=decode(root);
 const profile=rootBundle.manifest.export_profile;
 const validName=s=>typeof s==='string'&&s.length>0&&s.length<=256&&!/[\x00-\x1f\x7f]/.test(s);
 function add(raw,bundle){
  const name=bundle.manifest.name;
  if(!validName(name)||!validName(bundle.manifest.version))throw new Error('Invalid dependency identity');
  if(nodes.has(name))throw new Error('Duplicate dependency identity');
  if(profile!=='backup'&&bundle.manifest.export_profile==='backup')throw new Error('Private dependency in public bundle graph');
  nodes.set(name,{raw,bundle});
 }
 add(root,rootBundle);
 for(const [key,value] of Object.entries(supplied)){
  const raw=bytes(value,MAX_BUNDLE), bundle=decode(raw);
  if(key!==bundle.manifest.name)throw new Error('Dependency name mismatch');
  add(raw,bundle);
 }
 function visit(name,depth){
  if(depth>32||active.has(name))throw new Error('Dependency depth or cycle');
  if(done.has(name))return;
  const node=nodes.get(name);
  if(!node)throw new Error('Missing required dependency');
  active.add(name);
  const declarations=node.bundle.manifest.dependencies?.bundles??[];
  const edges=new Map();
  for(const d of declarations){
   const id=d.name??d.id;
   if(!validName(id)||(d.id&&d.name&&d.id!==d.name)||edges.has(id))throw new Error('Ambiguous dependency declaration');
   const mode=d.installMode??'required';
   if(mode!=='required')throw new Error('Optional dependency selection unsupported in v2');
   const child=nodes.get(id);
   if(!child||!d.version||child.bundle.manifest.version!==d.version)throw new Error('Missing or version-mismatched dependency');
   edges.set(id,d.version);
  }
  for(const id of [...edges.keys()].sort())visit(id,depth+1);
  // Only the local planning copy omits external declarations: the ORIGINAL
  // transport bytes and every edge remain independently pinned below.
  const local=structuredClone(node.bundle);
  if(local.manifest.dependencies)delete local.manifest.dependencies.bundles;
  const checked=prepareProofBundle(Buffer.from(JSON.stringify(local)),evidence,options);
  for(const envelope of checked.plan){
   const lower=envelope.path.toLowerCase();
   if(targets.has(lower)||plan.length>=4096)throw new Error('Duplicate graph target or file budget exceeded');
   targets.add(lower);plan.push(envelope);
  }
  graph.push({name,version:node.bundle.manifest.version,bundle_hash:bytesHash(node.raw),
   registry_hash:checked.manifest.registry_hash,dependencies:[...edges].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([name,version])=>({name,version}))});
  active.delete(name);done.add(name);
 }
 visit(rootBundle.manifest.name,0);
 if(done.size!==nodes.size)throw new Error('Unreferenced dependency bundle');
 // Detect file/directory path collisions before the engine is called.
 for(const target of targets){
  const parts=target.split('/');
  for(let i=1;i<parts.length;i++)if(targets.has(parts.slice(0,i).join('/')))throw new Error('Conflicting target path');
 }
 const graphHash=bytesHash(Buffer.from(canonical(['ssss-ucw-graph-v2',graph])));
 const {workspaceId,parameters={},pathPrefix='',expectedHashes={}}=options;
 const planDigest=bytesHash(Buffer.from(canonical(['ssss-ucw-import-plan-v2',workspaceId,graphHash,parameters,pathPrefix,expectedHashes,plan])));
 const manifest={schema_version:2,bundle_hash:bytesHash(root),evidence_hash:bytesHash(evidence),graph_hash:graphHash,plan_hash:planDigest,workspace_id:workspaceId};
 return {manifest,plan,graph,dependency_hashes:[...new Set([graphHash,planDigest,...graph.flatMap(n=>[n.bundle_hash,n.registry_hash])])].sort()};
}

/** Trusted options/context must come from the integrating host, never the sidecar.
 * Sidecar is detached: the original UCW format is unchanged. */
export function verifyProofBundle(bundleBytes,evidenceBytes,sidecar,options,trust){
 if(sidecar==null)return {...fail('unverified_legacy'),status:'unverified'};
 try{
  if(!exact(sidecar,['manifest','receipt']))return fail('invalid_sidecar');
  const version=sidecar.manifest?.schema_version;
  if(![1,2].includes(version)||!exact(sidecar.manifest,['schema_version','bundle_hash','evidence_hash',version===2?'graph_hash':'registry_hash','plan_hash','workspace_id']))return fail('invalid_sidecar');
  if(options?.requiredTransportVersion!==undefined&&options.requiredTransportVersion!==version)return fail('unsupported_transport');
  const prepared=version===2?prepareProofBundleGraph(bundleBytes,evidenceBytes,options):prepareProofBundle(bundleBytes,evidenceBytes,options);
  if(canonical(prepared.manifest)!==canonical(sidecar.manifest))return fail('transport_binding_mismatch');
  if(!trust||!digest(trust.assertion_hash)||trust.policy?.workspace_id!==options.workspaceId||
     !digest(trust.expected_policy_hash)||sidecar.receipt?.policy_hash!==trust.expected_policy_hash||
     !Array.isArray(trust.assumption_hashes))return fail('missing_trusted_context');
  const result=verifyVerificationReceipt(sidecar.receipt,{...trust,
   subject_hash:prepared.manifest.bundle_hash,evidence_hash:prepared.manifest.evidence_hash,
   dependency_hashes:prepared.dependency_hashes});
  return {...result,status:result.accepted?'attested':'unverified',...(result.accepted?{manifest:prepared.manifest,plan:prepared.plan}:{})};
 }catch{return fail('invalid_transport');}
}
/** Opt-in gate. The host owns the lock, ACL, trusted snapshot, and engine.
 * Legacy import remains separate. A successful result is not atomic rollback,
 * permission for external provisioning steps, or independent proof replay.
 */
export async function importProofBundle(input,{withImportGate}={}){
 if(typeof withImportGate!=='function')return {...fail('unsupported_host'),committed:0};
 let copy;
 try{copy={bundleBytes:bytes(input.bundleBytes,MAX_BUNDLE),evidenceBytes:bytes(input.evidenceBytes,MAX_EVIDENCE),
  sidecar:structuredClone(input.sidecar)};}catch{return {...fail('invalid_transport'),committed:0};}
 return withImportGate(async host=>{
  if(!host||host.authorized!==true||!host.engine||typeof host.vaultRoot!=='string')return {...fail('forbidden'),committed:0};
  const verified=verifyProofBundle(copy.bundleBytes,copy.evidenceBytes,copy.sidecar,host.options,host.trust);
  if(!verified.accepted)return {...verified,committed:0};
  // Optional host-level authorization of the exact full signed plan. The
  // dedicated file host uses this to check every mutation before any write.
  if(host.authorizePlan!==undefined){
   try{
    if(typeof host.authorizePlan!=='function'||await host.authorizePlan(structuredClone(verified.plan))!==true)
     return {...fail('forbidden'),committed:0};
   }catch{return {...fail('forbidden'),committed:0};}
  }
  // Independently read every target under the same trusted writer gate.
  // Explicit absence is distinct from denied/unavailable reads. The native
  // engine intentionally permits identical-content no-ops on stale CAS;
  // verified import instead requires every signed precondition to match.
  if(typeof host.readAuthorizedTarget!=='function')return {...fail('unsupported_host'),committed:0};
  let inspectedBytes=0;
  for(const envelope of verified.plan){
   let target;
   try{target=await host.readAuthorizedTarget({workspaceId:envelope.workspace_id,path:envelope.path});}
   catch{return {...fail('target_unavailable'),committed:0};}
   if(!exact(target,['authorized','bytes'])||target.authorized!==true||
      !(target.bytes===null||Buffer.isBuffer(target.bytes)))return {...fail('target_unavailable'),committed:0};
   if(target.bytes!==null){
    inspectedBytes+=target.bytes.length;
    if(inspectedBytes>MAX_BUNDLE)return {...fail('target_read_budget'),committed:0};
   }
   const currentHash=target.bytes===null?null:bytesHash(target.bytes);
   if(currentHash!==envelope.expected_before_hash)return {...fail('target_precondition_mismatch'),committed:0};
  }
  // Import the exact plan that was checked, not a supplied/recomputed plan.
  // The host must exclude ALL other writers throughout both phases.
  const imported=await importBundle(verified.plan,host.vaultRoot,host.engine);
  return {accepted:true,manifest:verified.manifest,imported,committed:imported.committed};
 });
}
