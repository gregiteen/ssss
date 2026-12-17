/** Synthetic child process for action journal crash tests; never production keys. */
import crypto from 'node:crypto';
import path from 'node:path';
import {createJournalActionBroker,openActionNonceStore} from '../src/action-authorization.mjs';
import {JsonlEventStore} from '../src/events.mjs';
let serial=0;
const pending=new Map();
const call=(method,args)=>new Promise((resolve,reject)=>{
 const id=++serial;pending.set(id,{resolve,reject});process.send({method,args,id});
});
process.on('message',async m=>{
 if(m.type==='reply'){const p=pending.get(m.id);if(p){pending.delete(m.id);p.resolve(m.value);}return;}
 if(m.type!=='start')return;
 try{
  const pub=t=>({...t,publicKey:crypto.createPublicKey(t.pem)});
  const privateKey=crypto.createPrivateKey(m.signing);
  const publicKey=crypto.createPublicKey(privateKey);
  const index=m.indexed?await openActionNonceStore(path.join(m.root,'nonce.sqlite')):null;
  const broker=createJournalActionBroker({nonceProof:index?x=>index.prepare(x):undefined,scope:m.scope,initialStateHash:m.initialStateHash,issuer:pub(m.issuer),approver:pub(m.approver),
   clock:()=>150,control:()=>({halted:false,revoked_nonces:[],revoked_key_ids:[]}),
   store:new JsonlEventStore(path.join(m.root,'events'),{signing:{keyId:'journal',privateKey},requirePostQuantum:true}),
   lockPath:path.join(m.root,'broker.lock'),journalWorkspace:'actions',
   resolveKey:id=>id==='journal'?publicKey:null,
   witness:{read:()=>call('read',[]),advance:(a,b)=>call('advance',[a,b])}});
  let result;try{result=await broker.commit(m.input);}finally{index?.close();}
  process.send({result},()=>process.disconnect());
 }catch(e){process.send({error:String(e)},()=>process.disconnect());}
});
