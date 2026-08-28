import { describe, it, expect, vi } from 'vitest';
import { withRetry } from '../utils/retry.js';
import { isRetryableClickUpStatus, computeRetryDelayMs } from '../clickup/clickupClient.js';

describe('withRetry', () => {
  it('returns the result immediately on success without retrying', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const result = await withRetry(fn, { retries: 3, baseDelayMs: 1 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries on failure and eventually succeeds', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue('ok');
    const result = await withRetry(fn, { retries: 5, baseDelayMs: 1 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('throws the last error after exhausting all retries', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('always fails'));
    await expect(withRetry(fn, { retries: 2, baseDelayMs: 1 })).rejects.toThrow('always fails');
    expect(fn).toHaveBeenCalledTimes(3); // initial attempt + 2 retries
  });

  it('does not retry when isRetryable returns false', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('non-retryable'));
    await expect(
      withRetry(fn, { retries: 5, baseDelayMs: 1, isRetryable: () => false }),
    ).rejects.toThrow('non-retryable');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('isRetryableClickUpStatus (ClickUp API failure handling)', () => {
  it('retries on 429 rate limit', () => {
    expect(isRetryableClickUpStatus(429, false)).toBe(true);
  });

  it('retries on 5xx server errors', () => {
    expect(isRetryableClickUpStatus(500, false)).toBe(true);
    expect(isRetryableClickUpStatus(503, false)).toBe(true);
  });

  it('retries on network errors regardless of status', () => {
    expect(isRetryableClickUpStatus(undefined, true)).toBe(true);
  });

  it('does not retry on 4xx client errors (auth, validation)', () => {
    expect(isRetryableClickUpStatus(400, false)).toBe(false);
    expect(isRetryableClickUpStatus(401, false)).toBe(false);
    expect(isRetryableClickUpStatus(404, false)).toBe(false);
  });
});

describe('computeRetryDelayMs (ClickUp rate limit handling)', () => {
  it('honors the Retry-After header when present', () => {
    expect(computeRetryDelayMs(1, '2')).toBe(2000);
  });

  it('falls back to exponential backoff when no Retry-After header', () => {
    expect(computeRetryDelayMs(1, undefined)).toBe(1000);
    expect(computeRetryDelayMs(2, undefined)).toBe(2000);
    expect(computeRetryDelayMs(3, undefined)).toBe(4000);
  });

  it('ignores a malformed Retry-After header and falls back to backoff', () => {
    expect(computeRetryDelayMs(1, 'not-a-number')).toBe(1000);
  });
});
