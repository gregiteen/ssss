/** Experimental verification-receipt v1. Authenticity is not proof of truth.
 * Trusted context MUST be supplied by the host independently of the receipt.
 * No mutation, network access, or verifier execution occurs in this module.
 */
import crypto from 'node:crypto';
import { sha256 } from './event-chain.mjs';

const versions = Object.freeze({ 1: { keyType: 'ed25519', bytes: 64 }, 2: { keyType: 'ml-dsa-87', bytes: 4627 } });
const HASH = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RESULTS = new Set(['verified', 'disproved', 'unknown', 'timeout', 'unsupported']);
const KINDS = new Set(['formal', 'empirical', 'semantic', 'provenance']);
const fields = ['schema_version', 'workspace_id', 'subject_hash', 'assertion_hash', 'evidence_hash', 'evidence_kind',
  'dependency_hashes', 'assumption_hashes', 'policy_hash', 'verifier_id', 'verifier_version',
  'verifier_config_hash', 'key_id', 'result', 'issued_at', 'expires_at'];
const policyFields = ['workspace_id', 'verifier_id', 'verifier_version', 'verifier_config_hash', 'key_id', 'public_key_hash', 'evidence_kind'];
const hash = value => typeof value === 'string' && value.length === 71 && HASH.test(value);
const id = value => typeof value === 'string' && value.length <= 128 && ID.test(value) && !/[\r\n]/.test(value);
const exact = (o, keys) => !!o && Object.getPrototypeOf(o) === Object.prototype &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const hashList = a => Array.isArray(a) && a.length <= 4096 &&
  Array.from(a).every((v, i) => hash(v) && (!i || a[i - 1] < v));
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function time(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  if (value.startsWith('0000-')) return NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString() === value ? t : NaN;
}
function validBody(b) {
  return exact(b, fields) && [1, 2].includes(b.schema_version) &&
    [b.workspace_id, b.verifier_id, b.verifier_version, b.key_id].every(id) &&
    [b.subject_hash, b.assertion_hash, b.evidence_hash, b.policy_hash, b.verifier_config_hash].every(hash) &&
    KINDS.has(b.evidence_kind) && RESULTS.has(b.result) &&
    hashList(b.dependency_hashes) && hashList(b.assumption_hashes) &&
    Number.isFinite(time(b.issued_at)) && time(b.expires_at) > time(b.issued_at);
}
function validPolicy(p) {
  return exact(p, policyFields) &&
    [p.workspace_id, p.verifier_id, p.verifier_version, p.key_id].every(id) &&
    hash(p.verifier_config_hash) && hash(p.public_key_hash) && KINDS.has(p.evidence_kind);
}
// Fixed-position JSON arrays, ASCII-only strings and sorted digest lists.
// Domain tags prevent a receipt signature from being reused in other protocols.
function encode(domain, keys, body) {
  return Buffer.from(JSON.stringify([domain, ...keys.map(k => body[k])]), 'utf8');
}
export function verificationPolicyHash(policy) {
  if (!validPolicy(policy)) throw new TypeError('Invalid verification policy');
  return 'sha256:' + sha256(encode('ssss-verification-policy-v1', policyFields, policy));
}
export function verificationReceiptBytes(body) {
  if (!validBody(body)) throw new TypeError('Invalid verification receipt body');
  return encode('ssss-verification-receipt-v' + body.schema_version, fields, body);
}
export function verificationKeyHash(publicKey) {
  if (!(publicKey instanceof crypto.KeyObject) || publicKey.type !== 'public' || !['ed25519', 'ml-dsa-87'].includes(publicKey.asymmetricKeyType)) {
    throw new TypeError('Expected an Ed25519 or ML-DSA-87 public key');
  }
  return 'sha256:' + sha256(publicKey.export({type:'spki', format:'der'}));
}
export function verifyVerificationReceipt(receipt, context) {
  const fail = reason => ({valid:false, accepted:false, reason});
  if (!receipt || ![1, 2].includes(receipt.schema_version)) return fail('unsupported_version');
  const suite = versions[receipt.schema_version];
  if (context?.requirePostQuantum === true && receipt.schema_version !== 2) return fail('post_quantum_required');
  if (!exact(receipt, [...fields, 'signature'])) return fail('invalid_receipt');
  const {signature, ...body} = receipt;
  if (!validBody(body) || typeof signature !== 'string' || signature.length !== Math.ceil(suite.bytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(signature)) return fail('invalid_receipt');
  const policy = context?.policy;
  if (!validPolicy(policy) || !context || !hash(context.subject_hash) || !hash(context.assertion_hash) ||
      !hash(context.evidence_hash) || !hashList(context.dependency_hashes) || !hashList(context.assumption_hashes) ||
      !hashList(context.resolved_assumption_hashes) || !hashList(context.revoked_receipt_hashes) ||
      typeof context.key_revoked !== 'boolean' || !Number.isFinite(time(context.now))) return fail('missing_trusted_context');
  if (context.key_revoked) return fail('revoked');
  if (body.policy_hash !== verificationPolicyHash(policy) ||
      ['workspace_id','verifier_id','verifier_version','verifier_config_hash','key_id','evidence_kind'].some(k => body[k] !== policy[k])) return fail('policy_mismatch');
  if (body.subject_hash !== context.subject_hash || body.assertion_hash !== context.assertion_hash ||
      body.evidence_hash !== context.evidence_hash || !sameList(body.dependency_hashes, context.dependency_hashes) ||
      !sameList(body.assumption_hashes, context.assumption_hashes)) return fail('binding_mismatch');
  if (time(context.now) < time(body.issued_at) || time(context.now) >= time(body.expires_at)) return fail('stale');
  const bytes = verificationReceiptBytes(body);
  const sig = Buffer.from(signature, 'base64url');
  if (sig.length !== suite.bytes || sig.toString('base64url') !== signature) return fail('invalid_signature');
  try {
    if (context.publicKey?.asymmetricKeyType !== suite.keyType || verificationKeyHash(context.publicKey) !== policy.public_key_hash) return fail('untrusted_key');
    if (!crypto.verify(null, bytes, context.publicKey, sig)) return fail('invalid_signature');
  } catch { return fail('untrusted_key'); }
  const receiptHash = 'sha256:' + sha256(Buffer.concat([bytes, sig]));
  if (context.revoked_receipt_hashes.includes(receiptHash)) return fail('revoked');
  if (body.assumption_hashes.some(h => !context.resolved_assumption_hashes.includes(h))) return fail('unresolved_assumptions');
  return {valid:true, accepted:body.result === 'verified', attested_result:body.result, evidence_kind:body.evidence_kind, receipt_hash:receiptHash};
}
