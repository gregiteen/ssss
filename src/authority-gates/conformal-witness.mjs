/**
 * Gate 4: Conformal Witness Abstention Gate at System 1 Mutation Points.
 *
 * At an irreducible ambiguity branch (mutation point), a calibrated micro-model
 * emits structured witness bindings (vid, expected_val) plus calibrated margin Δp.
 *
 * Enforcement:
 *   1. O(1) VFS witness check: if live VFS dereference contradicts expected_val,
 *      reject immediately before state mutation.
 *   2. Conformal abstention band [τ_low, τ_high]: if Δp falls inside [τ_low, τ_high]
 *      or below τ_low, halt pre-append with zero state mutation (ABSTAIN / REJECT).
 *   3. Only when all witnesses match live VFS AND Δp > τ_high may mutation proceed.
 */

export const WITNESS_DECISION = Object.freeze({
  ACCEPT: 'ACCEPT',
  ABSTAIN: 'ABSTAIN',
  REJECT_WITNESS_MISMATCH: 'REJECT_WITNESS_MISMATCH',
  REJECT_LOW_MARGIN: 'REJECT_LOW_MARGIN',
});

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

/**
 * Evaluate a conformal witness proposal against live VFS state.
 *
 * @param {object} proposal
 * @param {Array<{vid: string, expected_val: any}>} proposal.witnesses
 * @param {number} proposal.margin - calibrated margin Δp ∈ [0, 1]
 * @param {(vid: string) => any} dereferenceVfs - O(1) lookup of live VFS state by witness vid
 * @param {{ tauLow?: number, tauHigh?: number }} [thresholds]
 * @returns {{ ok: boolean, decision: string, mutated: boolean, mismatch?: {vid: string, expected: any, actual: any}, margin: number, thresholds: {tauLow: number, tauHigh: number} }}
 */
export function evaluateConformalWitness(proposal, dereferenceVfs, thresholds = {}) {
  const tauLow = typeof thresholds.tauLow === 'number' ? thresholds.tauLow : 0.15;
  const tauHigh = typeof thresholds.tauHigh === 'number' ? thresholds.tauHigh : 0.35;

  if (tauLow < 0 || tauHigh > 1 || tauLow > tauHigh) {
    throw new RangeError(`Invalid conformal abstention band [${tauLow}, ${tauHigh}]`);
  }
  if (typeof dereferenceVfs !== 'function') {
    throw new TypeError('dereferenceVfs must be a function');
  }
  if (!proposal || typeof proposal !== 'object' || !Array.isArray(proposal.witnesses) || proposal.witnesses.length === 0) {
    throw new TypeError('proposal must include a non-empty witnesses array');
  }
  if (typeof proposal.margin !== 'number' || Number.isNaN(proposal.margin)) {
    throw new TypeError('proposal.margin must be a finite number');
  }

  // 1. O(1) per-witness live VFS dereference check
  for (const w of proposal.witnesses) {
    if (!w || typeof w.vid !== 'string' || !w.vid.trim()) {
      throw new TypeError('Each witness must have a non-empty string "vid"');
    }
    const actual = dereferenceVfs(w.vid);
    if (!deepEqual(actual, w.expected_val)) {
      return {
        ok: false,
        decision: WITNESS_DECISION.REJECT_WITNESS_MISMATCH,
        mutated: false,
        mismatch: { vid: w.vid, expected: w.expected_val, actual },
        margin: proposal.margin,
        thresholds: { tauLow, tauHigh },
      };
    }
  }

  // 2. Conformal abstention band check
  if (proposal.margin < tauLow) {
    return {
      ok: false,
      decision: WITNESS_DECISION.REJECT_LOW_MARGIN,
      mutated: false,
      margin: proposal.margin,
      thresholds: { tauLow, tauHigh },
    };
  }

  if (proposal.margin <= tauHigh) {
    return {
      ok: false,
      decision: WITNESS_DECISION.ABSTAIN,
      mutated: false,
      margin: proposal.margin,
      thresholds: { tauLow, tauHigh },
    };
  }

  return {
    ok: true,
    decision: WITNESS_DECISION.ACCEPT,
    mutated: false,
    margin: proposal.margin,
    thresholds: { tauLow, tauHigh },
  };
}
