/** HTTPS pull transport for signed event archives. No application writes. */
import https from 'node:https';
import { exportEventBatch, verifyEventBatch } from './events.mjs';
import { assertReplicaCheckpoint } from './event-chain.mjs';
import { validateVerifiedPrincipal } from './authorization.mjs';

const ROUTE = '/v1/replica/batch';
const CAPABILITY = 'ssss:replica:read';
const DEFAULT_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST = 16 * 1024;
// No classical-only TLS key agreement or TLS 1.2 downgrade.
const PQ_TLS = Object.freeze({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768', sigalgs: 'mldsa87' });
function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid replica transport limit.');
  return value;
}
function send(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length, 'cache-control': 'no-store' });
  res.end(bytes);
}
function failure(res, status, code) { send(res, status, { error: { code } }); }
async function readJson(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('Body exceeds replica transport limit.');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

/** Host owns authentication, workspace routing, key trust and TLS credentials. */
export function createReplicaHttpsServer({ tls, authenticate, sourceForWorkspace, resolveKey,
  maxRecords = 100, maxRequestBytes = DEFAULT_REQUEST, maxResponseBytes = DEFAULT_BYTES,
  timeoutMs = 30000 } = {}) {
  if (!tls?.key || !tls?.cert || typeof authenticate !== 'function' ||
      typeof sourceForWorkspace !== 'function' || typeof resolveKey !== 'function') {
    throw new Error('TLS credentials, authentication, workspace source and key resolver are required.');
  }
  [maxRecords, maxRequestBytes, maxResponseBytes, timeoutMs].forEach(positive);
  const server = https.createServer({ ...tls, ...PQ_TLS, requestTimeout: timeoutMs,
    headersTimeout: Math.min(timeoutMs, 10000) }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== ROUTE) { req.resume(); failure(res, 404, 'not_found'); return; }
    let principal;
    try { principal = await authenticate(req); } catch {}
    if (!validateVerifiedPrincipal(principal).valid || principal.kind === 'system' ||
        !['verified', 'elevated', 'hardware'].includes(principal.authentication.assurance)) {
      req.resume(); failure(res, 401, 'unauthorized'); return;
    }
    if (!Array.isArray(principal.capabilities) || !principal.capabilities.includes(CAPABILITY)) {
      req.resume(); failure(res, 403, 'forbidden'); return;
    }
    let input;
    try {
      if (req.headers['content-type'] !== 'application/json' ||
          Number(req.headers['content-length'] || 0) > maxRequestBytes) {
        req.resume(); failure(res, 400, 'invalid_request'); return;
      }
      input = await readJson(req, maxRequestBytes);
      if (!input || Object.keys(input).some(k => !['workspace_id', 'after', 'limit'].includes(k))) throw new Error();
      assertReplicaCheckpoint(input.after, input.workspace_id);
      positive(input.limit);
      if (input.limit > maxRecords) throw new Error();
    } catch { failure(res, 400, 'invalid_request'); return; }
    if (!principal.workspaceIds.includes(input.workspace_id)) { failure(res, 403, 'forbidden'); return; }
    try {
      const source = await sourceForWorkspace(input.workspace_id);
      if (!source) { failure(res, 404, 'not_found'); return; }
      const batch = await exportEventBatch(source, { workspaceId: input.workspace_id, after: input.after,
        limit: input.limit, resolveKey, maxBytes: maxResponseBytes });
      const bytes = Buffer.byteLength(JSON.stringify(batch));
      if (bytes > maxResponseBytes) { failure(res, 413, 'batch_too_large'); return; }
      send(res, 200, batch);
    } catch (error) {
      if (error.code === 'batch_too_large') failure(res, 413, 'batch_too_large');
      else failure(res, 409, 'source_unavailable_or_conflicting');
    }
  });
  return server;
}

/** Fetch and validate one batch. No redirects, insecure TLS overrides or implicit writes. */
export async function fetchReplicaBatch(url, { workspaceId, after = null, limit = 100, token,
  resolveKey, ca, signal, timeoutMs = 30000, maxResponseBytes = DEFAULT_BYTES } = {}) {
  assertReplicaCheckpoint(after, workspaceId);
  [limit, timeoutMs, maxResponseBytes].forEach(positive);
  if (typeof resolveKey !== 'function' || typeof token !== 'string' || !token.trim()) throw new Error('Replica trust and authentication are required.');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== ROUTE ||
      endpoint.search || endpoint.hash) throw new Error('Expected an HTTPS replica batch endpoint.');
  const body = JSON.stringify({ workspace_id: workspaceId, after, limit });
  const batch = await new Promise((resolve, reject) => {
    const req = https.request(endpoint, { method: 'POST', ca, signal, rejectUnauthorized: true,
      ...PQ_TLS, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(body) } }, async res => {
      if (res.statusCode !== 200) { res.destroy(); reject(new Error('Replica request failed: HTTP ' + res.statusCode)); return; }
      try {
        if (Number(res.headers['content-length'] || 0) > maxResponseBytes) throw new Error('Replica response too large.');
        resolve(await readJson(res, maxResponseBytes));
      } catch (error) { res.destroy(); reject(error); }
    });
    const timer = setTimeout(() => req.destroy(new Error('Replica request timed out.')), timeoutMs);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end(body);
  });
  if (!Array.isArray(batch?.events) || batch.events.length > limit ||
      typeof batch.more !== 'boolean' || (batch.more && !batch.events.length)) throw new Error('Invalid replica response.');
  verifyEventBatch(batch, { workspaceId, after, resolveKey });
  return batch;
}
