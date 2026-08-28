import { describe, it, expect } from 'vitest';
import { computeDeadline, isWithinSla, isPastDeadline, responseTimeSeconds } from '../sla/slaEngine.js';

describe('slaEngine', () => {
  it('computes deadline as exactly 5 minutes after received_at', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const deadline = computeDeadline(receivedAt);
    expect(deadline.toISOString()).toBe('2026-01-01T00:05:00.000Z');
    expect(deadline.getTime() - receivedAt.getTime()).toBe(5 * 60 * 1000);
  });

  it('marks a response at 4 minutes 59 seconds as within SLA (met)', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const deadline = computeDeadline(receivedAt);
    const respondedAt = new Date('2026-01-01T00:04:59.000Z');
    expect(isWithinSla(respondedAt, deadline)).toBe(true);
    expect(isPastDeadline(respondedAt, deadline)).toBe(false);
  });

  it('marks a response at exactly 5 minutes as within SLA (deadline inclusive)', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const deadline = computeDeadline(receivedAt);
    const respondedAt = new Date('2026-01-01T00:05:00.000Z');
    expect(isWithinSla(respondedAt, deadline)).toBe(true);
  });

  it('marks a response after 5 minutes as breached', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const deadline = computeDeadline(receivedAt);
    const respondedAt = new Date('2026-01-01T00:05:01.000Z');
    expect(isWithinSla(respondedAt, deadline)).toBe(false);
    expect(isPastDeadline(respondedAt, deadline)).toBe(true);
  });

  it('computes response time in whole seconds', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const respondedAt = new Date('2026-01-01T00:02:30.000Z');
    expect(responseTimeSeconds(receivedAt, respondedAt)).toBe(150);
  });
});
