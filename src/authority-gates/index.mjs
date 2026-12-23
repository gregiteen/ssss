/**
 * Six Non-LLM Kernel Authority Gates for Conservative Authority Extension
 * A_eff(L) = <T_state, L_IFC, O_outbox, B_fuel>
 */

export {
  SORT_DETERMINISTIC,
  SORT_EPISTEMIC,
  normalizeLiteral,
  validateTwoSortedCNF,
  evaluateTwoSortedCNF,
} from './two-sorted-cnf.mjs';

export {
  hashSupportCone,
  executePostLeaseCommit,
} from './support-cone.mjs';

export {
  QUARANTINE_PREFIX,
  PROVENANCE_EXTERNAL_UNTRUSTED,
  TRUSTED_PROVENANCES,
  stampQuarantineIngress,
  provenanceWeight,
  rankProofWeightedTfIdf,
} from './quarantine-tfidf.mjs';

export {
  WITNESS_DECISION,
  evaluateConformalWitness,
} from './conformal-witness.mjs';

export {
  FuelExhaustedError,
  MonotonicFuelLedger,
  StagedSagaOutbox,
} from './fuel-saga-outbox.mjs';

export {
  NOOP_SINK,
  startSsssdMonitor,
  sendSsssdRequest,
} from './ssssd-monitor.mjs';
