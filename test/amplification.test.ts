import { describe, it, expect } from 'vitest';
import { RetryBudget } from '../src/index.js';
import { LedgerGate, NaiveTokenBucket, phase, simulate, type Phase, type PhaseResult } from './sim.js';

/**
 * The whole argument, run end to end.
 *
 * Ten seconds of health at fifty milliseconds a request, then twenty seconds
 * of a dependency refusing connections in two. A concurrency bound client with
 * eight sockets, retrying once per failed call. The naive token bucket and the
 * ledger see byte for byte the same traffic.
 */
const RATIO = 0.2;
const CONCURRENCY = 8;

const PHASES: Phase[] = [
  { label: 'healthy', durationMs: 10_000, latencyMs: 50, failEvery: 50 },
  { label: 'outage-onset', durationMs: 10_000, latencyMs: 2, failEvery: 1 },
  { label: 'outage-sustained', durationMs: 10_000, latencyMs: 2, failEvery: 1 },
];

function runNaive(): { results: PhaseResult[]; bucket: NaiveTokenBucket } {
  const clock = { t: 0 };
  const bucket = new NaiveTokenBucket(RATIO, 100);
  return { results: simulate(bucket, PHASES, CONCURRENCY, clock), bucket };
}

function runLedger(): { results: PhaseResult[]; budget: RetryBudget } {
  const clock = { t: 0 };
  const budget = new RetryBudget({
    key: 'payments-api',
    ratio: RATIO,
    windowMs: 10_000,
    probeIntervalMs: 1_000,
    now: () => clock.t,
  });
  return { results: simulate(new LedgerGate(budget), PHASES, CONCURRENCY, clock), budget };
}

describe('the naive token bucket, credited on every completion', () => {
  it('permits hundreds of times more retries at a dead backend than at a healthy one', () => {
    const { results } = runNaive();
    const healthy = phase('healthy', results);
    const dead = phase('outage-sustained', results);

    expect(healthy.retries).toBeLessThan(50);
    expect(dead.retries).toBeGreaterThan(7_000);
    expect(dead.retries / healthy.retries).toBeGreaterThan(200);
  });

  it('never runs out, because failing fast credits it faster than retrying drains it', () => {
    const { results } = runNaive();
    const dead = phase('outage-sustained', results);
    // Ten full seconds of a dependency serving nothing, and the bucket handed
    // out a retry roughly eight hundred times a second for every one of them.
    expect(dead.retries / (dead.durationMs / 1_000)).toBeGreaterThan(700);
  });

  it('settles at exactly the configured ratio of retries, which is what makes it invisible', () => {
    const { results } = runNaive();
    const dead = phase('outage-sustained', results);
    const share = dead.retries / dead.attempts;
    // R = ratio * (originals + R) has the solution R / attempts = ratio. The
    // budget is therefore reporting its nominal amplification against a corpse,
    // and a dashboard watching "retry share versus configured ratio" reads
    // perfectly nominal for the entire incident.
    expect(share).toBeGreaterThan(RATIO - 0.01);
    expect(share).toBeLessThan(RATIO + 0.01);
  });
});

describe('the ledger, credited only on success', () => {
  it('collapses retry traffic to the probe rate once the outage is sustained', () => {
    const { results } = runLedger();
    const dead = phase('outage-sustained', results);
    // Ten seconds, one probe per second, plus at most one boundary probe.
    expect(dead.retries).toBeGreaterThanOrEqual(8);
    expect(dead.retries).toBeLessThanOrEqual(12);
  });

  it('permits fewer retries at a dead backend than it permitted at a healthy one', () => {
    const { results } = runLedger();
    expect(phase('outage-sustained', results).retries).toBeLessThan(phase('healthy', results).retries);
  });

  it('spends the banked credit at the onset and no more than the window held', () => {
    const { results } = runLedger();
    const healthy = phase('healthy', results);
    const onset = phase('outage-onset', results);
    const successesBanked = healthy.attempts - healthy.retries;
    // The onset burst is the allowance the healthy window genuinely earned. It
    // is bounded by ratio times those successes, and it is not renewed.
    expect(onset.retries).toBeLessThanOrEqual(Math.ceil(RATIO * successesBanked));
    expect(onset.retries).toBeGreaterThan(200);
    expect(phase('outage-sustained', results).retries).toBeLessThan(onset.retries / 20);
  });

  it('reports an empty budget while the naive one is still granting', () => {
    const { budget } = runLedger();
    const { bucket, results } = runNaive();
    const stats = budget.stats();

    expect(stats.successes).toBe(0);
    expect(stats.credit).toBe(0);
    expect(stats.available).toBeLessThanOrEqual(0);
    // The naive bucket was still handing out retries in the final phase, which
    // is the only honest way to ask whether it had closed.
    expect(phase('outage-sustained', results).retries).toBeGreaterThan(7_000);
    expect(bucket.tokens).toBeGreaterThanOrEqual(0);
  });

  it('shows completions climbing while successes go to zero, which is the gauge that lies', () => {
    const { budget } = runLedger();
    const stats = budget.stats();
    expect(stats.completions).toBeGreaterThan(30_000);
    expect(stats.successes).toBe(0);
    // A naive dashboard reads `completions` and sees the busiest ten seconds in
    // the service's history. The ledger reads `successes` and sees an outage.
    expect(stats.failures).toBe(stats.completions);
  });
});

describe('the two runs are the same experiment', () => {
  it('puts identical attempt volume through both gates', () => {
    const naive = runNaive().results;
    const ledgerResults = runLedger().results;
    for (const p of PHASES) {
      expect(phase(p.label, ledgerResults).attempts).toBe(phase(p.label, naive).attempts);
    }
  });

  it('differs only in what those attempts were spent on', () => {
    const naive = phase('outage-sustained', runNaive().results);
    const ledgerRun = phase('outage-sustained', runLedger().results);
    expect(ledgerRun.attempts).toBe(naive.attempts);
    expect(ledgerRun.firstAttempts).toBeGreaterThan(naive.firstAttempts);
    // Same sockets, same wall clock. The naive client burned a fifth of them
    // re asking a dependency that had already answered.
    expect(naive.firstAttempts + naive.retries).toBe(ledgerRun.firstAttempts + ledgerRun.retries);
  });
});
