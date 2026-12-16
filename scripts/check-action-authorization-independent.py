"""Independent wire verifier for synthetic action authorization vectors, not a host broker."""
import base64
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

INTENT = 'schema_version principal_id principal_kind workspace_id tool_id target_id args_hash before_hash after_hash policy_hash tool_hash effect impact'.split()
GRANT = 'schema_version intent_hash nonce issuer_id key_id issued_at expires_at'.split()
APPROVAL = 'schema_version grant_hash issuer_id key_id issued_at expires_at'.split()
def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None
def ident(v): return match(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', v)
def digest(v): return 'sha256:' + hashlib.sha256(v).hexdigest()
def hash_ok(v): return match(r'sha256:[a-f0-9]{64}', v)
def stamp(v): return type(v) is int and 0 <= v <= 9007199254740991
def exact(v, fields): return isinstance(v, dict) and set(v) == set(fields)
def v1(v): return type(v) is int and v == 1
def encode(domain, fields, body):
    return json.dumps([domain]+[body[k] for k in fields], ensure_ascii=True, separators=(',', ':')).encode('ascii')
def valid_intent(i):
    return (exact(i, INTENT) and v1(i['schema_version']) and
            all(ident(i[k]) for k in ('principal_id','workspace_id','tool_id','target_id')) and
            all(hash_ok(i[k]) for k in ('args_hash','before_hash','after_hash','policy_hash','tool_hash')) and
            i['principal_kind'] in ('human','agent','service','system') and
            i['effect'] in ('local_atomic','external_non_atomic') and i['impact'] in ('normal','high'))
def signed_hash(r, fields, domain, trust, now, directory, openssl):
    if not exact(r, fields+['signature']) or not v1(r['schema_version']): return None
    if not all(ident(r[k]) and r[k] == trust[k] for k in ('issuer_id','key_id')): return None
    if not stamp(r['issued_at']) or not stamp(r['expires_at']) or not r['issued_at'] <= now < r['expires_at']: return None
    if not match(r'[A-Za-z0-9_-]{6170}',r['signature']): return None
    sig=base64.urlsafe_b64decode(r['signature']+'==')
    if len(sig)!=4627 or base64.urlsafe_b64encode(sig).decode().rstrip('=')!=r['signature']: return None
    pub=bytes.fromhex(trust['public_key_der'])
    if len(pub)!=2614 or not pub.startswith(bytes.fromhex('30820a32300b060960864801650304031303820a2100')) or digest(pub)!=trust['public_key_hash']: return None
    data=encode(domain,fields,r)
    for name, value in [('pub.der',pub),('body',data),('sig',sig)]: (directory/name).write_bytes(value)
    result=subprocess.run([openssl,'pkeyutl','-verify','-pubin','-keyform','DER','-inkey',str(directory/'pub.der'),'-rawin','-in',str(directory/'body'),'-sigfile',str(directory/'sig')],capture_output=True,timeout=5)
    return digest(data+sig) if result.returncode==0 else None

def accepted(case, directory, openssl):
    try:
        c=case['context']; i=c['intent']; g=case['grant']; a=case['approval']; issuer=c['issuer']; now=c['now']
        if not valid_intent(i) or not stamp(now) or c['halted'] is not False: return False
        if not all(isinstance(c[k],list) and all(ident(x) for x in c[k]) for k in ('revoked_nonces','revoked_key_ids')): return False
        if not exact(g,GRANT+['signature']) or not ident(g['nonce']) or g['nonce'] in c['revoked_nonces'] or g['key_id'] in c['revoked_key_ids']: return False
        if g['intent_hash']!=digest(encode('ssss-action-intent-v1',INTENT,i)): return False
        gh=signed_hash(g,GRANT,'ssss-action-grant-v1',issuer,now,directory,openssl)
        if gh is None: return False
        if i['impact']=='normal': return a is None
        reviewer=c['approver']
        if any(reviewer[k]==issuer[k] for k in ('issuer_id','key_id','public_key_hash')): return False
        if not exact(a,APPROVAL+['signature']) or a['grant_hash']!=gh or a['key_id'] in c['revoked_key_ids']: return False
        return signed_hash(a,APPROVAL,'ssss-action-approval-v1',reviewer,now,directory,openssl) is not None
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError): return False

if __name__=='__main__':
    openssl=shutil.which('openssl')
    if not openssl: raise SystemExit('OpenSSL required')
    with tempfile.TemporaryDirectory() as tmp:
        print(json.dumps([{'id':c['id'],'accepted':accepted(c,Path(tmp),openssl)} for c in json.load(sys.stdin)]))
