import { pool, withTransaction } from '../db/pool.js';
import { findOrCreateLead, attachClickUpTask, findLeadByExternalId } from './leadService.js';
import { computeDeadline, isWithinSla, responseTimeSeconds } from '../sla/slaEngine.js';
import { createLeadTask, updateTaskSlaPending, markTaskSlaMet } from '../clickup/clickupService.js';
import type { NormalizedInboundEvent, NormalizedResponseEvent } from '../providers/InboundProvider.js';
import type { SlaRecord } from '../models/slaRecord.js';
import { logger } from '../utils/logger.js';

export interface IngestResult {
  created: boolean;
  leadId: string;
  slaRecordId: string;
}

/**
 * Handles a normalized inbound (prospect) event end-to-end:
 *  1. find-or-create the lead (idempotent on source+external_lead_id)
 *  2. create the SLA record (idempotent on inbound_event_id)
 *  3. create or reuse the ClickUp task and start the SLA clock there
 *
 * Safe to call multiple times with the same event (duplicate webhook delivery):
 * steps 1 and 2 are no-ops on repeat, and step 3 is skipped when step 2 was a no-op.
 */
export async function ingestInboundEvent(event: NormalizedInboundEvent): Promise<IngestResult> {
  const { lead, slaRecord, created } = await withTransaction(async (client) => {
    const lead = await findOrCreateLead(
      {
        external_lead_id: event.externalLeadId,
        prospect_name: event.prospectName,
        prospect_email: event.prospectEmail,
        company: event.company,
        source: event.source,
      },
      client,
    );

    const deadlineAt = computeDeadline(event.receivedAt);

    const insertResult = await client.query<SlaRecord>(
      `INSERT INTO sla_records (lead_id, inbound_event_id, received_at, deadline_at, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (inbound_event_id) DO NOTHING
       RETURNING *`,
      [lead.id, event.externalEventId, event.receivedAt.toISOString(), deadlineAt.toISOString()],
    );

    if (insertResult.rows[0]) {
      return { lead, slaRecord: insertResult.rows[0], created: true };
    }

    const existing = await client.query<SlaRecord>(`SELECT * FROM sla_records WHERE inbound_event_id = $1`, [
      event.externalEventId,
    ]);
    logger.info({ eventId: event.externalEventId }, 'Duplicate inbound event ignored (SLA already exists)');
    return { lead, slaRecord: existing.rows[0], created: false };
  });

  if (!created) {
    return { created: false, leadId: lead.id, slaRecordId: slaRecord.id };
  }

  logger.info(
    { leadId: lead.id, slaRecordId: slaRecord.id, deadlineAt: slaRecord.deadline_at },
    'SLA created; 5-minute clock started',
  );

  // ClickUp side-effects happen after the DB commit so a ClickUp outage never blocks
  // (or duplicates) SLA creation — the record already exists and is the source of truth.
  if (!lead.clickup_task_id) {
    const task = await createLeadTask({
      lead,
      deadlineAt: new Date(slaRecord.deadline_at),
      assigneeId: lead.owner_id,
    });
    await attachClickUpTask(lead.id, task.id);
  } else {
    await updateTaskSlaPending(lead.clickup_task_id, new Date(slaRecord.deadline_at));
  }

  return { created: true, leadId: lead.id, slaRecordId: slaRecord.id };
}

export interface ResponseResult {
  processed: boolean;
  reason?: 'duplicate' | 'ignored_non_human' | 'no_pending_sla';
  slaRecordId?: string;
}

/**
 * Handles a normalized response event. Only transitions status 'pending' -> 'met';
 * never reverses an already-breached or already-met record. Automated/non-human
 * responses are logged and ignored — they never stop the SLA clock.
 */
export async function recordHumanResponse(event: NormalizedResponseEvent): Promise<ResponseResult> {
  if (!event.isHuman) {
    logger.info({ eventId: event.externalEventId }, 'Automated/non-human response ignored (does not stop SLA)');
    return { processed: false, reason: 'ignored_non_human' };
  }

  return withTransaction(async (client) => {
    const dedupe = await client.query(
      `INSERT INTO processed_response_events (response_event_id) VALUES ($1)
       ON CONFLICT (response_event_id) DO NOTHING
       RETURNING id`,
      [event.externalEventId],
    );
    if (!dedupe.rows[0]) {
      logger.info({ eventId: event.externalEventId }, 'Duplicate response event ignored');
      return { processed: false, reason: 'duplicate' };
    }

    const lead = await findLeadByExternalId(event.source, event.externalLeadId);
    if (!lead) {
      logger.warn({ event }, 'Response event received for unknown lead');
      return { processed: false, reason: 'no_pending_sla' };
    }

    const pendingResult = await client.query<SlaRecord>(
      `SELECT * FROM sla_records
       WHERE lead_id = $1 AND status = 'pending'
       ORDER BY received_at ASC
       LIMIT 1
       FOR UPDATE`,
      [lead.id],
    );
    const slaRecord = pendingResult.rows[0];
    if (!slaRecord) {
      logger.info({ leadId: lead.id }, 'Human response received but no pending SLA (already met/breached/cancelled)');
      return { processed: false, reason: 'no_pending_sla' };
    }

    const respondedAt = event.respondedAt;
    const withinSla = isWithinSla(respondedAt, new Date(slaRecord.deadline_at));
    const seconds = responseTimeSeconds(new Date(slaRecord.received_at), respondedAt);

    const updated = await client.query<SlaRecord>(
      `UPDATE sla_records
       SET status = $1, responded_at = $2, response_time_seconds = $3,
           breached_at = CASE WHEN $1 = 'breached' THEN now() ELSE breached_at END
       WHERE id = $4 AND status = 'pending'
       RETURNING *`,
      [withinSla ? 'met' : 'breached', respondedAt.toISOString(), seconds, slaRecord.id],
    );

    if (!updated.rows[0]) {
      // Lost the race to the worker's breach sweep between SELECT and UPDATE.
      logger.info({ slaRecordId: slaRecord.id }, 'SLA already transitioned by worker before response was recorded');
      return { processed: false, reason: 'no_pending_sla' };
    }

    if (withinSla && lead.clickup_task_id) {
      await markTaskSlaMet(lead.clickup_task_id, seconds).catch((err) =>
        logger.error({ err, taskId: lead.clickup_task_id }, 'Failed to update ClickUp task after SLA met'),
      );
    }

    logger.info({ slaRecordId: slaRecord.id, withinSla, seconds }, 'Human response recorded');
    return { processed: true, slaRecordId: slaRecord.id };
  });
}

export async function cancelSlaForLead(leadId: string): Promise<void> {
  await pool.query(
    `UPDATE sla_records SET status = 'cancelled' WHERE lead_id = $1 AND status = 'pending'`,
    [leadId],
  );
}
