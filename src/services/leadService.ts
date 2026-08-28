import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';
import type { CreateLeadInput, Lead } from '../models/lead.js';
import { logger } from '../utils/logger.js';

/**
 * Idempotent find-or-create keyed on (source, external_lead_id). Uses
 * INSERT ... ON CONFLICT DO NOTHING + a follow-up SELECT so concurrent duplicate
 * webhooks for the same lead never create two rows and never race each other.
 */
export async function findOrCreateLead(input: CreateLeadInput, client: PoolClient = pool as unknown as PoolClient): Promise<Lead> {
  const insertResult = await client.query<Lead>(
    `INSERT INTO leads (external_lead_id, prospect_name, prospect_email, company, source, owner_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (source, external_lead_id) DO NOTHING
     RETURNING *`,
    [
      input.external_lead_id,
      input.prospect_name ?? null,
      input.prospect_email ?? null,
      input.company ?? null,
      input.source,
      input.owner_id ?? null,
    ],
  );

  if (insertResult.rows[0]) {
    logger.info({ leadId: insertResult.rows[0].id, externalLeadId: input.external_lead_id }, 'Lead created');
    return insertResult.rows[0];
  }

  const existing = await client.query<Lead>(
    `SELECT * FROM leads WHERE source = $1 AND external_lead_id = $2`,
    [input.source, input.external_lead_id],
  );
  if (!existing.rows[0]) {
    throw new Error(`Lead lookup failed unexpectedly for ${input.source}/${input.external_lead_id}`);
  }
  logger.debug({ leadId: existing.rows[0].id }, 'Lead already existed (idempotent match)');
  return existing.rows[0];
}

export async function attachClickUpTask(leadId: string, taskId: string): Promise<void> {
  await pool.query(`UPDATE leads SET clickup_task_id = $1 WHERE id = $2`, [taskId, leadId]);
}

export async function findLeadByExternalId(source: string, externalLeadId: string): Promise<Lead | null> {
  const res = await pool.query<Lead>(`SELECT * FROM leads WHERE source = $1 AND external_lead_id = $2`, [
    source,
    externalLeadId,
  ]);
  return res.rows[0] ?? null;
}

export async function cancelLead(leadId: string): Promise<void> {
  await pool.query(`UPDATE leads SET status = 'cancelled' WHERE id = $1`, [leadId]);
}
