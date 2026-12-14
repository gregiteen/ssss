/** Opt-in smoke checks for approved external proof tools. Fixed, synthetic
 * fixtures only: not an arbitrary proof runner or a sandbox. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
// Host-specific storage paths and latency budgets are local configuration,
 // not distributed package defaults. Explicit environment values override.
const configPath=process.env.SSSS_LOCAL_STORAGE_CONFIG||
 path.join(process.env.XDG_CONFIG_HOME||path.join(os.homedir(),'.config'),'ssss','local-storage.json');
let local={};
if(process.env.SSSS_LOCAL_STORAGE_CONFIG||fs.existsSync(configPath)){
 local=JSON.parse(fs.readFileSync(configPath,'utf8'));
 assert.equal(local.schema_version,1,'Unsupported local storage config');
 if(local.relocations?.lean_toolchains){
  const {local_path,external_path,mode}=local.relocations.lean_toolchains;
  assert.equal(mode,'symlink');
  for(const p of [local.storage_root,local_path,external_path])assert.ok(typeof p==='string'&&path.isAbsolute(p),'Expected absolute local storage path');
  const root=fs.realpathSync(local.storage_root);
  const target=fs.realpathSync(external_path);
  assert.ok(target.startsWith(root+path.sep),'Toolchain is outside configured storage root');
  assert.ok(fs.lstatSync(local_path).isSymbolicLink(),'Configured toolchain link is missing');
  assert.equal(fs.realpathSync(local_path),target,'Configured toolchain target changed');
  const dev=fs.statSync(root).dev;
  assert.equal(fs.statSync(target).dev,dev,'Toolchain volume mismatch');
  assert.notEqual(dev,fs.statSync(os.homedir()).dev,'External storage is not mounted');
  // On macOS validate the mounted volume identity, not just the mount name.
  if(process.platform==='darwin'&&local.volume_uuid){
   let mount=root;
   while(mount!==path.dirname(mount)&&fs.statSync(path.dirname(mount)).dev===dev)mount=path.dirname(mount);
   const info=spawnSync('diskutil',['info','-plist',mount],{timeout:10000,maxBuffer:1048576});
   assert.equal(info.status,0,'Cannot read external volume identity');
   const converted=spawnSync('plutil',['-convert','json','-o','-','-'],{input:info.stdout,encoding:'utf8',timeout:10000,maxBuffer:1048576});
   assert.equal(converted.status,0,'Cannot decode external volume identity');
   assert.equal(JSON.parse(converted.stdout).VolumeUUID,local.volume_uuid,'External volume identity mismatch');
  }
 }
}
const timeoutMs=Number(process.env.SSSS_FORMAL_SMOKE_TIMEOUT_MS??local.formal_smoke_timeout_ms??15000);
assert.ok(Number.isSafeInteger(timeoutMs)&&timeoutMs>=1000&&timeoutMs<=180000,'Invalid smoke timeout');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'ssss-formal-smoke-'));
const leanVersion='leanprover/lean4:v4.36.0';
const elan=process.env.SSSS_ELAN_BIN||path.join(os.homedir(),'.elan','bin','elan');
const z3=process.env.SSSS_Z3_BIN||'z3';
const rocq=process.env.SSSS_ROCQ_BIN||'rocq';
function run(bin,args,input){
 const r=spawnSync(bin,args,{cwd:scratch,input,encoding:'utf8',timeout:timeoutMs,maxBuffer:1024*1024});
 if(r.error)throw r.error;
 assert.equal(r.signal,null,'Tool was terminated');
 return r;
}
function ok(bin,args,input){
 const r=run(bin,args,input);
 assert.equal(r.status,0,r.stderr||r.stdout);return r.stdout.trim();
}
function reject(bin,args){
 const r=run(bin,args);
 assert.notEqual(r.status,0,'Invalid fixed proof must be rejected');
}
try{
 const versions={z3:ok(z3,['--version']),rocq:ok(rocq,['--version']),lean:ok(elan,['run',leanVersion,'lean','--version'])};
 assert.match(versions.z3,/version 5\.5\.0\b/);
 assert.match(versions.rocq,/version 9\.3\.0\b/);
 assert.match(versions.lean,/version 4\.36\.0\b/);
 const script='(set-logic QF_UF)\n(declare-const p Bool)\n';
 assert.equal(ok(z3,['-in','-T:5'],script+'(assert (not (=> p p)))\n(check-sat)\n'),'unsat');
 assert.equal(ok(z3,['-in','-T:5'],script+'(assert (not p))\n(check-sat)\n'),'sat');
 fs.writeFileSync(path.join(scratch,'Valid.lean'),'theorem fixture_identity (P : Prop) (h : P) : P := h\n');
 fs.writeFileSync(path.join(scratch,'Invalid.lean'),'theorem fixture_invalid : False := by exact True.intro\n');
 ok(elan,['run',leanVersion,'lean','Valid.lean']);
 reject(elan,['run',leanVersion,'lean','Invalid.lean']);
 fs.writeFileSync(path.join(scratch,'Valid.v'),'Theorem fixture_identity : forall P : Prop, P -> P.\nProof. intros P h. exact h. Qed.\n');
 fs.writeFileSync(path.join(scratch,'Invalid.v'),'Theorem fixture_invalid : False.\nProof. exact I. Qed.\n');
 ok(rocq,['compile','Valid.v']);
 reject(rocq,['compile','Invalid.v']);
 console.log(JSON.stringify({versions,smoke_cases:6,passed:6,fixture_only:true}));
}finally{fs.rmSync(scratch,{recursive:true,force:true});}
