import { RetryBudget, type Outcome } from '../src/index.js';

/**
 * A deterministic client model, shared by the naive budget and the ledger so
 * that the only difference between the two runs is the gate.
 *
 * The client is concurrency bound, which is the regime where the naive budget
 * fails: a fixed pool of sockets completes attempts as fast as the dependency
 * answers, so when the dependency starts refusing connections in two
 * milliseconds instead of serving them in fifty, the completion rate rises by
 * a factor of twenty five.
 */

export interface GatePermit {
  settle(outcome: Outcome): void;
}

export interface Gate {
  recordFirstAttempt(outcome: Outcome): void;
  tryRetry(): GatePermit | null;
}

/**
 * The budget everybody writes first: a token bucket credited on every
 * completed request, whatever the request did, and debited one token per
 * retry. This is the implementation the library exists to replace, and it is
 * here so the tests can watch it fail rather than assert that it would.
 */
export class NaiveTokenBucket implements Gate {
  tokens: number;
  constructor(
    private readonly ratio: number,
    private readonly max: number,
  ) {
    this.tokens = max;
  }

  private credit(): void {
    this.tokens = Math.min(this.max, this.tokens + this.ratio);
  }

  recordFirstAttempt(_outcome: Outcome): void {
    this.credit();
  }

  tryRetry(): GatePermit | null {
    if (this.tokens < 1) return null;
    this.tokens -= 1;
    return { settle: () => this.credit() };
  }
}

export class LedgerGate implements Gate {
  constructor(readonly budget: RetryBudget) {}

  recordFirstAttempt(outcome: Outcome): void {
    this.budget.record(outcome);
  }

  tryRetry(): GatePermit | null {
    const decision = this.budget.requestRetry();
    return decision.permitted ? decision.permit : null;
  }
}

export interface Phase {
  readonly label: string;
  readonly durationMs: number;
  readonly latencyMs: number;
  /** 0 means nothing fails, 1 means everything fails, 50 means one in fifty. */
  readonly failEvery: number;
}

export interface PhaseResult {
  readonly label: string;
  readonly durationMs: number;
  readonly firstAttempts: number;
  readonly retries: number;
  readonly attempts: number;
}

interface Slot {
  freeAt: number;
  attemptsThisCall: number;
  permit: GatePermit | null;
}

const MAX_ATTEMPTS_PER_CALL = 2;

export function simulate(
  gate: Gate,
  phases: readonly Phase[],
  concurrency: number,
  clock: { t: number },
): PhaseResult[] {
  const results: PhaseResult[] = [];
  let counter = 0;

  for (const phase of phases) {
    const phaseStart = clock.t;
    const phaseEnd = phaseStart + phase.durationMs;
    let firstAttempts = 0;
    let retries = 0;

    const slots: Slot[] = [];
    for (let i = 0; i < concurrency; i += 1) {
      slots.push({ freeAt: phaseStart + phase.latencyMs, attemptsThisCall: 1, permit: null });
      firstAttempts += 1;
    }

    for (;;) {
      let next = slots[0];
      if (next === undefined) break;
      for (const slot of slots) if (slot.freeAt < next.freeAt) next = slot;
      if (next.freeAt > phaseEnd) break;

      clock.t = next.freeAt;
      counter += 1;
      const failed = phase.failEvery > 0 && counter % phase.failEvery === 0;
      const outcome: Outcome = failed ? 'failure' : 'success';

      if (next.permit !== null) {
        next.permit.settle(outcome);
        next.permit = null;
      } else {
        gate.recordFirstAttempt(outcome);
      }

      let started = false;
      if (failed && next.attemptsThisCall < MAX_ATTEMPTS_PER_CALL) {
        const permit = gate.tryRetry();
        if (permit !== null) {
          next.permit = permit;
          next.attemptsThisCall += 1;
          retries += 1;
          started = true;
        }
      }
      if (!started) {
        next.attemptsThisCall = 1;
        firstAttempts += 1;
      }
      next.freeAt = clock.t + phase.latencyMs;
    }

    // Anything still in flight when the phase ends is abandoned rather than
    // left open, so the next phase starts from a clean pool.
    for (const slot of slots) {
      if (slot.permit !== null) {
        slot.permit.settle('canceled');
        slot.permit = null;
      }
    }
    clock.t = phaseEnd;

    results.push({
      label: phase.label,
      durationMs: phase.durationMs,
      firstAttempts,
      retries,
      attempts: firstAttempts + retries,
    });
  }

  return results;
}

export function phase(label: string, results: readonly PhaseResult[]): PhaseResult {
  const found = results.find((r) => r.label === label);
  if (found === undefined) throw new Error(`no simulated phase named ${label}`);
  return found;
}

export function perSecond(result: PhaseResult, field: 'retries' | 'attempts' | 'firstAttempts'): number {
  return result[field] / (result.durationMs / 1000);
}
