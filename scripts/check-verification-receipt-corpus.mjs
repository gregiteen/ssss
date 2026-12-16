/** Reproducible synthetic corpus; no live proofs, credentials, or paid calls. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateJsonSchema } from '../src/schema-validator.mjs';
import { verificationPolicyHash, verificationReceiptBytes, verificationKeyHash, verifyVerificationReceipt } from '../src/verification-receipt.mjs';
const H = x => 'sha256:' + crypto.createHash('sha256').update(x).digest('hex');
const schema = JSON.parse(readFileSync(new URL('../schemas/verification-receipt.schema.json', import.meta.url)));
function fixtureKey(label) {
  // Public deterministic synthetic seed; never use this key outside tests.
  const seed = crypto.createHash('sha256').update('SSSS TEST ONLY '+label).digest();
  const privateKey = crypto.createPrivateKey({format:'der', type:'pkcs8',
    key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed])});
  return {privateKey,publicKey:crypto.createPublicKey(privateKey)};
}
const pq = process.argv.includes('--pq');
const keys = pq ? crypto.generateKeyPairSync('ml-dsa-87') : fixtureKey('receipt-v1');
const wrongKey = pq ? crypto.generateKeyPairSync('ml-dsa-87') : fixtureKey('wrong');
const der = key => key.export({type:'spki',format:'der'}).toString('hex');
const sign = body => ({...body, signature:crypto.sign(null,verificationReceiptBytes(body),keys.privateKey).toString('base64url')});
const cases = [];
function add(id,receipt,context,expected) {
  cases.push({id,receipt,context,expected});
}
for(let i=0;i<100;i++){
  const kind=['formal','empirical','semantic','provenance'][i%4];
  const policy={workspace_id:'fixture-'+i, verifier_id:'fixture-checker', verifier_version:'1.0',
    verifier_config_hash:H('cfg-'+i), key_id:'fixture-key', public_key_hash:verificationKeyHash(keys.publicKey), evidence_kind:kind};
  const body={schema_version:pq?2:1,workspace_id:policy.workspace_id,subject_hash:H('subject-'+i),assertion_hash:H('assertion-'+i),
    evidence_hash:H('evidence-'+i),evidence_kind:kind,dependency_hashes:[H('dep-'+i),H('dep2-'+i)].sort(),
    assumption_hashes:[H('assumption-'+i)],policy_hash:verificationPolicyHash(policy),
    verifier_id:policy.verifier_id,verifier_version:policy.verifier_version,verifier_config_hash:policy.verifier_config_hash,
    key_id:policy.key_id,result:'verified',issued_at:'2026-12-12T00:00:00.000Z',expires_at:'2026-12-13T00:00:00.000Z'};
  const receipt=sign(body), context={policy,public_key_der:der(keys.publicKey),subject_hash:body.subject_hash,
    assertion_hash:body.assertion_hash,evidence_hash:body.evidence_hash,dependency_hashes:body.dependency_hashes,
    assumption_hashes:body.assumption_hashes,resolved_assumption_hashes:body.assumption_hashes,revoked_receipt_hashes:[],
    key_revoked:false,now:'2026-12-12T02:00:00.000Z',...(pq?{requirePostQuantum:true}:{})};
  assert.equal(validateJsonSchema(receipt,schema).valid,true);
  assert.equal(validateJsonSchema(policy,schema.$defs.policy,{rootSchema:schema}).valid,true);
  add('positive-'+i,receipt,context,true);
  const mutations=[
    [ {...receipt,subject_hash:H('tampered')},context ],
    [ receipt,{...context,dependency_hashes:[H('changed')]} ],
    [ receipt,{...context,resolved_assumption_hashes:[]} ],
    [ receipt,{...context,now:'2026-12-13T00:00:00.000Z'} ],
    [ receipt,{...context,public_key_der:der(wrongKey.publicKey)} ],
    [ {...receipt,signature:(receipt.signature[0]==='A'?'B':'A')+receipt.signature.slice(1)},context ],
    [ receipt,{...context,key_revoked:true} ],
    [ receipt,{...context,revoked_receipt_hashes:[H(Buffer.concat([verificationReceiptBytes(body),Buffer.from(receipt.signature,'base64url')]))]} ],
    [ {...receipt,workspace_id:'foreign'},context ],
    [ sign({...body,result:'unknown'}),context ],
    [ sign({...body,result:'disproved'}),context ],
    [ sign({...body,result:'unsupported'}),context ],
    [ sign({...body,result:'timeout'}),context ],
    [ {...receipt,schema_version:pq?1:2},context ],
    [ receipt,{...context,policy:{...policy,verifier_version:'2.0'}} ],
    [ {...receipt,dependency_hashes:[...body.dependency_hashes].reverse()},context ],
    [ {...receipt,expires_at:'2026-02-30T00:00:00.000Z'},context ],
    [ receipt,{...context,policy:null} ],
    [ {...receipt,extra:'unrecognized'},context ],
    [ receipt,{...context,assertion_hash:H('different')} ]
  ];
  const [bad,badCtx]=mutations[i%mutations.length];
  add('negative-'+i,bad,badCtx,false);
}
for(const c of cases){
  const ctx={...c.context,publicKey:crypto.createPublicKey({format:'der',type:'spki',key:Buffer.from(c.context.public_key_der,'hex')})};
  assert.equal(verifyVerificationReceipt(c.receipt,ctx).accepted,c.expected,c.id);
}
// Independent implementation consumes the same signed data and independently checks all bindings.
const result=spawnSync('python3',[fileURLToPath(new URL('./check-verification-receipt-independent.py',import.meta.url))],
  {input:JSON.stringify(cases),encoding:'utf8',maxBuffer:4*1024*1024,timeout:120000});
assert.equal(result.error,undefined,result.error?.message);
assert.equal(result.status,0,result.stderr);
assert.deepEqual(JSON.parse(result.stdout),cases.map(c=>({id:c.id,accepted:c.expected})));
const corpusHash=H(JSON.stringify(cases));
if (!pq) assert.equal(corpusHash,'sha256:661cf03822bd823d7af2f1f617ee5801c4693c951fdaab3068b40061b97d0667','Golden corpus drift: review and explicitly version any fixture changes');
console.log(JSON.stringify({positive:100,negative:100,agreement:200,total:200,corpus_hash:corpusHash,fixture_only:true,...(pq?{version:2,randomized_signatures:true}:{})}));
