import { describe, expect, it } from 'vitest';
import { RetryBudget, RetryBudgetError, classifyAttempt, classifyHttpStatus, parseRetryAfter } from '../src/index.js';

describe('classifyAttempt', () => {
  it('classifies a fetch Response by status and reads retry-after seconds', () => {
    const r = classifyAttempt(new Response('{}', { status: 429, headers: { 'retry-after': '7' } }));
    expect(r).toEqual({ outcome: 'overloaded', status: 429, retryAfterMs: 7000 });
    expect(classifyAttempt(new Response('ok', { status: 200 }))).toEqual({ outcome: 'success', status: 200 });
    expect(classifyAttempt(new Response('', { status: 404 })).outcome).toBe('rejected');
    expect(classifyAttempt(new Response('', { status: 502 })).outcome).toBe('failure');
  });

  it('treats 529 as overloaded, where the bare status mapping says failure', () => {
    expect(classifyHttpStatus(529)).toBe('failure');
    expect(classifyAttempt(new Response('', { status: 529 })).outcome).toBe('overloaded');
    expect(classifyAttempt(529 as unknown).outcome).toBe('failure');
  });

  it('classifies an Anthropic SDK style error with a nested body and headers', () => {
    const err = Object.assign(new Error('529 overloaded'), {
      status: 529,
      headers: new Headers({ 'retry-after-ms': '1500', 'retry-after': '2' }),
      error: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    });
    expect(classifyAttempt(err)).toEqual({
      outcome: 'overloaded',
      status: 529,
      errorType: 'overloaded_error',
      retryAfterMs: 1500,
    });
  });

  it('classifies raw Anthropic error bodies and stream error events without a status', () => {
    expect(classifyAttempt({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }).outcome).toBe('overloaded');
    expect(classifyAttempt({ type: 'error', error: { type: 'rate_limit_error' } }).outcome).toBe('overloaded');
    expect(classifyAttempt({ type: 'error', error: { type: 'api_error' } }).outcome).toBe('failure');
    expect(classifyAttempt({ type: 'error', error: { type: 'invalid_request_error' } }).outcome).toBe('rejected');
    expect(classifyAttempt({ type: 'error', error: { type: 'authentication_error' } }).outcome).toBe('rejected');
  });

  it('classifies OpenAI style errors, and does not call an exhausted quota overloaded', () => {
    const rate = { status: 429, error: { message: 'slow down', type: 'requests', code: 'rate_limit_exceeded' } };
    expect(classifyAttempt(rate)).toMatchObject({ outcome: 'overloaded', errorType: 'rate_limit_exceeded' });
    const quota = { status: 429, error: { message: 'pay up', type: 'insufficient_quota', code: 'insufficient_quota' } };
    expect(classifyAttempt(quota)).toMatchObject({ outcome: 'rejected', status: 429 });
    expect(classifyAttempt({ error: { type: 'server_error', code: null } }).outcome).toBe('failure');
    expect(classifyAttempt({ status: 400, error: { type: 'invalid_request_error' } }).outcome).toBe('rejected');
  });

  it('reads status and headers from a nested response (axios style) with plain header objects', () => {
    const err = Object.assign(new Error('Request failed'), {
      response: { status: 503, headers: { 'Retry-After': '3' } },
    });
    expect(classifyAttempt(err)).toEqual({ outcome: 'overloaded', status: 503, retryAfterMs: 3000 });
  });

  it('classifies aborts as canceled and transport errors as failure', () => {
    const abort = new DOMException('aborted', 'AbortError');
    expect(classifyAttempt(abort).outcome).toBe('canceled');
    expect(classifyAttempt(new DOMException('timed out', 'TimeoutError')).outcome).toBe('failure');
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(classifyAttempt(refused).outcome).toBe('failure');
    expect(classifyAttempt(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toEqual({
      outcome: 'failure',
      errorType: 'ECONNRESET',
    });
    // A placeholder status of 0 is not a served response.
    expect(classifyAttempt(Object.assign(new Error('no response'), { status: 0 }))).toEqual({ outcome: 'failure' });
  });

  it('refuses values that say nothing about the attempt', () => {
    for (const value of [undefined, null, 'ok', {}, { data: [1, 2] }, []]) {
      expect(() => classifyAttempt(value)).toThrowError(RetryBudgetError);
    }
    try {
      classifyAttempt({});
    } catch (error) {
      expect((error as RetryBudgetError).code).toBe('invalid-outcome');
    }
  });

  it('does not consume the Response body', async () => {
    const response = new Response('{"type":"error"}', { status: 500 });
    classifyAttempt(response);
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe('{"type":"error"}');
  });

  it('feeds the ledger: overloaded responses never credit', () => {
    let now = 0;
    const budget = new RetryBudget({ key: 'llm', ratio: 0.5, windowMs: 10_000, probeIntervalMs: 1_000, now: () => now });
    for (let i = 0; i < 20; i++) {
      now += 1;
      budget.record(classifyAttempt(new Response('', { status: 529 })).outcome);
    }
    const before = JSON.stringify(budget.stats());
    expect(before).not.toContain('"success":20');
    for (let i = 0; i < 4; i++) budget.record(classifyAttempt(new Response('', { status: 200 })).outcome);
    expect(budget.requestRetry().permitted).toBe(true);
  });
});

describe('parseRetryAfter', () => {
  it('prefers retry-after-ms, then seconds, then an HTTP date', () => {
    expect(parseRetryAfter({ 'retry-after-ms': '250', 'retry-after': '9' })).toBe(250);
    expect(parseRetryAfter({ 'Retry-After': '1.5' })).toBe(1500);
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
    expect(parseRetryAfter({ 'retry-after': 'Wed, 21 Oct 2015 07:28:30 GMT' }, now)).toBe(30_000);
    expect(parseRetryAfter({ 'retry-after': 'Wed, 21 Oct 2015 07:27:00 GMT' }, now)).toBe(0);
  });

  it('returns undefined for missing or unusable values', () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter({})).toBeUndefined();
    expect(parseRetryAfter({ 'retry-after': 'soon' })).toBeUndefined();
    expect(parseRetryAfter({ 'retry-after': '-5' })).toBeUndefined();
    expect(parseRetryAfter(new Headers({ 'retry-after': '' }))).toBeUndefined();
  });
});
