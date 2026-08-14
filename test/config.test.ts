import { describe, it, expect } from 'vitest';
import { RetryBudget, RetryBudgetError } from '../src/index.js';

const clock = () => 0;

function build(options: unknown): RetryBudget {
  return new RetryBudget(options as never);
}

describe('construction refuses ambiguity', () => {
  it('rejects a missing options object', () => {
    for (const bad of [undefined, null, 7, 'payments']) {
      expect(() => build(bad)).toThrow(RetryBudgetError);
    }
  });

  it('rejects a missing or blank dependency key', () => {
    for (const key of [undefined, null, '', '   ', 42]) {
      expect(() => build({ key, ratio: 0.1, now: clock })).toThrow(/non empty "key"/);
    }
  });

  it('explains why the key is required at all', () => {
    try {
      build({ ratio: 0.1, now: clock });
      expect.unreachable('construction should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(RetryBudgetError);
      expect((error as RetryBudgetError).code).toBe('invalid-config');
      expect((error as Error).message).toMatch(/fund retries to the failing one/);
    }
  });

  it('rejects a non finite ratio', () => {
    for (const ratio of [NaN, Infinity, -Infinity, '0.1', null]) {
      expect(() => build({ key: 'k', ratio, now: clock })).toThrow(RetryBudgetError);
    }
  });

  it('rejects a ratio of zero or below', () => {
    for (const ratio of [0, -0.1, -3]) {
      expect(() => build({ key: 'k', ratio, now: clock })).toThrow(/must be greater than zero/);
    }
  });

  it('rejects a ratio of one or above because retries would fund themselves', () => {
    for (const ratio of [1, 1.0001, 2, 10]) {
      expect(() => build({ key: 'k', ratio, now: clock })).toThrow(/strictly less than one/);
    }
    expect(() => build({ key: 'k', ratio: 1, now: clock })).toThrow(/net source of credit/);
  });

  it('accepts a ratio just under one', () => {
    expect(() => build({ key: 'k', ratio: 0.999, now: clock })).not.toThrow();
  });

  it('rejects a non positive or non finite windowMs', () => {
    for (const windowMs of [0, -1, NaN, Infinity, '10000']) {
      expect(() => build({ key: 'k', ratio: 0.1, windowMs, now: clock })).toThrow(/windowMs/);
    }
  });

  it('rejects a bucketCount that is not a positive integer', () => {
    for (const bucketCount of [0, -3, 1.5, NaN, '20']) {
      expect(() => build({ key: 'k', ratio: 0.1, bucketCount, now: clock })).toThrow(/bucketCount/);
    }
  });

  it('rejects buckets narrower than a millisecond', () => {
    expect(() => build({ key: 'k', ratio: 0.1, windowMs: 10, bucketCount: 20, now: clock })).toThrow(
      /narrower than a millisecond/,
    );
  });

  it('accepts buckets of exactly one millisecond', () => {
    expect(() =>
      build({ key: 'k', ratio: 0.1, windowMs: 20, bucketCount: 20, now: clock }),
    ).not.toThrow();
  });

  it('rejects a probe interval of zero, which would mean unlimited probes', () => {
    expect(() => build({ key: 'k', ratio: 0.1, probeIntervalMs: 0, now: clock })).toThrow(
      /unlimited rate of probe retries/,
    );
  });

  it('rejects a negative or NaN probe interval', () => {
    for (const probeIntervalMs of [-1, NaN, '1000', null]) {
      expect(() => build({ key: 'k', ratio: 0.1, probeIntervalMs, now: clock })).toThrow(RetryBudgetError);
    }
  });

  it('accepts positive infinity as the explicit way to disable probing', () => {
    const budget = build({
      key: 'k',
      ratio: 0.1,
      probeIntervalMs: Number.POSITIVE_INFINITY,
      now: clock,
    });
    expect(budget.stats().probeReadyAt).toBeNull();
  });

  it('rejects a clock that is not a function', () => {
    for (const now of [0, null, 'now', {}]) {
      expect(() => build({ key: 'k', ratio: 0.1, now })).toThrow(/monotonic milliseconds/);
    }
  });

  it('rejects a clock whose first reading is not finite', () => {
    expect(() => build({ key: 'k', ratio: 0.1, now: () => NaN })).toThrow(/finite number of milliseconds/);
  });

  it('names the dependency in configuration errors raised after the key is known', () => {
    try {
      build({ key: 'payments-api', ratio: 4, now: clock });
      expect.unreachable('construction should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('payments-api');
      expect((error as RetryBudgetError).key).toBe('payments-api');
    }
  });

  it('applies documented defaults', () => {
    const budget = build({ key: 'k', ratio: 0.25, now: clock });
    const stats = budget.stats();
    expect(stats.windowMs).toBe(10_000);
    expect(stats.ratio).toBe(0.25);
    expect(stats.key).toBe('k');
    expect(budget.probeIntervalMs).toBe(1_000);
  });

  it('works with the real default clock', () => {
    const budget = new RetryBudget({ key: 'default-clock', ratio: 0.5 });
    budget.record('success');
    budget.record('success');
    expect(budget.stats().successes).toBe(2);
  });
});
