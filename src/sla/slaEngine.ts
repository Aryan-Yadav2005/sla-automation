import { env } from '../config/env.js';

const SLA_MS = env.SLA_MINUTES * 60_000;

/**
 * deadline_at = received_at + SLA_MINUTES. Pure function, no I/O — this is the single
 * place the 5-minute window is computed so the boundary behavior stays consistent
 * everywhere it's used (creation, tests, docs).
 */
export function computeDeadline(receivedAt: Date): Date {
  return new Date(receivedAt.getTime() + SLA_MS);
}

/**
 * Boundary rule: a response at *exactly* the deadline counts as MET (deadline is
 * inclusive). Breach requires strictly passing the deadline. This mirrors "you have
 * until 5:00 to respond" rather than "you must respond before 5:00".
 */
export function isWithinSla(respondedAt: Date, deadlineAt: Date): boolean {
  return respondedAt.getTime() <= deadlineAt.getTime();
}

export function isPastDeadline(now: Date, deadlineAt: Date): boolean {
  return now.getTime() > deadlineAt.getTime();
}

export function responseTimeSeconds(receivedAt: Date, respondedAt: Date): number {
  return Math.max(0, Math.round((respondedAt.getTime() - receivedAt.getTime()) / 1000));
}

export function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
