import { describe, it, expect } from 'vitest';
import { RetryBudget, type RetryPermit } from '../src/index.js';

function ledger(overrides: Partial<{ ratio: number; windowMs: number; probeIntervalMs: number }> = {}) {
  const clock = { t: 0 };
  const budget = new RetryBudget({
    key: 'search',
    ratio: overrides.ratio ?? 0.5,
    windowMs: overrides.windowMs ?? 1_000,
    bucketCount: 10,
    probeIntervalMs: overrides.probeIntervalMs ?? 1_000,
    now: () => clock.t,
  });
  return { budget, clock };
}

describe('the probe allowance exists because closing the budget closes recovery', () => {
  it('grants a probe to a ledger that has never seen anything', () => {
    const { budget } = ledger();
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(true);
    if (!decision.permitted) return;
    expect(decision.kind).toBe('probe');
  });

  it('grants a probe after a total outage has emptied the budget', () => {
    const { budget, clock } = ledger();
    for (let i = 0; i < 100; i += 1) budget.record('success');
    clock.t = 5_000;
    for (let i = 0; i < 100; i += 1) budget.record('failure');
    expect(budget.stats().successes).toBe(0);
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(true);
    if (!decision.permitted) return;
    expect(decision.kind).toBe('probe');
  });

  it('never grants a probe on top of a healthy budget', () => {
    const { budget } = ledger({ ratio: 0.5 });
    for (let i = 0; i < 10; i += 1) budget.record('success');
    for (let i = 0; i < 5; i += 1) {
      const decision = budget.requestRetry();
      expect(decision.permitted).toBe(true);
      if (!decision.permitted) return;
      expect(decision.kind).toBe('budget');
      decision.permit.settle('failure');
    }
    expect(budget.stats().probesIssued).toBe(0);
  });

  it('does not debit the budget for a probe', () => {
    const { budget } = ledger();
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(true);
    if (!decision.permitted) return;
    decision.permit.settle('failure');
    const stats = budget.stats();
    expect(stats.spent).toBe(0);
    expect(stats.probesIssued).toBe(1);
    expect(stats.available).toBe(0);
  });

  it('allows only one probe in flight, however slowly the dependency dies', () => {
    const { budget, clock } = ledger({ probeIntervalMs: 100 });
    const first = budget.requestRetry();
    expect(first.permitted).toBe(true);

    // A dependency that hangs for thirty seconds before timing out would
    // otherwise accumulate one probe per interval for the whole thirty seconds.
    let granted = 0;
    for (let step = 1; step <= 300; step += 1) {
      clock.t = step * 100;
      const denied = budget.requestRetry();
      if (denied.permitted) granted += 1;
      else expect(denied.reason).toBe('probe-in-flight');
    }
    expect(granted).toBe(0);
    expect(budget.stats().probeOutstanding).toBe(true);
  });

  it('spaces probes by the interval once the previous one reports back', () => {
    const { budget, clock } = ledger({ probeIntervalMs: 1_000 });
    const first = budget.requestRetry();
    expect(first.permitted).toBe(true);
    if (!first.permitted) return;
    first.permit.settle('failure');

    const tooSoon = budget.requestRetry();
    expect(tooSoon.permitted).toBe(false);
    if (tooSoon.permitted) return;
    expect(tooSoon.reason).toBe('probe-cooldown');
    expect(tooSoon.retryAfterMs).toBe(1_000);

    clock.t = 999;
    const stillTooSoon = budget.requestRetry();
    expect(stillTooSoon.permitted).toBe(false);
    if (stillTooSoon.permitted) return;
    expect(stillTooSoon.retryAfterMs).toBe(1);

    clock.t = 1_000;
    expect(budget.requestRetry().permitted).toBe(true);
  });

  it('holds the probe rate flat across a long outage', () => {
    const { budget, clock } = ledger({ probeIntervalMs: 1_000, windowMs: 1_000 });
    let probes = 0;
    for (let ms = 0; ms <= 60_000; ms += 10) {
      clock.t = ms;
      const decision = budget.requestRetry();
      if (decision.permitted) {
        probes += 1;
        decision.permit.settle('failure');
      }
    }
    // Sixty seconds of a dead dependency, at one probe per second, and not one
    // retry more no matter how many times the client asked.
    expect(probes).toBe(61);
  });

  it('does not re arm the cooldown when a probe is abandoned', () => {
    const { budget, clock } = ledger({ probeIntervalMs: 1_000 });
    for (let i = 0; i < 5; i += 1) {
      const decision = budget.requestRetry();
      if (i === 0) {
        expect(decision.permitted).toBe(true);
        if (!decision.permitted) return;
        decision.permit.abandon();
      } else {
        expect(decision.permitted).toBe(false);
        if (decision.permitted) return;
        expect(decision.reason).toBe('probe-cooldown');
      }
    }
    clock.t = 1_000;
    expect(budget.requestRetry().permitted).toBe(true);
  });

  it('reports the outstanding probe in stats so a stuck one is visible', () => {
    const { budget } = ledger();
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(true);
    if (!decision.permitted) return;
    expect(budget.stats().probeOutstanding).toBe(true);
    expect(budget.stats().openPermits).toBe(1);
    decision.permit.settle('failure');
    expect(budget.stats().probeOutstanding).toBe(false);
  });

  it('credits a probe success but not enough to reopen the budget by itself', () => {
    const { budget, clock } = ledger({ ratio: 0.5, probeIntervalMs: 1_000 });
    const probe = budget.requestRetry();
    expect(probe.permitted).toBe(true);
    if (!probe.permitted) return;
    probe.permit.settle('success');
    expect(budget.stats().available).toBe(0.5);

    clock.t = 1_000;
    const next = budget.requestRetry();
    expect(next.permitted).toBe(true);
    if (!next.permitted) return;
    // Still a probe: one success at a ratio below one cannot reach the whole
    // token a budget funded retry costs.
    expect(next.kind).toBe('probe');
  });

  it('reopens the budget once unretried first attempts start succeeding again', () => {
    const { budget, clock } = ledger({ ratio: 0.5, windowMs: 10_000 });
    clock.t = 1_000;
    for (let i = 0; i < 200; i += 1) budget.record('failure');
    expect(budget.requestRetry().permitted).toBe(true);

    clock.t = 2_000;
    for (let i = 0; i < 6; i += 1) budget.record('success');
    const decision = budget.requestRetry();
    expect(decision.permitted).toBe(true);
    if (!decision.permitted) return;
    expect(decision.kind).toBe('budget');
  });
});

describe('probing can be switched off, explicitly', () => {
  it('denies with budget-exhausted and never probes', () => {
    const { budget, clock } = ledger({ probeIntervalMs: Number.POSITIVE_INFINITY });
    for (let ms = 0; ms <= 60_000; ms += 100) {
      clock.t = ms;
      const decision = budget.requestRetry();
      expect(decision.permitted).toBe(false);
      if (decision.permitted) return;
      expect(decision.reason).toBe('budget-exhausted');
      expect(decision.retryAfterMs).toBeNull();
    }
    expect(budget.stats().probesIssued).toBe(0);
    expect(budget.stats().probeReadyAt).toBeNull();
  });

  it('still serves ordinary budget funded retries', () => {
    const { budget } = ledger({ ratio: 0.5, probeIntervalMs: Number.POSITIVE_INFINITY });
    for (let i = 0; i < 4; i += 1) budget.record('success');
    const held: RetryPermit[] = [];
    for (let i = 0; i < 5; i += 1) {
      const decision = budget.requestRetry();
      if (decision.permitted) held.push(decision.permit);
    }
    expect(held).toHaveLength(2);
    for (const permit of held) permit.settle('failure');
  });
});
