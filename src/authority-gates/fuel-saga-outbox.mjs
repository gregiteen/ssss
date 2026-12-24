/**
 * Gate 5: Monotonic Fuel Conservation & Staged Saga Outbox.
 *
 * Root /leases mint an integer fuel budget f_0 ∈ N strictly decremented
 * (f_{t+1} ≤ f_t - 1) across every SemanticEnvelope pipe and reactive CloudEvents
 * watcher, guaranteeing termination across all domain plugins.
 *
 * Multi-step composable-cli sequences buffer external I/O and CloudEvents inside
 * a staged saga outbox until the final step passes Stage 3.5; on fuel overrun or
 * verification failure, compensating actions run in LIFO order with zero egress leaked.
 */

export class FuelExhaustedError extends Error {
  constructor(message, remaining = 0) {
    super(message);
    this.name = 'FuelExhaustedError';
    this.code = 'FUEL_EXHAUSTED';
    this.remaining = remaining;
  }
}

export class MonotonicFuelLedger {
  #remaining;
  #initial;
  #history;

  constructor(initialFuel) {
    if (!Number.isInteger(initialFuel) || initialFuel < 0) {
      throw new RangeError(`Initial fuel f_0 must be a non-negative integer (got ${String(initialFuel)})`);
    }
    this.#initial = initialFuel;
    this.#remaining = initialFuel;
    this.#history = [];
  }

  get initial() {
    return this.#initial;
  }

  get remaining() {
    return this.#remaining;
  }

  get history() {
    return this.#history.map((entry) => ({ ...entry }));
  }

  /**
   * Consume integer cost >= 1, enforcing strict monotonicity f_{t+1} <= f_t - 1.
   */
  consume(stepName, cost = 1) {
    if (!Number.isInteger(cost) || cost < 1) {
      throw new RangeError(`Fuel step cost must be an integer >= 1 (got ${String(cost)})`);
    }
    if (this.#remaining < cost) {
      throw new FuelExhaustedError(
        `Fuel overrun at step "${stepName}": needed ${cost}, remaining ${this.#remaining}`,
        this.#remaining,
      );
    }
    const before = this.#remaining;
    this.#remaining = before - cost;
    this.#history.push({ step: String(stepName), cost, before, after: this.#remaining });
    return this.#remaining;
  }
}

export class StagedSagaOutbox {
  #staged = [];
  #compensations = [];
  #flushed = false;
  #rolledBack = false;

  get pendingCount() {
    return this.#staged.length;
  }

  get isFlushed() {
    return this.#flushed;
  }

  get isRolledBack() {
    return this.#rolledBack;
  }

  /**
   * Buffer an external egress effect or CloudEvent plus an optional compensating rollback action.
   */
  stage(effect, compensate) {
    if (this.#flushed || this.#rolledBack) {
      throw new Error('Cannot stage effects on a finalized saga outbox');
    }
    if (!effect || typeof effect.dispatch !== 'function') {
      throw new TypeError('Staged effect must provide a dispatch() function');
    }
    this.#staged.push(effect);
    if (typeof compensate === 'function') {
      this.#compensations.push({ id: effect.id || `step-${this.#staged.length}`, compensate });
    }
  }

  /**
   * Flush buffered external effects ONLY after Stage 3.5 verification passes.
   */
  async commit(stage35Check) {
    if (this.#flushed || this.#rolledBack) {
      throw new Error('Saga outbox already finalized');
    }
    const passed = typeof stage35Check === 'function' ? await stage35Check() : Boolean(stage35Check);
    if (!passed) {
      await this.rollback('Stage 3.5 verification failed');
      return { ok: false, code: 'STAGE_3_5_FAILED_ROLLED_BACK', dispatched: 0 };
    }

    const dispatched = [];
    for (const effect of this.#staged) {
      dispatched.push(await effect.dispatch());
    }
    this.#flushed = true;
    this.#staged = [];
    return { ok: true, code: 'OUTBOX_FLUSHED', dispatched: dispatched.length, results: dispatched };
  }

  /**
   * Abort buffered egress and execute compensating handlers in LIFO order.
   */
  async rollback(reason = 'aborted') {
    if (this.#rolledBack) return { ok: true, compensated: 0, reason };
    const compensated = [];
    this.#staged = [];
    for (let i = this.#compensations.length - 1; i >= 0; i--) {
      const entry = this.#compensations[i];
      await entry.compensate(reason);
      compensated.push(entry.id);
    }
    this.#compensations = [];
    this.#rolledBack = true;
    return { ok: true, compensated: compensated.length, ids: compensated, reason };
  }
}
