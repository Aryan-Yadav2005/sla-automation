import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// Mock ClickUp so these tests exercise SLA/DB logic only, not the real ClickUp API.
// ClickUp behavior itself has its own integration-test example in clickup.integration.test.ts.
vi.mock('../clickup/clickupService.js', () => ({
  createLeadTask: vi.fn().mockResolvedValue({ id: `task-${randomUUID()}`, name: 'mock', status: { status: 'open' }, url: '' }),
  updateTaskSlaPending: vi.fn().mockResolvedValue(undefined),
  markTaskSlaMet: vi.fn().mockResolvedValue(undefined),
  markTaskSlaBreached: vi.fn().mockResolvedValue(undefined),
}));

const hasRealDb = !!process.env.DATABASE_URL && process.env.SLA_TEST_USE_REAL_DB === 'true';

describe.skipIf(!hasRealDb)('SLA lifecycle (integration, requires a real Postgres)', () => {
  let pool: import('pg').Pool;
  let ingestInboundEvent: typeof import('../services/slaService.js').ingestInboundEvent;
  let recordHumanResponse: typeof import('../services/slaService.js').recordHumanResponse;
  let tick: typeof import('../workers/slaWorker.js').tick;

  beforeAll(async () => {
    ({ pool } = await import('../db/pool.js'));
    ({ ingestInboundEvent, recordHumanResponse } = await import('../services/slaService.js'));
    ({ tick } = await import('../workers/slaWorker.js'));
  });

  afterAll(async () => {
    await pool.end();
  });

  function inboundEvent(overrides: Partial<Parameters<typeof ingestInboundEvent>[0]> = {}) {
    return {
      externalEventId: randomUUID(),
      externalLeadId: randomUUID(),
      source: 'integration-test',
      prospectName: 'Test Prospect',
      prospectEmail: 'prospect@example.com',
      company: 'Acme',
      receivedAt: new Date(),
      raw: {},
      ...overrides,
    };
  }

  it('creates a new SLA record for a new inbound event', async () => {
    const event = inboundEvent();
    const result = await ingestInboundEvent(event);
    expect(result.created).toBe(true);

    const { rows } = await pool.query('SELECT * FROM sla_records WHERE id = $1', [result.slaRecordId]);
    expect(rows[0].status).toBe('pending');
    expect(new Date(rows[0].deadline_at).getTime() - new Date(rows[0].received_at).getTime()).toBe(5 * 60 * 1000);
  });

  it('does not create a duplicate SLA record for a redelivered webhook', async () => {
    const event = inboundEvent();
    const first = await ingestInboundEvent(event);
    const second = await ingestInboundEvent(event); // same externalEventId

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.slaRecordId).toBe(first.slaRecordId);

    const { rows } = await pool.query('SELECT COUNT(*) FROM sla_records WHERE inbound_event_id = $1', [
      event.externalEventId,
    ]);
    expect(Number(rows[0].count)).toBe(1);
  });

  it('marks SLA as met when a human responds before the deadline', async () => {
    const event = inboundEvent();
    const { slaRecordId } = await ingestInboundEvent(event);

    const result = await recordHumanResponse({
      externalEventId: randomUUID(),
      source: event.source,
      externalLeadId: event.externalLeadId,
      respondedAt: new Date(event.receivedAt.getTime() + 60_000), // 1 minute later
      responderId: 'agent-1',
      isHuman: true,
      raw: {},
    });

    expect(result.processed).toBe(true);
    const { rows } = await pool.query('SELECT * FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(rows[0].status).toBe('met');
    expect(rows[0].response_time_seconds).toBe(60);
  });

  it('does not process a duplicate response event', async () => {
    const event = inboundEvent();
    await ingestInboundEvent(event);

    const responseEventId = randomUUID();
    const respond = () =>
      recordHumanResponse({
        externalEventId: responseEventId,
        source: event.source,
        externalLeadId: event.externalLeadId,
        respondedAt: new Date(event.receivedAt.getTime() + 30_000),
        responderId: 'agent-1',
        isHuman: true,
        raw: {},
      });

    const first = await respond();
    const second = await respond();
    expect(first.processed).toBe(true);
    expect(second.processed).toBe(false);
    expect(second.reason).toBe('duplicate');
  });

  it('does not treat an automated response as a human response', async () => {
    const event = inboundEvent();
    const { slaRecordId } = await ingestInboundEvent(event);

    const result = await recordHumanResponse({
      externalEventId: randomUUID(),
      source: event.source,
      externalLeadId: event.externalLeadId,
      respondedAt: new Date(),
      responderId: null,
      isHuman: false,
      raw: {},
    });

    expect(result.processed).toBe(false);
    expect(result.reason).toBe('ignored_non_human');

    const { rows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(rows[0].status).toBe('pending');
  });

  it('breaches an SLA whose deadline has passed and does not breach it twice', async () => {
    const event = inboundEvent({ receivedAt: new Date(Date.now() - 10 * 60_000) }); // received 10 min ago
    const { slaRecordId } = await ingestInboundEvent(event);

    await tick();
    const { rows: afterFirstTick } = await pool.query('SELECT * FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(afterFirstTick[0].status).toBe('breached');
    expect(afterFirstTick[0].breach_notification_sent).toBe(true);
    const firstBreachedAt = afterFirstTick[0].breached_at;

    await tick(); // second sweep must not re-breach or re-notify
    const { rows: afterSecondTick } = await pool.query('SELECT * FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(afterSecondTick[0].status).toBe('breached');
    expect(new Date(afterSecondTick[0].breached_at).getTime()).toBe(new Date(firstBreachedAt).getTime());
  });

  it('does not let an already-met SLA become breached later', async () => {
    const event = inboundEvent();
    const { slaRecordId } = await ingestInboundEvent(event);

    await recordHumanResponse({
      externalEventId: randomUUID(),
      source: event.source,
      externalLeadId: event.externalLeadId,
      respondedAt: new Date(event.receivedAt.getTime() + 10_000),
      responderId: 'agent-1',
      isHuman: true,
      raw: {},
    });

    // Force the deadline into the past directly, then run the worker sweep —
    // it must not touch a record that's no longer 'pending'.
    await pool.query(`UPDATE sla_records SET deadline_at = now() - interval '1 hour' WHERE id = $1`, [slaRecordId]);
    await tick();

    const { rows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(rows[0].status).toBe('met');
  });

  it('cancelled SLA is never breached by the worker', async () => {
    const { cancelSlaForLead } = await import('../services/slaService.js');
    const event = inboundEvent({ receivedAt: new Date(Date.now() - 10 * 60_000) });
    const { leadId, slaRecordId } = await ingestInboundEvent(event);

    await cancelSlaForLead(leadId);
    await tick();

    const { rows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(rows[0].status).toBe('cancelled');
  });

  it('tracks independent SLA timers for multiple leads concurrently', async () => {
    const eventA = inboundEvent();
    const eventB = inboundEvent();

    const [resultA, resultB] = await Promise.all([ingestInboundEvent(eventA), ingestInboundEvent(eventB)]);
    expect(resultA.leadId).not.toBe(resultB.leadId);

    await recordHumanResponse({
      externalEventId: randomUUID(),
      source: eventA.source,
      externalLeadId: eventA.externalLeadId,
      respondedAt: new Date(),
      responderId: 'agent-1',
      isHuman: true,
      raw: {},
    });

    const { rows: aRows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [resultA.slaRecordId]);
    const { rows: bRows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [resultB.slaRecordId]);
    expect(aRows[0].status).toBe('met');
    expect(bRows[0].status).toBe('pending'); // untouched by A's response
  });

  it('a worker "restart" (fresh tick call) picks up pending SLAs from the DB with no in-memory state', async () => {
    // Simulates a restart: nothing about this SLA lives anywhere except the DB row.
    const event = inboundEvent({ receivedAt: new Date(Date.now() - 10 * 60_000) });
    const { slaRecordId } = await ingestInboundEvent(event);

    // "restart" the worker by calling tick() fresh — no setup, no shared memory from ingest.
    await tick();

    const { rows } = await pool.query('SELECT status FROM sla_records WHERE id = $1', [slaRecordId]);
    expect(rows[0].status).toBe('breached');
  });
});
