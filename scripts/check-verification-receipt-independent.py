"""Independent fixture verifier using Python stdlib and OpenSSL Ed25519 and ML-DSA-87.
Consumes only synthetic test vectors. Never use this harness as an authorization boundary.
"""
import base64
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

RECEIPT_FIELDS = (
    'schema_version', 'workspace_id', 'subject_hash', 'assertion_hash', 'evidence_hash',
    'evidence_kind', 'dependency_hashes', 'assumption_hashes', 'policy_hash',
    'verifier_id', 'verifier_version', 'verifier_config_hash', 'key_id',
    'result', 'issued_at', 'expires_at'
)
POLICY_FIELDS = (
    'workspace_id', 'verifier_id', 'verifier_version', 'verifier_config_hash',
    'key_id', 'public_key_hash', 'evidence_kind'
)
KINDS = {'formal', 'empirical', 'semantic', 'provenance'}
RESULTS = {'verified', 'disproved', 'unknown', 'timeout', 'unsupported'}

def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()

def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None

def is_hash(value):
    return match(r'sha256:[a-f0-9]{64}', value)

def identifier(value):
    return match(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', value)

def hashes(value):
    return (isinstance(value, list) and len(value) <= 4096 and
            all(is_hash(v) for v in value) and value == sorted(set(value)))

def stamp(value):
    if not match(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z', value):
        raise ValueError('invalid timestamp')
    return datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%fZ')

def encode(tag, fields, obj):
    return json.dumps([tag] + [obj[k] for k in fields], ensure_ascii=True,
                      separators=(',', ':')).encode('ascii')

def accepted(r, c, directory, openssl):
    # Return acceptance only, independently of the JS error taxonomy.
    try:
        if not isinstance(r, dict) or set(r) != set(RECEIPT_FIELDS) | {'signature'}:
            return False
        if type(r['schema_version']) not in (int, float) or r['schema_version'] not in (1, 2):
            return False
        version = int(r['schema_version'])
        if c.get('requirePostQuantum') is True and version != 2:
            return False
        p = c['policy']
        if not isinstance(p, dict) or set(p) != set(POLICY_FIELDS):
            return False
        if not all(identifier(r[k]) and identifier(p[k]) for k in
                   ('workspace_id', 'verifier_id', 'verifier_version', 'key_id')):
            return False
        if not all(is_hash(r[k]) for k in ('subject_hash', 'assertion_hash',
                   'evidence_hash', 'policy_hash', 'verifier_config_hash')):
            return False
        if r['evidence_kind'] not in KINDS or r['result'] not in RESULTS:
            return False
        if not all(hashes(r[k]) and hashes(c[k]) for k in
                   ('dependency_hashes', 'assumption_hashes')):
            return False
        if not hashes(c['resolved_assumption_hashes']) or not hashes(c['revoked_receipt_hashes']):
            return False
        if type(c['key_revoked']) is not bool or c['key_revoked']:
            return False
        if not stamp(r['issued_at']) <= stamp(c['now']) < stamp(r['expires_at']):
            return False
        if not is_hash(p['public_key_hash']) or not is_hash(p['verifier_config_hash']):
            return False
        if r['policy_hash'] != digest(encode('ssss-verification-policy-v1', POLICY_FIELDS, p)):
            return False
        if any(r[k] != p[k] for k in ('workspace_id', 'verifier_id', 'verifier_version',
               'verifier_config_hash', 'key_id', 'evidence_kind')):
            return False
        if any(r[k] != c[k] for k in ('subject_hash', 'assertion_hash', 'evidence_hash',
               'dependency_hashes', 'assumption_hashes')):
            return False
        if not set(r['assumption_hashes']).issubset(c['resolved_assumption_hashes']):
            return False
        if not match(r'[A-Za-z0-9_-]{86}' if version == 1 else r'[A-Za-z0-9_-]{6170}', r['signature']):
            return False
        sig = base64.urlsafe_b64decode(r['signature'] + '==')
        if base64.urlsafe_b64encode(sig).decode().rstrip('=') != r['signature']:
            return False
        pub = bytes.fromhex(c['public_key_der'])
        if digest(pub) != p['public_key_hash']:
            return False
        # Canonical DER SPKI, exact algorithm OID and public-key size.
        prefix, length = (('302a300506032b6570032100', 44) if version == 1 else
                          ('30820a32300b060960864801650304031303820a2100', 2614))
        if len(pub) != length or not pub.startswith(bytes.fromhex(prefix)):
            return False
        data = encode('ssss-verification-receipt-v' + str(version), RECEIPT_FIELDS, r)
        if digest(data + sig) in c['revoked_receipt_hashes']:
            return False
        for name, value in [('pub.der', pub), ('body', data), ('sig', sig)]:
            (directory / name).write_bytes(value)
        proc = subprocess.run([openssl, 'pkeyutl', '-verify', '-pubin', '-keyform', 'DER',
                               '-inkey', str(directory / 'pub.der'), '-rawin',
                               '-in', str(directory / 'body'), '-sigfile', str(directory / 'sig')],
                              capture_output=True, timeout=5, check=False)
        if proc.returncode != 0:
            return False
        return r['result'] == 'verified'
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return False

def main():
    openssl = shutil.which('openssl')
    if openssl is None:
        raise RuntimeError('OpenSSL is required for independent verification')
    cases = json.load(sys.stdin)
    with tempfile.TemporaryDirectory(prefix='ssss-receipt-fixture-') as temp:
        d = Path(temp)
        print(json.dumps([{'id': v['id'], 'accepted': accepted(v['receipt'], v['context'], d, openssl)}
                          for v in cases], separators=(',', ':')))

if __name__ == '__main__':
    main()
