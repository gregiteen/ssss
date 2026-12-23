/**
 * Gate 2: Atomic Post-Lease Support-Cone Hashing (Stage 3.5).
 *
 * Closes Time-of-Check-to-Time-of-Use (TOCTOU) drift by replaying certificate
 * verification while Stage 2 (Lease & Quorum Gate) holds an exclusive lock.
 *
 * Structural width-subtyping: hashes ONLY the declared frontmatter support cone
 * (p_1:k_1, ..., p_r:k_r) so additive schema edits outside the cone do not
 * invalidate existing certificates.
 */

import crypto from 'node:crypto';

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonicalizeValue(value[key]);
  }
  return sorted;
}

function getNestedKey(obj, keyPath) {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = String(keyPath).split('.');
  let current = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/**
 * Compute a deterministic SHA-256 hash over a declared frontmatter support cone.
 *
 * @param {Map<string, object> | Record<string, object>} frontmatterByPath
 * @param {Array<{path: string, key: string}>} supportCone
 * @returns {string} hex SHA-256 digest
 */
export function hashSupportCone(frontmatterByPath, supportCone) {
  if (!Array.isArray(supportCone) || supportCone.length === 0) {
    throw new TypeError('supportCone must be a non-empty array of { path, key } descriptors');
  }

  const normalizedEntries = supportCone
    .map((entry) => {
      if (!entry || typeof entry.path !== 'string' || typeof entry.key !== 'string') {
        throw new TypeError('Each support cone entry must specify string "path" and "key"');
      }
      return { path: entry.path.trim(), key: entry.key.trim() };
    })
    .sort((a, b) => (a.path === b.path ? a.key.localeCompare(b.key) : a.path.localeCompare(b.path)));

  const snapshot = normalizedEntries.map(({ path, key }) => {
    const doc = frontmatterByPath instanceof Map
      ? frontmatterByPath.get(path)
      : frontmatterByPath?.[path];
    const value = getNestedKey(doc, key);
    return {
      path,
      key,
      present: value !== undefined,
      value: value === undefined ? null : canonicalizeValue(value),
    };
  });

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(snapshot))
    .digest('hex');
}

/**
 * Verify Stage 3.5 post-lease support-cone integrity atomically inside an exclusive lease.
 *
 * @param {object} options
 * @param {() => Promise<() => void> | (() => void)} options.acquireLease - acquires exclusive Stage 2 lock and returns release fn
 * @param {() => Map<string, object> | Record<string, object>} options.readLiveFrontmatter - reads current VFS frontmatter under lock
 * @param {Array<{path: string, key: string}>} options.supportCone
 * @param {string} options.expectedConeHash - hash recorded when the certificate was prepared
 * @param {(liveState: object) => boolean | { ok: boolean, reason?: string }} [options.verifyCertificate]
 * @param {() => Promise<any> | any} options.commit - atomic commit callback executed only if Stage 3.5 passes
 * @returns {Promise<{ ok: boolean, code: string, actualConeHash: string, expectedConeHash: string, result?: any, reason?: string }>}
 */
export async function executePostLeaseCommit({
  acquireLease,
  readLiveFrontmatter,
  supportCone,
  expectedConeHash,
  verifyCertificate,
  commit,
}) {
  if (typeof acquireLease !== 'function') {
    throw new TypeError('acquireLease must be a function');
  }
  if (typeof readLiveFrontmatter !== 'function') {
    throw new TypeError('readLiveFrontmatter must be a function');
  }
  if (typeof commit !== 'function') {
    throw new TypeError('commit must be a function');
  }

  const release = await acquireLease();
  try {
    const liveFrontmatter = await readLiveFrontmatter();
    const actualConeHash = hashSupportCone(liveFrontmatter, supportCone);

    if (actualConeHash !== expectedConeHash) {
      return {
        ok: false,
        code: 'TOCTOU_SUPPORT_CONE_DRIFT',
        actualConeHash,
        expectedConeHash,
        reason: 'Live frontmatter support cone drifted after lease acquisition; commit aborted',
      };
    }

    if (typeof verifyCertificate === 'function') {
      const verdict = await verifyCertificate(liveFrontmatter);
      const passed = typeof verdict === 'boolean' ? verdict : Boolean(verdict?.ok);
      if (!passed) {
        return {
          ok: false,
          code: 'STAGE_3_5_PROOF_REJECTED',
          actualConeHash,
          expectedConeHash,
          reason: typeof verdict === 'object' && verdict?.reason
            ? verdict.reason
            : 'Certificate replay failed inside Stage 3.5 post-lease gate',
        };
      }
    }

    const result = await commit();
    return {
      ok: true,
      code: 'COMMITTED',
      actualConeHash,
      expectedConeHash,
      result,
    };
  } finally {
    if (typeof release === 'function') {
      await release();
    }
  }
}
