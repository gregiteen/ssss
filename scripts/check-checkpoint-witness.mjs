import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import tls from 'node:tls';
import {createCheckpointWitnessHttpsServer,createCheckpointWitnessHttpsRequest} from '../src/checkpoint-witness-http.mjs';
import {JsonlEventStore,createCanonicalEvent,exportEventBatch} from '../src/events.mjs';
import {JsonlEventStore as PublicJsonlEventStore} from '@gregiteen/ssss-cli/events';
import {openActionJournalWitness} from '../src/action-authorization.mjs';
import {createCheckpointWitnessService,createCheckpointWitnessClient,createWitnessedEventCommit} from '../src/checkpoint-witness.mjs';

const workspaceId='witness-fixture';
const writer=crypto.generateKeyPairSync('ml-dsa-87'),signer=crypto.generateKeyPairSync('ml-dsa-87');
const pin='sha256:'+crypto.createHash('sha256').update(signer.publicKey.export({format:'der',type:'spki'})).digest('hex');
const resolveKey=(id,w,alg)=>id==='writer'&&w===workspaceId&&alg==='ML-DSA-87'?writer.publicKey:null;
const principal={id:'fixture-service',kind:'service',workspaceIds:[workspaceId],capabilities:['ssss:witness:read','ssss:witness:advance'],authentication:{provider:'fixture',assurance:'verified'}};
async function fixture(t){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ssss-witness-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const source=new JsonlEventStore(path.join(dir,'source'),{signing:{keyId:'writer',privateKey:writer.privateKey},requirePostQuantum:true});
 const replica=new JsonlEventStore(path.join(dir,'replica'),{replicaOnly:true});
 const witnessFile=path.join(dir,'witness.sqlite');
 let witness=await openActionJournalWitness(witnessFile,{workspaceId,initialize:true});
 t.after(()=>witness.close());
 let allowed=true;
 const config={workspaceId,replica,witness,resolveKey,lockPath:path.join(dir,'owner.lock'),authorize:async()=>allowed,publicKey:signer.publicKey,pin,signBytes:async b=>crypto.sign(null,b,signer.privateKey)};
 let service=createCheckpointWitnessService(config);
 const makeClient=(request=r=>service.handle(principal,r),minimumCheckpoint=null)=>createCheckpointWitnessClient({workspaceId,publicKey:signer.publicKey,pin,request,minimumCheckpoint});
 async function append(store=source){
  const id=crypto.randomUUID();
  const event=await store.append(createCanonicalEvent({workspace_id:workspaceId,action:'event',subject:'fixture',principal:{id:'writer',kind:'service'},operation_id:id,idempotency_key:id,payload:{value:id}}));
  const report=await store.verify({workspaceId,resolveKey,requirePostQuantum:true});
  assert(report.ok);return {event,next:report.checkpoint};
 }
 return {dir,source,replica,makeClient,append,service:()=>service,setAllowed:v=>allowed=v,async reopen(){
  witness.close();witness=await openActionJournalWitness(witnessFile,{workspaceId});
  service=createCheckpointWitnessService({...config,witness});
 }};
}
test('native replica CAS verifies original PQ records, restart and independently pinned challenge',async t=>{
 const f=await fixture(t),client=f.makeClient();
 assert.equal(await client.read(),null);
 const a=await f.append();assert(await client.advance(null,a.next,a.event));
 assert.deepEqual(await client.read(),a.next);
 await f.reopen();
 const reopened=f.makeClient(undefined,a.next);assert.deepEqual(await reopened.read(),a.next);
 const b=await f.append();assert(await reopened.advance(a.next,b.next,b.event));
 const report=await f.replica.verify({workspaceId,resolveKey,requirePostQuantum:true,expectedCheckpoint:b.next});
 assert(report.ok);assert.deepEqual(report.checkpoint,b.next);
});
test('concurrent competing advances, wrong principal, malformed and revoked inputs are refused',async t=>{
 const f=await fixture(t),c=f.makeClient();
 const a=await f.append();assert(await c.advance(null,a.next,a.event));
 const fork=new JsonlEventStore(path.join(f.dir,'fork'),{signing:{keyId:'writer',privateKey:writer.privateKey},requirePostQuantum:true});
 // Independent genesis is not the same chain. A replica-only mirror cannot locally append.
 const fake=await f.append(fork);
 await assert.rejects(c.advance(null,fake.next,fake.event));
 const b=await f.append();const tampered={...b.event,payload:{value:'tampered'}};
 await assert.rejects(c.advance(a.next,b.next,tampered));
 const results=await Promise.allSettled([f.makeClient().advance(a.next,b.next,b.event),f.makeClient().advance(a.next,b.next,b.event)]);
 assert.equal(results.filter(x=>x.status==='fulfilled'&&x.value===true).length,1);
 assert.equal(results.filter(x=>x.status==='rejected').length,1);
 const wrong=f.makeClient(r=>f.service().handle({...principal,workspaceIds:['other']},r));
 await assert.rejects(wrong.read());
 const wildcard=f.makeClient(r=>f.service().handle({...principal,capabilities:['ssss:*']},r));
 await assert.rejects(wildcard.read());
 f.setAllowed(false);await assert.rejects(c.read());
 f.setAllowed(true);assert.deepEqual(await c.read(),b.next);
});
test('nonce replay and forged or rolled-back signed replies fail closed',async t=>{
 const f=await fixture(t);let saved;
 const c=f.makeClient(async r=>{saved=await f.service().handle(principal,r);return saved;});
 await c.read();const replay=f.makeClient(async()=>saved);await assert.rejects(replay.read());
 const forged=f.makeClient(async r=>({...await f.service().handle(principal,r),signature:'A'.repeat(6170)}));
 await assert.rejects(forged.read());
 const a=await f.append();assert(await c.advance(null,a.next,a.event));
 // A separate pristine witness with the same signing key cannot defeat the caller's floor.
 const other=await fixture(t),rolled=other.makeClient(undefined,a.next);
 await assert.rejects(rolled.read());
 assert.throws(()=>createCheckpointWitnessClient({workspaceId,publicKey:writer.publicKey,pin,request:async()=>saved}));
});
test('unwitnessed replica suffix and truncated replica deny reads and advances',async t=>{
 const f=await fixture(t),c=f.makeClient(),a=await f.append();
 const batch=await exportEventBatch(f.source,{workspaceId,after:null,limit:1,resolveKey});
 await f.replica.appendReplicaBatch(batch,{workspaceId,resolveKey});
 await assert.rejects(c.read());await assert.rejects(c.advance(null,a.next,a.event));
 const g=await fixture(t),d=g.makeClient(),b=await g.append();assert(await d.advance(null,b.next,b.event));
 await fs.truncate(path.join(g.dir,'replica',workspaceId+'.jsonl'),0);
 await assert.rejects(d.read());
});

test('public events export restores only exact independently witnessed original writer suffix',async t=>{
  assert.equal(PublicJsonlEventStore,JsonlEventStore);
  assert.equal(typeof PublicJsonlEventStore.prototype.restoreWitnessedBatch,'function');
  const f=await fixture(t),client=f.makeClient(),a=await f.append();
  assert(await client.advance(null,a.next,a.event));
  const file=path.join(f.dir,'source',workspaceId+'.jsonl'),prefix=await fs.readFile(file);
  const b=await f.append();assert(await client.advance(a.next,b.next,b.event));
  const c=await f.append();assert(await client.advance(b.next,c.next,c.event));
  const complete=await fs.readFile(file),target=await client.read();
  assert.deepEqual(target,c.next);
  const suffix=await exportEventBatch(f.replica,{workspaceId,after:a.next,limit:2,resolveKey});
  assert.equal(suffix.events.length,2);assert.deepEqual(suffix.end,target);
  // Fault injection is confined to the disposable fixture's original writer.
  await fs.writeFile(file,prefix);
  const options={workspaceId,resolveKey,expectedCheckpoint:target};
  const recovered=new PublicJsonlEventStore(path.join(f.dir,'source'),{allowWitnessedRestore:true,signing:{keyId:'writer',privateKey:writer.privateKey},requirePostQuantum:true});
  assert.equal((await recovered.verify(options)).first_break.code,'checkpoint_missing');
  const unchanged=async()=>assert.deepEqual(await fs.readFile(file),prefix);
  await assert.rejects(f.source.restoreWitnessedBatch(suffix,options),/explicitly enabled/);await unchanged();
  await assert.rejects(f.replica.restoreWitnessedBatch(suffix,options),/original writer/);
  await assert.rejects(recovered.restoreWitnessedBatch(suffix,{workspaceId,resolveKey}),/checkpoint/i);await unchanged();
  await assert.rejects(recovered.restoreWitnessedBatch(suffix,{...options,resolveKey:()=>null}),/prefix|signature/i);await unchanged();
  await assert.rejects(recovered.restoreWitnessedBatch(suffix,{...options,expectedCheckpoint:b.next}),/exact witnessed/);await unchanged();
  const tampered=structuredClone(suffix);tampered.events[1].payload.value='changed';
  await assert.rejects(recovered.restoreWitnessedBatch(tampered,options),/chain|signature/i);await unchanged();
  const invalid=Buffer.concat([prefix,Buffer.from('{invalid}\n')]);await fs.writeFile(file,invalid);
  const reopenedBad=new PublicJsonlEventStore(path.join(f.dir,'source'),{allowWitnessedRestore:true});
  await assert.rejects(reopenedBad.restoreWitnessedBatch(suffix,options),/Invalid local recovery prefix/);
  assert.deepEqual(await fs.readFile(file),invalid);await fs.writeFile(file,prefix);
  const reopened=new PublicJsonlEventStore(path.join(f.dir,'source'),{allowWitnessedRestore:true,signing:{keyId:'writer',privateKey:writer.privateKey},requirePostQuantum:true});
  const result=await reopened.restoreWitnessedBatch(suffix,options);
  assert.deepEqual(result,{appended:2,checkpoint:target});
  assert.deepEqual(await fs.readFile(file),complete);
  const verified=await reopened.verify({...options,requirePostQuantum:true});
  assert(verified.ok);assert.equal(verified.signatures_verified,3);assert.deepEqual(verified.checkpoint,target);
  assert.deepEqual(await client.read(),target);
  await assert.rejects(reopened.restoreWitnessedBatch(suffix,options),/different checkpoint|exact witnessed/);
  assert.deepEqual(await fs.readFile(file),complete);
});

test('native commit is returned only after independent event witness, uncertain append blocks future effects',async t=>{
 const f=await fixture(t),client=f.makeClient();
 let commits=0;
 const raw=async input=>{
  if(input.dry_run)return {success:true,dry_run:true};
  if(input.replay)return {success:true,replay:true,dry_run:false};
  commits++;const {event}=await f.append();return {success:true,dry_run:false,event_id:event.event_id};
 };
 const config={workspaceId,store:f.source,resolveKey,commit:raw,lockPath:path.join(f.dir,'writer.lock')};
 const owner=createWitnessedEventCommit({...config,witness:client});
 assert((await owner.commit({dry_run:true})).dry_run);assert.equal(await owner.readCheckpoint(),null);
 const a=await owner.commit({});assert(a.event_id);const head=await owner.readCheckpoint();assert.equal(head.seq,1);
 assert((await owner.commit({replay:true})).replay);assert.equal(commits,1);
 const lost=f.makeClient(async r=>{if(r.action==='advance')throw Error('network lost');return f.service().handle(principal,r);});
 const disconnected=createWitnessedEventCommit({...config,witness:lost});
 await assert.rejects(disconnected.commit({}));assert.equal(commits,2);
 await assert.rejects(owner.commit({}));assert.equal(commits,2);
 assert.deepEqual(await client.read(),head);
});

test('PQ HTTPS witness authenticates actual network requests and rejects downgrade, unauthorized scope and stale credentials',async t=>{
 const f=await fixture(t);
 const keyPath=path.join(f.dir,'tls-key.pem'),certPath=path.join(f.dir,'tls-cert.pem'),config=path.join(f.dir,'openssl.cnf');
 await fs.writeFile(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
 const generated=spawnSync('openssl',['req','-x509','-newkey','ML-DSA-87','-nodes','-days','1','-keyout',keyPath,'-out',certPath,'-config',config],{encoding:'utf8'});
 assert.equal(generated.status,0,generated.stderr);
 const cert=await fs.readFile(certPath),key=await fs.readFile(keyPath);
 let token='fixture-token',enabled=true,routeCalls=0;
 const server=createCheckpointWitnessHttpsServer({tls:{key,cert},
  authenticate:req=>{
   if(!enabled)return null;
   const auth=req.headers.authorization;
   if(auth==='Bearer fixture-token')return principal;
   if(auth==='Bearer read-only')return {...principal,capabilities:['ssss:witness:read']};
   if(auth==='Bearer wrong-workspace')return {...principal,workspaceIds:['other']};
   return null;
  },serviceForWorkspace:()=>{routeCalls++;return f.service();}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
 const url='https://127.0.0.1:'+server.address().port+'/v1/witness/checkpoint';
 const request=createCheckpointWitnessHttpsRequest(url,{ca:cert,token:async()=>token});
 const client=f.makeClient(request);
 assert.equal(await client.read(),null);
 const a=await f.append();assert(await client.advance(null,a.next,a.event));
 assert.deepEqual(await client.read(),a.next);
 const count=routeCalls;
 token='bad';await assert.rejects(client.read(),/HTTP 401/);
 token='wrong-workspace';await assert.rejects(client.read(),/HTTP 403/);
 token='read-only';const b=await f.append();await assert.rejects(client.advance(a.next,b.next,b.event),/HTTP 403/);
 assert.equal(routeCalls,count);
 assert.deepEqual(await client.read(),a.next);
 token='fixture-token';enabled=false;await assert.rejects(client.read(),/HTTP 401/);enabled=true;
 assert.throws(()=>createCheckpointWitnessHttpsRequest(url.replace('https:','http:'),{ca:cert,token:()=>token}),/HTTPS/);
 assert.throws(()=>createCheckpointWitnessHttpsRequest(url,{token:()=>token}),/HTTPS/);
 const wrongTrust=createCheckpointWitnessHttpsRequest(url,{ca:await fs.readFile(keyPath),token:()=>token});
 await assert.rejects(f.makeClient(wrongTrust).read());
 const classical=new Promise((resolve,reject)=>{
  const socket=tls.connect({host:'127.0.0.1',port:server.address().port,ca:cert,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',ecdhCurve:'X25519',sigalgs:'mldsa87'},()=>{socket.end();resolve();});
  socket.once('error',reject);
 });
 await assert.rejects(classical);
 assert(await client.advance(a.next,b.next,b.event));
 assert.deepEqual(await client.read(),b.next);
});
