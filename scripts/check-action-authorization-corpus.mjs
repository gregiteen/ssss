/** Synthetic cross-language wire checks; no production credentials or side effects. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {actionIntentHash,actionGrantBytes,actionApprovalBytes,verifyActionAuthorization} from '../src/action-authorization.mjs';
import {verificationKeyHash} from '../src/verification-receipt.mjs';
import {validateJsonSchema} from '../src/schema-validator.mjs';
const schema=JSON.parse(readFileSync(new URL('../schemas/action-authorization.schema.json',import.meta.url)));
const H=x=>'sha256:'+crypto.createHash('sha256').update(x).digest('hex');
const keys=crypto.generateKeyPairSync('ml-dsa-87'), review=crypto.generateKeyPairSync('ml-dsa-87');
const trust=(k,id)=>({issuer_id:id,key_id:id+'-key',public_key_hash:verificationKeyHash(k.publicKey),public_key_der:k.publicKey.export({type:'spki',format:'der'}).toString('hex')});
const issuer=trust(keys,'issuer'), approver=trust(review,'reviewer');
const sign=(body,encoder,k)=>({...body,signature:crypto.sign(null,encoder(body),k.privateKey).toString('base64url')});
const cases=[];
for(let n=0;n<100;n++){
 const intent={schema_version:1,principal_id:'agent-'+n,principal_kind:'agent',workspace_id:'fixture',tool_id:'test-tool',target_id:'target-'+n,args_hash:H('args'+n),before_hash:H('before'+n),after_hash:H('after'+n),policy_hash:H('policy'),tool_hash:H('tool'),effect:n%3?'local_atomic':'external_non_atomic',impact:n%2?'normal':'high'};
 const body={schema_version:1,intent_hash:actionIntentHash(intent),nonce:'nonce-'+n,issuer_id:issuer.issuer_id,key_id:issuer.key_id,issued_at:100,expires_at:200};
 const grant=sign(body,actionGrantBytes,keys), grantHash=H(Buffer.concat([actionGrantBytes(body),Buffer.from(grant.signature,'base64url')]));
 const approval=intent.impact==='high'?sign({schema_version:1,grant_hash:grantHash,issuer_id:approver.issuer_id,key_id:approver.key_id,issued_at:110,expires_at:180},actionApprovalBytes,review):null;
 for(const [v,t] of [[intent,'intent'],[grant,'grant'],...(approval?[[approval,'approval']]:[])]) assert.equal(validateJsonSchema(v,schema.$defs[t],{rootSchema:schema}).valid,true,t);
 const context={intent,issuer,approver,now:150,halted:false,revoked_nonces:[],revoked_key_ids:[]};
 const good={id:'positive-'+n,grant,approval,context,expected:true};cases.push(good);
 const mutations=[{context:{...context,intent:{...intent,args_hash:H('changed')}}},{context:{...context,now:200}},{context:{...context,halted:true}},{context:{...context,revoked_nonces:[grant.nonce]}},{context:{...context,revoked_key_ids:[grant.key_id]}},{grant:{...grant,nonce:'changed'}},{grant:{...grant,signature:(grant.signature[0]==='A'?'B':'A')+grant.signature.slice(1)}},{context:{...context,issuer:{...issuer,public_key_hash:H('wrong')}}},{grant:{...grant,extra:true}},{approval:approval?null:grant},{context:{...context,intent:{...intent,target_id:'foreign'}}},{context:{...context,now:99}},{context:{...context,revoked_key_ids:[approval?.key_id??grant.key_id]}},{context:{...context,intent:{...intent,policy_hash:H('changed')}}},{context:{...context,revoked_nonces:null}},{grant:{...grant,schema_version:2}},{context:{...context,intent:{...intent,impact:'invalid'}}},{context:{...context,issuer:{...issuer,public_key_der:approver.public_key_der}}},{context:{...context,now:-1}},{grant:{...grant,signature:grant.signature+'='}}];
 cases.push({...good,...mutations[n%mutations.length],id:'negative-'+n,expected:false});
}
const pub=t=>({...t,publicKey:crypto.createPublicKey({type:'spki',format:'der',key:Buffer.from(t.public_key_der,'hex')})});
for(const c of cases)assert.equal(verifyActionAuthorization(c.grant,c.approval,{...c.context,issuer:pub(c.context.issuer),approver:pub(c.context.approver)}).allowed,c.expected,c.id);
const result=spawnSync('python3',[fileURLToPath(new URL('./check-action-authorization-independent.py',import.meta.url))],{input:JSON.stringify(cases),encoding:'utf8',maxBuffer:4*1024*1024,timeout:120000});
assert.equal(result.error,undefined,result.error?.message);assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),cases.map(c=>({id:c.id,accepted:c.expected})));
console.log(JSON.stringify({positive:100,negative:100,agreement:200,fixture_only:true,independent_protocol:true,shared_crypto:'OpenSSL',corpus_hash:H(JSON.stringify(cases))}));
