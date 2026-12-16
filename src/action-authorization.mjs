/** Experimental action authorization v1; no external effects or signing keys. */
import crypto from 'node:crypto';
import { sha256 } from './event-chain.mjs';
import { verificationKeyHash } from './verification-receipt.mjs';
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH=/^sha256:[a-f0-9]{64}$/;
const isId=x=>typeof x==='string'&&x.length<=128&&ID.test(x)&&!/[\r\n]/.test(x);
const isHash=x=>typeof x==='string'&&x.length===71&&HASH.test(x);
const exact=(o,fields)=>!!o&&Object.getPrototypeOf(o)===Object.prototype&&Reflect.ownKeys(o).length===fields.length&&fields.every(k=>{const d=Object.getOwnPropertyDescriptor(o,k);return d?.enumerable===true&&Object.hasOwn(d,'value');});
const intentFields=['schema_version','principal_id','principal_kind','workspace_id','tool_id','target_id','args_hash','before_hash','after_hash','policy_hash','tool_hash','effect','impact'];
const scopeFields=['principal_id','principal_kind','workspace_id','tool_id','target_id','policy_hash','tool_hash','effect','impact'];
const grantFields=['schema_version','intent_hash','nonce','issuer_id','key_id','issued_at','expires_at'];
const approvalFields=['schema_version','grant_hash','issuer_id','key_id','issued_at','expires_at'];
const encode=(domain,fields,o)=>Buffer.from(JSON.stringify([domain,...fields.map(k=>o[k])]),'utf8');
const digest=b=>'sha256:'+sha256(b);
const time=t=>Number.isSafeInteger(t)&&t>=0;
const interval=o=>time(o.issued_at)&&time(o.expires_at)&&o.expires_at>o.issued_at;
const validScope=o=>['principal_id','workspace_id','tool_id','target_id'].every(k=>isId(o[k]))&&['human','agent','service','system'].includes(o.principal_kind)&&isHash(o.policy_hash)&&isHash(o.tool_hash)&&['local_atomic','external_non_atomic'].includes(o.effect)&&['normal','high'].includes(o.impact);
const validIntent=o=>exact(o,intentFields)&&o.schema_version===1&&validScope(o)&&['args_hash','before_hash','after_hash'].every(k=>isHash(o[k]));
export function actionIntentHash(intent){if(!validIntent(intent))throw new TypeError('Invalid action intent');return digest(encode('ssss-action-intent-v1',intentFields,intent));}
export function actionGrantBytes(body){if(!exact(body,grantFields)||body.schema_version!==1||!isHash(body.intent_hash)||![body.nonce,body.issuer_id,body.key_id].every(isId)||!interval(body))throw new TypeError('Invalid action grant');return encode('ssss-action-grant-v1',grantFields,body);}
export function actionApprovalBytes(body){if(!exact(body,approvalFields)||body.schema_version!==1||!isHash(body.grant_hash)||![body.issuer_id,body.key_id].every(isId)||!interval(body))throw new TypeError('Invalid action approval');return encode('ssss-action-approval-v1',approvalFields,body);}
function authority(a){return !!a&&isId(a.issuer_id)&&isId(a.key_id)&&isHash(a.public_key_hash)&&a.publicKey instanceof crypto.KeyObject&&a.publicKey.type==='public'&&a.publicKey.asymmetricKeyType==='ml-dsa-87'&&verificationKeyHash(a.publicKey)===a.public_key_hash;}
function signature(receipt,fields,bytesFor,trust,now){
 if(!exact(receipt,[...fields,'signature'])||!authority(trust)||receipt.issuer_id!==trust.issuer_id||receipt.key_id!==trust.key_id||typeof receipt.signature!=='string'||receipt.signature.length!==6170||!/^[A-Za-z0-9_-]+$/.test(receipt.signature))return null;
 const {signature:encoded,...body}=receipt;const bytes=bytesFor(body);const sig=Buffer.from(encoded,'base64url');
 if(now<body.issued_at||now>=body.expires_at||sig.length!==4627||sig.toString('base64url')!==encoded||!crypto.verify(null,bytes,trust.publicKey,sig))return null;
 return digest(Buffer.concat([bytes,sig]));
}
/** Host supplies the actual normalized action and independent current trust. */
export function verifyActionAuthorization(grant,approval,context){
 const deny=reason=>({allowed:false,reason});
 try{
  if(!context||!validIntent(context.intent)||!time(context.now)||typeof context.halted!=='boolean'||!Array.isArray(context.revoked_nonces)||!context.revoked_nonces.every(isId)||!Array.isArray(context.revoked_key_ids)||!context.revoked_key_ids.every(isId))return deny('missing_trusted_context');
  if(context.halted)return deny('halted');
  if(!exact(grant,[...grantFields,'signature'])||grant.intent_hash!==actionIntentHash(context.intent))return deny('intent_mismatch');
  if(context.revoked_nonces.includes(grant.nonce)||context.revoked_key_ids.includes(grant.key_id))return deny('revoked');
  const grantHash=signature(grant,grantFields,actionGrantBytes,context.issuer,context.now);if(!grantHash)return deny('invalid_grant');
  if(context.intent.impact==='high'){
   if(!authority(context.approver)||context.approver.public_key_hash===context.issuer.public_key_hash||context.approver.issuer_id===context.issuer.issuer_id||context.approver.key_id===context.issuer.key_id)return deny('independent_approval_required');
   if(!exact(approval,[...approvalFields,'signature'])||approval.grant_hash!==grantHash||context.revoked_key_ids.includes(approval.key_id)||!signature(approval,approvalFields,actionApprovalBytes,context.approver,context.now))return deny('invalid_approval');
  }else if(approval!==undefined&&approval!==null)return deny('unexpected_approval');
  return {allowed:true,grant_hash:grantHash};
 }catch{return deny('invalid_authorization');}
}
/** Single-target, process-local reference only. No I/O, callbacks or external actions. */
export function createReferenceActionBroker({scope,initialStateHash,issuer,approver,clock}={}){
 if(!exact(scope,scopeFields)||!validScope(scope)||!isHash(initialStateHash)||!authority(issuer)||typeof clock!=='function')throw new TypeError('Invalid trusted broker configuration');
 const policy=Object.freeze({...scope});const trustedIssuer=Object.freeze({...issuer});const trustedApprover=approver?Object.freeze({...approver}):undefined;
 let current=initialStateHash,halted=false,lastNow=-1;const used=new Set(),revoked=new Set(),revokedKeys=new Set();
 return Object.freeze({
  state:()=>Object.freeze({state_hash:current,halted,consumed:used.size}),
  halt:()=>{halted=true;},
  revokeNonce:nonce=>{if(!isId(nonce))throw new TypeError('Invalid nonce');revoked.add(nonce);},
  revokeKey:key=>{if(!isId(key))throw new TypeError('Invalid key');revokedKeys.add(key);},
  commit({intent,grant,approval}={}){
   const deny=reason=>({committed:false,reason});
   if(halted)return deny('halted');
   if(!validIntent(intent)||scopeFields.some(k=>intent[k]!==policy[k]))return deny('scope_mismatch');
   if(intent.effect!=='local_atomic')return deny('unsupported_external_effect');
   if(!exact(grant,[...grantFields,'signature'])||used.has(grant.nonce))return deny('replayed_or_missing_grant');
   if(approval!=null&&!exact(approval,[...approvalFields,'signature']))return deny('invalid_approval');
   intent=Object.freeze({...intent});grant=Object.freeze({...grant});approval=approval==null?approval:Object.freeze({...approval});
   if(intent.before_hash!==current)return deny('stale_state');
   let now;try{now=clock();}catch{return deny('clock_unavailable');}
   if(!time(now)||now<lastNow)return deny('clock_invalid_or_rollback');lastNow=now;
   const result=verifyActionAuthorization(grant,approval,{intent,now,issuer:trustedIssuer,approver:trustedApprover,halted,revoked_nonces:[...revoked],revoked_key_ids:[...revokedKeys]});
   if(!result.allowed)return deny(result.reason);
   // No awaits or effect callbacks: the in-memory CAS and nonce consumption are one step.
   if(halted||used.has(grant.nonce)||current!==intent.before_hash)return deny('state_changed');
   used.add(grant.nonce);current=intent.after_hash;
   return Object.freeze({committed:true,grant_hash:result.grant_hash,state_hash:current});
  }
 });
}
