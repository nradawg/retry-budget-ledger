import { describe, it, expect } from 'vitest';
import {
  OUTCOMES,
  RetryBudget,
  RetryBudgetError,
  assertOutcome,
  classifyHttpStatus,
  creditsBudget,
  type Outcome,
} from '../src/index.js';

describe('the outcome taxonomy', () => {
  it('has exactly the five outcomes the ledger reasons about', () => {
    expect([...OUTCOMES]).toEqual(['success', 'failure', 'overloaded', 'rejected', 'canceled']);
  });

  it('credits the budget for success and nothing else', () => {
    for (const outcome of OUTCOMES) {
      expect(creditsBudget(outcome)).toBe(outcome === 'success');
    }
  });

  it('rejects anything that is not an outcome', () => {
    for (const bad of ['ok', 'SUCCESS', '', 2, null, undefined, {}, ['success']]) {
      expect(() => assertOutcome(bad, 'k')).toThrow(RetryBudgetError);
    }
  });

  it('lists the accepted values and refuses to guess', () => {
    try {
      assertOutcome('ok', 'payments');
      expect.unreachable('assertOutcome should have thrown');
    } catch (error) {
      expect((error as RetryBudgetError).code).toBe('invalid-outcome');
      const message = (error as Error).message;
      for (const outcome of OUTCOMES) expect(message).toContain(outcome);
      expect(message).toMatch(/will not guess/);
      expect(message).toContain('payments');
    }
  });

  it('refuses an unknown outcome at record() rather than defaulting it', () => {
    const budget = new RetryBudget({ key: 'k', ratio: 0.5, now: () => 0 });
    expect(() => budget.record('ok' as Outcome)).toThrow(/invalid|accepted values/i);
    expect(budget.stats().completions).toBe(0);
  });
});

describe('classifyHttpStatus', () => {
  it('treats every served 2xx and 3xx as work the dependency did', () => {
    for (const status of [200, 201, 204, 206, 301, 302, 304, 308]) {
      expect(classifyHttpStatus(status)).toBe('success');
    }
  });

  it('treats ordinary 4xx as a rejection of the request, not of the dependency', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(classifyHttpStatus(status)).toBe('rejected');
    }
  });

  it('treats 408 and 425 as the dependency failing to complete the exchange', () => {
    expect(classifyHttpStatus(408)).toBe('failure');
    expect(classifyHttpStatus(425)).toBe('failure');
  });

  it('treats 429 as load shedding, never as a completed request', () => {
    expect(classifyHttpStatus(429)).toBe('overloaded');
    expect(creditsBudget(classifyHttpStatus(429))).toBe(false);
  });

  it('treats 503 as load shedding and other 5xx as failure', () => {
    expect(classifyHttpStatus(503)).toBe('overloaded');
    for (const status of [500, 502, 504, 507, 599]) {
      expect(classifyHttpStatus(status)).toBe('failure');
    }
  });

  it('treats permanent 5xx verdicts as rejections because retrying cannot help', () => {
    expect(classifyHttpStatus(501)).toBe('rejected');
    expect(classifyHttpStatus(505)).toBe('rejected');
  });

  it('refuses informational statuses because they are not final', () => {
    for (const status of [100, 101, 102, 199]) {
      expect(() => classifyHttpStatus(status)).toThrow(/not a final response/);
    }
  });

  it('refuses statuses outside the HTTP range, including the zero placeholder', () => {
    for (const status of [0, 99, 600, 1000, -200]) {
      expect(() => classifyHttpStatus(status)).toThrow(RetryBudgetError);
    }
    expect(() => classifyHttpStatus(0)).toThrow(/no response arrived/);
  });

  it('refuses non integer and non numeric statuses', () => {
    for (const status of [200.5, NaN, Infinity, '200', null, undefined]) {
      expect(() => classifyHttpStatus(status as number)).toThrow(RetryBudgetError);
    }
  });

  it('tags every refusal with the invalid-status code', () => {
    try {
      classifyHttpStatus(0);
      expect.unreachable('classifyHttpStatus should have thrown');
    } catch (error) {
      expect((error as RetryBudgetError).code).toBe('invalid-status');
    }
  });
});
