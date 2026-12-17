/** Authenticated PQ HTTPS transport for the independently hosted witness.
 * Identity, TLS material, workspace routing and service lifetime belong to the host.
 */
import https from 'node:https';
import {validateVerifiedPrincipal} from './authorization.mjs';
const route='/v1/witness/checkpoint';
const pq=Object.freeze({minVersion:'TLSv1.3',maxVersion:'TLSv1.3',ecdhCurve:'X25519MLKEM768',sigalgs:'mldsa87'});
const positive=x=>{if(!Number.isSafeInteger(x)||x<1)throw Error('Invalid witness transport bound');return x;};
const workspace=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x);
async function json(stream,max){
 let size=0;const chunks=[];
 for await(const chunk of stream){size+=chunk.length;if(size>max)throw Error('Witness body exceeds bound');chunks.push(chunk);}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}
function send(res,status,body,max){
 if(res.destroyed||res.writableEnded)return;
 let data=Buffer.from(JSON.stringify(body));
 if(data.length>max){status=413;data=Buffer.from('{"error":"response_too_large"}');}
 res.writeHead(status,{'content-type':'application/json','content-length':data.length,'cache-control':'no-store'});
 res.end(data);
}
function validPrincipal(p){
 return validateVerifiedPrincipal(p).valid&&p.kind!=='system'&&['verified','elevated','hardware'].includes(p.authentication.assurance)&&Array.isArray(p.capabilities);
}
export function createCheckpointWitnessHttpsServer({tls,authenticate,serviceForWorkspace,maxRequestBytes=1024*1024,maxResponseBytes=16384,timeoutMs=30000}={}){
 if(!tls?.key||!tls?.cert||typeof authenticate!=='function'||typeof serviceForWorkspace!=='function')throw Error('Witness HTTPS owner binding required');
 [maxRequestBytes,maxResponseBytes,timeoutMs].forEach(positive);
 return https.createServer({...tls,...pq,requestTimeout:timeoutMs,headersTimeout:Math.min(timeoutMs,10000)},async(req,res)=>{
  const fail=(status,error)=>send(res,status,{error},maxResponseBytes);
  if(req.method!=='POST'||req.url!==route){req.resume();fail(404,'not_found');return;}
  let principal;
  try{principal=await authenticate(req);}catch{}
  if(!validPrincipal(principal)){req.resume();fail(401,'unauthorized');return;}
  let input;
  try{
   if(req.headers['content-type']!=='application/json'||Number(req.headers['content-length']||0)>maxRequestBytes)throw Error();
   input=await json(req,maxRequestBytes);
   if(!workspace(input?.workspaceId)||!['read','advance'].includes(input.action))throw Error();
  }catch{req.resume();fail(400,'invalid_request');return;}
  if(!principal.workspaceIds.includes(input.workspaceId)||!principal.capabilities.includes('ssss:witness:'+input.action)){fail(403,'forbidden');return;}
  try{
   const service=await serviceForWorkspace(input.workspaceId);
   if(!service||typeof service.handle!=='function'){fail(404,'not_found');return;}
   // Reauthenticate after body acquisition and routing. Service additionally
   // checks its owner authorization immediately before the durable mutation.
   const fresh=await authenticate(req);
   if(!validPrincipal(fresh)||fresh.id!==principal.id||fresh.kind!==principal.kind||
     !fresh.workspaceIds.includes(input.workspaceId)||!fresh.capabilities.includes('ssss:witness:'+input.action)){fail(403,'forbidden');return;}
   if(req.aborted||res.destroyed)return;
   const result=await service.handle(fresh,input);
   send(res,200,result,maxResponseBytes);
  }catch{fail(409,'witness_unavailable_or_conflicting');}
 });
}
export function createCheckpointWitnessHttpsRequest(url,{ca,token,timeoutMs=30000,maxRequestBytes=1024*1024,maxResponseBytes=16384}={}){
 const endpoint=new URL(url);
 if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.pathname!==route||endpoint.search||endpoint.hash||!ca||typeof token!=='function')throw Error('Explicit HTTPS witness trust and token provider required');
 [maxRequestBytes,maxResponseBytes,timeoutMs].forEach(positive);
 return async input=>{
  const body=Buffer.from(JSON.stringify(input));
  if(body.length>maxRequestBytes)throw Error('Witness request too large');
  const credential=await token();
  if(typeof credential!=='string'||!credential.trim()||/[\r\n]/.test(credential))throw Error('Witness authentication unavailable');
  return new Promise((resolve,reject)=>{
   const req=https.request(endpoint,{...pq,ca,rejectUnauthorized:true,method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json','content-length':body.length}},async res=>{
    if(res.statusCode!==200){res.destroy();reject(Error('Witness HTTP '+res.statusCode));return;}
    try{
     if(res.headers['content-type']!=='application/json'||Number(res.headers['content-length']||0)>maxResponseBytes)throw Error('Invalid witness response');
     resolve(await json(res,maxResponseBytes));
    }catch(e){res.destroy();reject(e);}
   });
   const timer=setTimeout(()=>req.destroy(Error('Witness request timed out')),timeoutMs);
   req.once('error',reject);req.once('close',()=>clearTimeout(timer));req.end(body);
  });
 };
}
