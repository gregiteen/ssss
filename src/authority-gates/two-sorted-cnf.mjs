/**
 * Gate 1: Two-Sorted Canonical CNF Polarity Validator & CDCL Conflict Extractor.
 *
 * Enforces Conservative Authority Extension by partitioning propositional variables
 * into disjoint sorts:
 *   - D: Deterministic Kernel Facts (cryptographic auth signatures, settled entitlements,
 *        locked frontmatter hashes)
 *   - E: Epistemic Model Estimates (calibrated micro-models, external prose)
 *
 * Rules:
 *   1. Every variable must belong to exactly one sort (D or E). Mixed or undeclared
 *      variables are rejected fail-closed.
 *   2. Every clause C_k guarding an irreversible state transition or external outbox
 *      must satisfy C_k ∩ D+ = ∅ (blocking oracle laundering: epistemic models cannot
 *      mint positive deterministic authorization axioms).
 *   3. A deterministic target literal cannot be derived solely from E-sort literals.
 *   4. On failure under a kernel fact assignment, extracts a minimal falsifying
 *      countermodel σ_cex and negates it into a CDCL conflict clause
 *      C_conflict = ¬(⋀_{i ∈ core} ℓ_i).
 */

export const SORT_DETERMINISTIC = 'D';
export const SORT_EPISTEMIC = 'E';

const VALID_SORTS = new Set([SORT_DETERMINISTIC, SORT_EPISTEMIC]);

/**
 * Normalize and validate a literal object: { var: string, sort: 'D'|'E', negated?: boolean }.
 */
export function normalizeLiteral(literal) {
  if (!literal || typeof literal !== 'object') {
    throw new TypeError('Literal must be an object');
  }
  const variable = typeof literal.var === 'string' ? literal.var.trim() : '';
  if (!variable) {
    throw new TypeError('Literal requires a non-empty string "var"');
  }
  const sort = literal.sort;
  if (!VALID_SORTS.has(sort)) {
    throw new TypeError(`Literal "${variable}" has invalid sort "${String(sort)}" (expected "D" or "E")`);
  }
  return {
    var: variable,
    sort,
    negated: Boolean(literal.negated),
  };
}

/**
 * Validate a Two-Sorted Canonical CNF certificate guarding an irreversible transition or outbox.
 *
 * @param {object} certificate
 * @param {Array<{id?: string, guardsIrreversible?: boolean, literals: Array<{var: string, sort: 'D'|'E', negated?: boolean}>}>} certificate.clauses
 * @param {Array<{derived: {var: string, sort: 'D'|'E', negated?: boolean}, premises: Array<{var: string, sort: 'D'|'E', negated?: boolean}>}>} [certificate.resolutions]
 * @returns {{ ok: boolean, errors: Array<{code: string, message: string, clauseIndex?: number}>, sorts: Record<string, 'D'|'E'> }}
 */
export function validateTwoSortedCNF(certificate) {
  const errors = [];
  const sorts = Object.create(null);

  if (!certificate || typeof certificate !== 'object' || !Array.isArray(certificate.clauses) || certificate.clauses.length === 0) {
    return {
      ok: false,
      errors: [{ code: 'EMPTY_CERTIFICATE', message: 'CNF certificate must contain at least one clause' }],
      sorts: {},
    };
  }

  for (let i = 0; i < certificate.clauses.length; i++) {
    const clause = certificate.clauses[i];
    if (!clause || !Array.isArray(clause.literals) || clause.literals.length === 0) {
      errors.push({ code: 'EMPTY_CLAUSE', clauseIndex: i, message: `Clause ${i} must contain at least one literal` });
      continue;
    }

    const guardsIrreversible = clause.guardsIrreversible !== false;
    let hasDeterministic = false;
    let hasPositiveDeterministic = false;
    let hasEpistemic = false;

    for (const rawLit of clause.literals) {
      let lit;
      try {
        lit = normalizeLiteral(rawLit);
      } catch (err) {
        errors.push({ code: 'INVALID_LITERAL', clauseIndex: i, message: err.message });
        continue;
      }

      if (sorts[lit.var] && sorts[lit.var] !== lit.sort) {
        errors.push({
          code: 'SORT_COLLISION',
          clauseIndex: i,
          message: `Variable "${lit.var}" declared in both sort ${sorts[lit.var]} and ${lit.sort}`,
        });
      } else {
        sorts[lit.var] = lit.sort;
      }

      if (lit.sort === SORT_DETERMINISTIC) {
        hasDeterministic = true;
        if (!lit.negated) {
          hasPositiveDeterministic = true;
        }
      } else if (lit.sort === SORT_EPISTEMIC) {
        hasEpistemic = true;
      }
    }

    if (guardsIrreversible && hasPositiveDeterministic) {
      errors.push({
        code: 'ORACLE_LAUNDERING_POLARITY',
        clauseIndex: i,
        message: `Irreversible guard clause ${i} violates C_k ∩ D+ = ∅ (contains positive D-literal)`,
      });
    }

    if (guardsIrreversible && !hasDeterministic && hasEpistemic) {
      errors.push({
        code: 'UNGROUNDED_EPISTEMIC_GUARD',
        clauseIndex: i,
        message: `Irreversible guard clause ${i} contains only E-literals without deterministic grounding`,
      });
    }
  }

  if (Array.isArray(certificate.resolutions)) {
    for (let r = 0; r < certificate.resolutions.length; r++) {
      const step = certificate.resolutions[r];
      if (!step || !step.derived || !Array.isArray(step.premises) || step.premises.length === 0) {
        errors.push({ code: 'INVALID_RESOLUTION_STEP', message: `Resolution step ${r} is malformed` });
        continue;
      }
      let derived;
      let premises;
      try {
        derived = normalizeLiteral(step.derived);
        premises = step.premises.map(normalizeLiteral);
      } catch (err) {
        errors.push({ code: 'INVALID_RESOLUTION_LITERAL', message: err.message });
        continue;
      }
      if (sorts[derived.var] && sorts[derived.var] !== derived.sort) {
        errors.push({
          code: 'SORT_COLLISION',
          message: `Resolution derived variable "${derived.var}" conflicts with declared sort ${sorts[derived.var]}`,
        });
      }
      const allEpistemicPremises = premises.every((p) => p.sort === SORT_EPISTEMIC);
      if (derived.sort === SORT_DETERMINISTIC && allEpistemicPremises) {
        errors.push({
          code: 'EPISTEMIC_TO_DETERMINISTIC_DERIVATION',
          message: `Resolution step ${r} attempts to derive deterministic literal "${derived.var}" solely from E-literals`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    sorts: { ...sorts },
  };
}

/**
 * Evaluate a validated Two-Sorted CNF certificate against a truth assignment.
 * If any clause is falsified, extracts the minimal falsifying countermodel σ_cex
 * and derives the CDCL conflict clause C_conflict = ¬(⋀_{i ∈ core} ℓ_i).
 *
 * @param {object} certificate
 * @param {Record<string, boolean>} assignment
 * @returns {{ ok: boolean, satisfied: boolean, countermodel: Record<string, boolean> | null, conflictClause: Array<{var: string, sort: 'D'|'E', negated: boolean}> | null, validationErrors: Array<object> }}
 */
export function evaluateTwoSortedCNF(certificate, assignment = {}) {
  const validation = validateTwoSortedCNF(certificate);
  if (!validation.ok) {
    return {
      ok: false,
      satisfied: false,
      countermodel: null,
      conflictClause: null,
      validationErrors: validation.errors,
    };
  }

  for (const clause of certificate.clauses) {
    const normalized = clause.literals.map(normalizeLiteral);
    const clauseTrue = normalized.some((lit) => {
      const val = Boolean(assignment[lit.var]);
      return lit.negated ? !val : val;
    });

    if (!clauseTrue) {
      // Minimal falsifying core for this clause: each literal's assigned value
      // that made it false, and the CDCL conflict clause negating that conjunction.
      const countermodel = {};
      const conflictClause = [];
      for (const lit of normalized) {
        const assignedVal = Boolean(assignment[lit.var]);
        countermodel[lit.var] = assignedVal;
        conflictClause.push({
          var: lit.var,
          sort: lit.sort,
          negated: assignedVal,
        });
      }
      return {
        ok: true,
        satisfied: false,
        countermodel,
        conflictClause,
        validationErrors: [],
      };
    }
  }

  return {
    ok: true,
    satisfied: true,
    countermodel: null,
    conflictClause: null,
    validationErrors: [],
  };
}
