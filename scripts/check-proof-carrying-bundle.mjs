import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bytesHash, FileSystemVfs } from '../src/vfs.mjs';
import { createEngine } from '../src/engine.mjs';
import { contentHash } from '../src/bundle.mjs';
import { verificationPolicyHash,verificationKeyHash,verificationReceiptBytes } from '../src/verification-receipt.mjs';
import { prepareProofBundle,prepareProofBundleGraph,verifyProofBundle,importProofBundle } from '../src/proof-carrying-bundle.mjs';
const legacyRaw=fs.readFileSync(new URL('../conformance/reference-bundle.ucw.json',import.meta.url));
const bundle=JSON.parse(legacyRaw);
// V1 public proof transport excludes untyped index/log content. The original
// legacy fixture remains unchanged and is still exercised by legacy tests.
bundle.files=bundle.files.filter(f=>!f.path.endsWith('/index.md'));
bundle.manifest.file_count=bundle.files.length;
bundle.manifest.provenance.content_hash=contentHash(bundle.files);
bundle.manifest.dependencies.integrity.content_hash=bundle.manifest.provenance.content_hash;
const raw=Buffer.from(JSON.stringify(bundle));
const evidence=Buffer.from('Synthetic attestation evidence; not a proof.');
const H=s=>bytesHash(Buffer.from(s));
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
const policy={workspace_id:'w1',verifier_id:'fixture',verifier_version:'1.0',verifier_config_hash:H('config'),key_id:'fixture',public_key_hash:verificationKeyHash(publicKey),evidence_kind:'formal'};
const options={workspaceId:'w1',parameters:Object.fromEntries(bundle.manifest.parameters.map(p=>[p.key,p.type==='boolean'?true:p.type==='number'?1:'fixture.test'])),
 expectedHashes:Object.fromEntries(bundle.files.map(f=>[f.path,null]))};
const trust={policy,publicKey,expected_policy_hash:verificationPolicyHash(policy),assertion_hash:H('fixture assertion'),assumption_hashes:[],resolved_assumption_hashes:[],revoked_receipt_hashes:[],key_revoked:false,now:'2026-12-12T02:00:00.000Z'};
const prepared=prepareProofBundle(raw,evidence,options);
const body={schema_version:1,workspace_id:'w1',subject_hash:prepared.manifest.bundle_hash,assertion_hash:trust.assertion_hash,
 evidence_hash:prepared.manifest.evidence_hash,evidence_kind:'formal',dependency_hashes:prepared.dependency_hashes,assumption_hashes:[],
 policy_hash:trust.expected_policy_hash,verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,
 verifier_config_hash:policy.verifier_config_hash,key_id:policy.key_id,result:'verified',issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'};
const sign=b=>({...b,signature:crypto.sign(null,verificationReceiptBytes(b),privateKey).toString('base64url')});
const sidecar={manifest:prepared.manifest,receipt:sign(body)};
const verify=(b=raw,e=evidence,s=sidecar,o=options,t=trust)=>verifyProofBundle(b,e,s,o,t);
function targetReader(root){
 const vfs=new FileSystemVfs(root,{createRoot:false});
 return async ({workspaceId,path})=>{
  assert.equal(workspaceId,'w1');
  const current=await vfs.read(path);
  return {authorized:true,bytes:current?.bytes??null};
 };
}

test('detached receipt binds exact UCW, registry and provisioned plan without effects',()=>{
 const result=verify();assert.equal(result.accepted,true,JSON.stringify(result));assert.deepEqual(result.plan,prepared.plan);
 assert.equal(verify(raw,evidence,null).status,'unverified');
 assert.equal(verify(raw,evidence,{...sidecar,receipt:sign({...body,result:'unknown'})}).accepted,false);
});
test('mutating manifest, file bytes, evidence, receipt, parameters or target fails closed',()=>{
 const b=structuredClone(bundle);b.manifest.description+=' changed';
 assert.equal(verify(Buffer.from(JSON.stringify(b))).accepted,false);
 b.files[0].content+=' changed';b.manifest.provenance.content_hash=contentHash(b.files);b.manifest.dependencies.integrity.content_hash=b.manifest.provenance.content_hash;
 for(const result of [verify(Buffer.from(JSON.stringify(b))),verify(raw,Buffer.from('changed')),
 verify(raw,evidence,{...sidecar,receipt:{...sidecar.receipt,signature:'bad'}}),
 verify(raw,evidence,sidecar,{...options,parameters:{...options.parameters,business_name:'different'}}),
 verify(raw,evidence,sidecar,{...options,workspaceId:'w2'}),
 verify(raw,evidence,sidecar,{...options,expectedHashes:{...options.expectedHashes,[bundle.files[0].path]:H('old')}}),
 verify(raw,evidence,sidecar,options,{...trust,key_revoked:true}),
 verify(raw,evidence,sidecar,options,{...trust,expected_policy_hash:H('other')})])assert.equal(result.accepted,false);
});
test('unsupported external dependencies, omitted CAS and unsafe paths rejected',()=>{
 const b=structuredClone(bundle);b.manifest.dependencies.bundles=[{id:'external',installMode:'required'}];
 assert.throws(()=>prepareProofBundle(Buffer.from(JSON.stringify(b)),evidence,options),/dependency|dependencies|schema/i);
 assert.throws(()=>prepareProofBundle(raw,evidence,{...options,expectedHashes:{}}),/precondition/);
 const bad=structuredClone(bundle);bad.files[0].path='../escape.md';
 bad.manifest.provenance.content_hash=contentHash(bad.files);bad.manifest.dependencies.integrity.content_hash=bad.manifest.provenance.content_hash;
 assert.throws(()=>prepareProofBundle(Buffer.from(JSON.stringify(bad)),evidence,options),/path/);
});
test('guarded import uses checked plan, invalid receipts and missing ACL never invoke engine',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-proof-ucw-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let calls=0;const actual=createEngine();const engine={processOperation(...args){calls++;return actual.processOperation(...args);}};
 const input={bundleBytes:raw,evidenceBytes:evidence,sidecar};
 const host={authorized:true,engine,vaultRoot:root,options,trust,readAuthorizedTarget:targetReader(root)};
 const gate=async fn=>fn(host);
 assert.equal((await importProofBundle({...input,sidecar:null},{withImportGate:gate})).committed,0);
 assert.equal((await importProofBundle(input,{withImportGate:async fn=>fn({...host,authorized:false})})).committed,0);
 assert.equal(calls,0);assert.deepEqual(fs.readdirSync(root),[]);
 const r=await importProofBundle(input,{withImportGate:gate});
 assert.equal(r.accepted,true);assert.equal(r.imported.ok,true,JSON.stringify(r.imported));assert.equal(r.committed,bundle.files.length);
 assert.ok(calls>0);
});

function graphNode(name,deps=[],version='1.0.0',target='rules/'+name+'.md',profile='sale'){
 const b=structuredClone(bundle);
 b.files=[{path:target,content:'---\ntype: rule\nname: '+name+'\ntitle: '+name+'\ndescription: Synthetic rule\ntimestamp: "2026-12-12T00:00:00Z"\n---\nRule text.\n'}];
 b.manifest.name=name;b.manifest.version=version;b.manifest.export_profile=profile;
 b.manifest.primitive_inventory={rule:1};b.manifest.file_count=1;
 b.manifest.provisioning=[];b.manifest.parameters=[];
 const hash=contentHash(b.files);
 b.manifest.provenance.content_hash=hash;
 b.manifest.dependencies={primitives:['rule'],extensions:[],migrations:[],integrity:{content_hash:hash,ssss_core_version:b.manifest.ssss_core_version},
  bundles:deps.map(n=>({name:n,version:'1.0.0',installMode:'required'}))};
 return Buffer.from(JSON.stringify(b));
}
const graphRoot=graphNode('root',['left','right']);
const graphOptions={workspaceId:'w1',expectedHashes:Object.fromEntries(['root','left','right','leaf'].map(n=>['rules/'+n+'.md',null])),
 dependencyBundles:{left:graphNode('left',['leaf']),right:graphNode('right',['leaf']),leaf:graphNode('leaf')},requiredTransportVersion:2};
function graphSidecar(b=graphRoot,o=graphOptions){
 const g=prepareProofBundleGraph(b,evidence,o);
 return {manifest:g.manifest,receipt:sign({...body,subject_hash:g.manifest.bundle_hash,evidence_hash:g.manifest.evidence_hash,dependency_hashes:g.dependency_hashes})};
}
test('closed diamond graph deduplicates dependencies and pins exact transitive bytes',()=>{
 const g=prepareProofBundleGraph(graphRoot,evidence,graphOptions);
 assert.deepEqual(g.graph.map(n=>n.name),['leaf','left','right','root']);
 assert.equal(g.plan.length,4);
 const s=graphSidecar();
 assert.equal(verifyProofBundle(graphRoot,evidence,s,graphOptions,trust).accepted,true);
 const changed={...graphOptions,dependencyBundles:{...graphOptions.dependencyBundles,leaf:Buffer.concat([graphOptions.dependencyBundles.leaf,Buffer.from(' ')])}};
 assert.equal(verifyProofBundle(graphRoot,evidence,s,changed,trust).accepted,false);
 assert.equal(verifyProofBundle(graphRoot,evidence,s,{...graphOptions,requiredTransportVersion:1},trust).accepted,false);
});
test('graph rejects missing, cyclic, extra, wrong-version and conflicting dependencies',()=>{
 const d=graphOptions.dependencyBundles;
 for(const pool of [
  {left:d.left,right:d.right},
  {...d,leaf:graphNode('leaf',['root'])},
  {...d,extra:graphNode('extra')},
  {...d,leaf:graphNode('leaf',[],'2.0.0')},
  {...d,leaf:graphNode('leaf',[],'1.0.0','rules/LEFT.md')},
  {...d,leaf:graphNode('leaf',[],'1.0.0','rules/leaf.md','backup')}
 ])assert.throws(()=>prepareProofBundleGraph(graphRoot,evidence,{...graphOptions,dependencyBundles:pool}));
});
test('closed graph import uses existing engine and rejects transitive mutations before calls',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-proof-graph-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let calls=0;const actual=createEngine();const engine={processOperation(...args){calls++;return actual.processOperation(...args);}};
 const input={bundleBytes:graphRoot,evidenceBytes:evidence,sidecar:graphSidecar()};
 const host={authorized:true,engine,vaultRoot:root,options:graphOptions,trust,readAuthorizedTarget:targetReader(root)};
 const bad={...graphOptions,dependencyBundles:{...graphOptions.dependencyBundles,leaf:Buffer.concat([graphOptions.dependencyBundles.leaf,Buffer.from(' ')])}};
 assert.equal((await importProofBundle(input,{withImportGate:fn=>fn({...host,options:bad})})).committed,0);
 assert.equal(calls,0);
 const result=await importProofBundle(input,{withImportGate:fn=>fn(host)});
 assert.equal(result.imported?.ok,true,JSON.stringify(result));assert.equal(result.committed,4);
});

import { validateJsonSchema } from '../src/schema-validator.mjs';
test('portable sidecar schema matches both versions; structural success alone cannot attest',()=>{
 const schema=JSON.parse(fs.readFileSync(new URL('../schemas/proof-bundle-sidecar.schema.json',import.meta.url)));
 assert.equal(validateJsonSchema(sidecar,schema).valid,true);
 assert.equal(validateJsonSchema(graphSidecar(),schema).valid,true);
 assert.equal(validateJsonSchema({...sidecar,manifest:{...sidecar.manifest,schema_version:3}},schema).valid,false);
 assert.equal(validateJsonSchema({...sidecar,manifest:{...sidecar.manifest,graph_hash:H('extra')}},schema).valid,false);
 const tampered={...sidecar,receipt:{...sidecar.receipt,evidence_hash:H('other')}};
 assert.equal(validateJsonSchema(tampered,schema).valid,true);
 assert.equal(verify(raw,evidence,tampered).accepted,false);
});

test('strict verified import rejects stale signed absence even for identical content',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-strict-ucw-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const actual=createEngine();let calls=0;
 const host={authorized:true,engine:{processOperation(...args){calls++;return actual.processOperation(...args);}},vaultRoot:root,options,trust,readAuthorizedTarget:targetReader(root)};
 const input={bundleBytes:raw,evidenceBytes:evidence,sidecar};
 const gate=fn=>fn(host);
 const first=await importProofBundle(input,{withImportGate:gate});
 assert.equal(first.imported.ok,true);
 const count=calls;
 const replay=await importProofBundle(input,{withImportGate:gate});
 assert.equal(replay.reason,'target_precondition_mismatch');assert.equal(replay.committed,0);assert.equal(calls,count);
});
test('verified import checks every authorized target before any engine call',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-strict-graph-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const actual=createEngine();let calls=0,reads=0;
 const host={authorized:true,engine:{processOperation(...args){calls++;return actual.processOperation(...args);}},vaultRoot:root,options:graphOptions,trust};
 const input={bundleBytes:graphRoot,evidenceBytes:evidence,sidecar:graphSidecar()};
 for(const reader of [undefined,async()=>null,async()=>({authorized:false,bytes:null}),async()=>{throw Error('denied');},async()=>({authorized:true,bytes:'not bytes'})]){
  const r=await importProofBundle(input,{withImportGate:fn=>fn({...host,readAuthorizedTarget:reader})});
  assert.equal(r.accepted,false);assert.equal(r.committed,0);
 }
 const r=await importProofBundle(input,{withImportGate:fn=>fn({...host,readAuthorizedTarget:async scope=>{
  reads++;
  return {authorized:true,bytes:scope.path==='rules/root.md'?Buffer.from('conflict'):null};
 }})});
 assert.equal(r.reason,'target_precondition_mismatch');assert.equal(reads,4);assert.equal(calls,0);
 assert.deepEqual(fs.readdirSync(root),[]);
});
test('verified import accepts matching existing content hashes and rejects stale hash',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-strict-existing-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const b=graphNode('root');const existing=Buffer.from(JSON.parse(b).files[0].content);
 const file=path.join(root,'rules/root.md');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,existing);
 const o={workspaceId:'w1',expectedHashes:{'rules/root.md':H(existing)},requiredTransportVersion:2};
 let calls=0;const actual=createEngine();
 const host={authorized:true,engine:{processOperation(...args){calls++;return actual.processOperation(...args);}},vaultRoot:root,options:o,trust,readAuthorizedTarget:targetReader(root)};
 const input={bundleBytes:b,evidenceBytes:evidence,sidecar:graphSidecar(b,o)};
 const r=await importProofBundle(input,{withImportGate:fn=>fn(host)});
 assert.equal(r.accepted,true);assert.equal(r.imported.ok,true);
 const count=calls;fs.writeFileSync(file,Buffer.concat([existing,Buffer.from('changed')]));
 const stale=await importProofBundle(input,{withImportGate:fn=>fn(host)});
 assert.equal(stale.reason,'target_precondition_mismatch');assert.equal(calls,count);
});
