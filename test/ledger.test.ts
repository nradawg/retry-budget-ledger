import { describe, it, expect } from 'vitest';
import { RetryBudget, RetryBudgetError, type Outcome, type RetryPermit } from '../src/index.js';

/** Probes are switched off in most of these so the budget arithmetic stands alone. */
function ledger(overrides: Partial<{ ratio: number; windowMs: number; bucketCount: number; probeIntervalMs: number }> = {}) {
  const clock = { t: 0 };
  const budget = new RetryBudget({
    key: 'inventory',
    ratio: overrides.ratio ?? 0.5,
    windowMs: overrides.windowMs ?? 1_000,
    bucketCount: overrides.bucketCount ?? 10,
    probeIntervalMs: overrides.probeIntervalMs ?? Number.POSITIVE_INFINITY,
    now: () => clock.t,
  });
  return { budget, clock };
}

function grant(budget: RetryBudget): RetryPermit | null {
  const decision = budget.requestRetry();
  return decision.permitted ? decision.permit : null;
}

function drain(budget: RetryBudget, settleWith: Outcome | null = 'failure'): number {
  let granted = 0;
  for (let i = 0; i < 10_000; i += 1) {
    const permit = grant(budget);
    if (permit === null) return granted;
    granted += 1;
    if (settleWith === null) permit.abandon();
    else permit.settle(settleWith);
  }
  throw new Error('the budget granted ten thousand retries without closing');
}

describe('only work the dependency did opens the budget', () => {
  it('never credits a failure, however many of them arrive', () => {
    const { budget } = ledger();
    for (let i = 0; i < 1_000; i += 1) budget.record('failure');
    expect(budget.requestRetry().permitted).toBe(false);
    expect(budget.stats().credit).toBe(0);
  });

  it('never credits an overloaded response, which is the fastest one a dying dependency sends', () => {
    const { budget } = ledger();
    for (let i = 0; i < 1_000; i += 1) budget.record('overloaded');
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(false);
    expect(budget.stats().completions).toBe(1_000);
    expect(budget.stats().successes).toBe(0);
  });

  it('never credits a rejection, even though a 4xx proves the dependency is alive', () => {
    const { budget } = ledger();
    for (let i = 0; i < 1_000; i += 1) budget.record('rejected');
    expect(budget.requestRetry().permitted).toBe(false);
  });

  it('never credits a cancellation, which says nothing about the dependency', () => {
    const { budget } = ledger();
    for (let i = 0; i < 1_000; i += 1) budget.record('canceled');
    expect(budget.requestRetry().permitted).toBe(false);
  });

  it('credits successes at exactly the configured ratio', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    expect(budget.stats().credit).toBe(2);
    expect(drain(budget)).toBe(2);
  });

  it('mixes outcomes without letting the non successes leak into the allowance', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 6; i += 1) budget.record('success');
    for (let i = 0; i < 500; i += 1) {
      budget.record('failure');
      budget.record('overloaded');
      budget.record('rejected');
      budget.record('canceled');
    }
    expect(drain(budget)).toBe(3);
  });
});

describe('retries can never be a net source of credit', () => {
  it('terminates even when every single retry succeeds, at a ratio just under one', () => {
    const { budget } = ledger({ ratio: 0.9 });
    for (let i = 0; i < 10; i += 1) budget.record('success');
    // credit 9, and every granted retry returns only 0.9 of the token it cost.
    const granted = drain(budget, 'success');
    expect(granted).toBeGreaterThan(0);
    expect(granted).toBeLessThanOrEqual(90);
    expect(budget.requestRetry().permitted).toBe(false);
  });

  it('spends more than it earns back on every retry, for any legal ratio', () => {
    for (const ratio of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const { budget } = ledger({ ratio });
      for (let i = 0; i < 100; i += 1) budget.record('success');
      const granted = drain(budget, 'success');
      const stats = budget.stats();
      expect(stats.spent).toBe(granted);
      expect(stats.available).toBeLessThan(1);
    }
  });
});

describe('debiting at permission time rather than completion time', () => {
  it('grants exactly the affordable number of concurrent permits', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 6; i += 1) budget.record('success');
    // Six concurrent callers all read the same balance before any of them settles.
    const held: RetryPermit[] = [];
    for (let i = 0; i < 6; i += 1) {
      const permit = grant(budget);
      if (permit !== null) held.push(permit);
    }
    expect(held).toHaveLength(3);
    expect(budget.stats().openPermits).toBe(3);
    for (const permit of held) permit.settle('failure');
    expect(budget.stats().openPermits).toBe(0);
  });

  it('charges the token before the attempt is made, so a slow attempt cannot be double spent', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    const first = grant(budget);
    expect(first).not.toBeNull();
    expect(budget.stats().spent).toBe(1);
    expect(budget.requestRetry().permitted).toBe(false);
    first?.settle('failure');
  });
});

describe('the window ages credit and debt out together', () => {
  it('expires successes after the window', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    expect(budget.stats().successes).toBe(4);
    clock.t = 1_000;
    expect(budget.stats().successes).toBe(0);
    expect(budget.requestRetry().permitted).toBe(false);
  });

  it('keeps successes that are still inside the window', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    clock.t = 900;
    expect(budget.stats().successes).toBe(4);
  });

  it('expires spends too, so debt is not eternal', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    drain(budget);
    expect(budget.stats().spent).toBe(2);
    clock.t = 1_000;
    expect(budget.stats().spent).toBe(0);
  });

  it('lets the balance go negative when retries outlive the successes that paid for them', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    clock.t = 500;
    expect(drain(budget)).toBe(2);
    clock.t = 1_000;
    const stats = budget.stats();
    expect(stats.successes).toBe(0);
    expect(stats.spent).toBe(2);
    expect(stats.available).toBe(-2);
    expect(budget.requestRetry().permitted).toBe(false);
  });

  it('recovers from a negative balance once the debt itself expires', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    clock.t = 500;
    drain(budget);
    clock.t = 1_600;
    expect(budget.stats().available).toBe(0);
    for (let i = 0; i < 4; i += 1) budget.record('success');
    expect(budget.stats().available).toBe(2);
  });

  it('clears everything when the clock jumps far beyond one window', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 100; i += 1) budget.record('success');
    drain(budget);
    clock.t = 60 * 60 * 1_000;
    const stats = budget.stats();
    expect(stats.successes).toBe(0);
    expect(stats.spent).toBe(0);
    expect(stats.completions).toBe(0);
  });

  it('does not grow its state as time passes', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let step = 0; step < 20_000; step += 1) {
      clock.t = step * 7;
      budget.record('success');
    }
    // Only the last window of successes can still be counted, whatever the
    // total number of events the ledger has seen.
    expect(budget.stats().successes).toBeLessThanOrEqual(1_000 / 7 + 2);
    expect(budget.stats().completions).toBe(budget.stats().successes);
  });

  it('honours a single bucket window, where the whole window retires at once', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 1 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    clock.t = 999;
    expect(budget.stats().successes).toBe(4);
    clock.t = 1_000;
    expect(budget.stats().successes).toBe(0);
  });
});

describe('the clock', () => {
  it('refuses to move backwards rather than reviving expired credit', () => {
    const { budget, clock } = ledger();
    budget.record('success');
    clock.t = 500;
    budget.record('success');
    clock.t = 499;
    expect(() => budget.record('success')).toThrow(/moved backwards/);
  });

  it('tags a backwards clock with the invalid-clock code and names the fix', () => {
    const { budget, clock } = ledger();
    clock.t = 100;
    budget.record('success');
    clock.t = 0;
    try {
      budget.requestRetry();
      expect.unreachable('requestRetry should have thrown');
    } catch (error) {
      expect((error as RetryBudgetError).code).toBe('invalid-clock');
      expect((error as Error).message).toMatch(/performance\.now/);
      expect((error as Error).message).toMatch(/Date\.now/);
    }
  });

  it('accepts a clock that does not move', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    expect(drain(budget)).toBe(2);
  });

  it('refuses a clock that starts returning NaN mid flight', () => {
    let broken = false;
    const budget = new RetryBudget({
      key: 'inventory',
      ratio: 0.5,
      now: () => (broken ? NaN : 0),
    });
    budget.record('success');
    broken = true;
    expect(() => budget.record('success')).toThrow(/finite number of milliseconds/);
  });
});

describe('permits are closed exactly once', () => {
  it('refuses a second settle', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    const permit = grant(budget);
    permit?.settle('success');
    expect(() => permit?.settle('success')).toThrow(/already settled or abandoned/);
  });

  it('refuses an abandon after a settle, and a settle after an abandon', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    const settled = grant(budget);
    settled?.settle('failure');
    expect(() => settled?.abandon()).toThrow(RetryBudgetError);

    const abandoned = grant(budget);
    abandoned?.abandon();
    expect(() => abandoned?.settle('failure')).toThrow(/permit/);
  });

  it('tags a double close with the permit-already-closed code', () => {
    const { budget } = ledger({ ratio: 0.5 });
    budget.record('success');
    budget.record('success');
    const permit = grant(budget);
    permit?.abandon();
    try {
      permit?.abandon();
      expect.unreachable('the second abandon should have thrown');
    } catch (error) {
      expect((error as RetryBudgetError).code).toBe('permit-already-closed');
    }
  });

  it('returns the token when a permitted retry is never sent', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    expect(budget.stats().available).toBe(2);
    const permit = grant(budget);
    expect(budget.stats().available).toBe(1);
    permit?.abandon();
    expect(budget.stats().available).toBe(2);
    expect(budget.stats().spent).toBe(0);
    expect(drain(budget)).toBe(2);
  });

  it('records no outcome for an abandoned retry, because no attempt was made', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    grant(budget)?.abandon();
    expect(budget.stats().completions).toBe(2);
    expect(budget.stats().successes).toBe(2);
  });

  it('does not refund a spend that has already aged out of the window', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 1_000, bucketCount: 10 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    const stale = grant(budget);
    expect(stale).not.toBeNull();

    clock.t = 2_000;
    for (let i = 0; i < 2; i += 1) budget.record('success');
    const fresh = grant(budget);
    expect(fresh).not.toBeNull();
    expect(budget.stats().spent).toBe(1);

    stale?.abandon();
    // The stale token expired with its bucket, so giving it back would mint a
    // token that no success ever paid for.
    expect(budget.stats().spent).toBe(1);
    fresh?.settle('failure');
  });

  it('does not burn the permit when settle is handed an invalid outcome', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    const permit = grant(budget);
    expect(() => permit?.settle('done' as Outcome)).toThrow(/invalid|accepted values/i);
    expect(budget.stats().openPermits).toBe(1);
    permit?.settle('success');
    expect(budget.stats().openPermits).toBe(0);
  });

  it('credits a retry that succeeds, at the same ratio as any other success', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 2; i += 1) budget.record('success');
    grant(budget)?.settle('success');
    const stats = budget.stats();
    expect(stats.successes).toBe(3);
    expect(stats.spent).toBe(1);
    expect(stats.available).toBe(0.5);
  });
});

describe('stats', () => {
  it('separates completions from successes, which is where the naive gauge lies', () => {
    const { budget } = ledger();
    for (let i = 0; i < 3; i += 1) budget.record('success');
    for (let i = 0; i < 97; i += 1) budget.record('failure');
    const stats = budget.stats();
    expect(stats.completions).toBe(100);
    expect(stats.successes).toBe(3);
    expect(stats.failures).toBe(97);
  });

  it('counts every outcome class separately', () => {
    const { budget } = ledger();
    budget.record('success');
    budget.record('failure');
    budget.record('failure');
    budget.record('overloaded');
    budget.record('overloaded');
    budget.record('overloaded');
    budget.record('rejected');
    budget.record('canceled');
    const stats = budget.stats();
    expect(stats).toMatchObject({
      successes: 1,
      failures: 2,
      overloads: 3,
      rejections: 1,
      cancellations: 1,
      completions: 8,
    });
  });

  it('reports credit, spent and available consistently', () => {
    const { budget } = ledger({ ratio: 0.25 });
    for (let i = 0; i < 12; i += 1) budget.record('success');
    drain(budget);
    const stats = budget.stats();
    expect(stats.credit).toBe(3);
    expect(stats.spent).toBe(3);
    expect(stats.available).toBe(stats.credit - stats.spent);
  });

  it('reports a denial with the balance and the reason', () => {
    const { budget } = ledger({ ratio: 0.5 });
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(false);
    if (decision.permitted) return;
    expect(decision.reason).toBe('budget-exhausted');
    expect(decision.available).toBe(0);
    expect(decision.retryAfterMs).toBeNull();
  });
});
