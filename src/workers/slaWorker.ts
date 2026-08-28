import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { logger } from '../utils/logger.js';
import { markTaskSlaBreached } from '../clickup/clickupService.js';
import type { SlaRecord } from '../models/slaRecord.js';

/**
 * Step 1: atomically flip any pending SLA whose deadline has passed to 'breached'.
 * A single UPDATE ... WHERE status = 'pending' is atomic per row, so concurrent
 * worker instances (or a worker racing a human-response webhook) can never both
 * "win" the same record — Postgres guarantees exactly one writer succeeds.
 */
async function breachOverdueSlas(): Promise<number> {
  const result = await pool.query<SlaRecord>(
    `UPDATE sla_records
     SET status = 'breached', breached_at = now()
     WHERE status = 'pending' AND deadline_at < now()
     RETURNING *`,
  );
  if (result.rows.length > 0) {
    for (const row of result.rows) {
      logger.warn({ slaRecordId: row.id, leadId: row.lead_id, deadlineAt: row.deadline_at }, 'SLA breached');
    }
  }
  return result.rows.length;
}

/**
 * Step 2: for every breached record that hasn't had its ClickUp notification sent
 * yet, attempt the ClickUp update. Only flips breach_notification_sent to true on
 * success, so a ClickUp outage safely retries on the next poll without ever
 * sending a duplicate notification once it succeeds.
 */
async function sendPendingBreachNotifications(): Promise<void> {
  const { rows } = await pool.query<
    SlaRecord & { clickup_task_id: string | null; owner_id: string | null }
  >(
    `SELECT sr.*, l.clickup_task_id, l.owner_id
     FROM sla_records sr
     JOIN leads l ON l.id = sr.lead_id
     WHERE sr.status = 'breached' AND sr.breach_notification_sent = false
     ORDER BY sr.breached_at ASC
     LIMIT 50`,
  );

  for (const record of rows) {
    if (!record.clickup_task_id) {
      logger.error({ slaRecordId: record.id }, 'Breached SLA has no ClickUp task to notify — skipping');
      continue;
    }
    try {
      await markTaskSlaBreached(record.clickup_task_id, {
        deadlineAt: new Date(record.deadline_at),
        breachedAt: new Date(record.breached_at ?? new Date()),
        assigneeId: record.owner_id,
      });
      await pool.query(`UPDATE sla_records SET breach_notification_sent = true WHERE id = $1`, [record.id]);
      logger.info({ slaRecordId: record.id }, 'Breach notification sent');
    } catch (err) {
      logger.error({ err, slaRecordId: record.id }, 'Failed to send breach notification — will retry next poll');
    }
  }
}

const WORKER_NAME = 'sla-worker';
let running = false;

async function recordHeartbeat(error: unknown): Promise<void> {
  await pool
    .query(
      `INSERT INTO worker_heartbeats (worker_name, last_tick_at, last_error)
       VALUES ($1, now(), $2)
       ON CONFLICT (worker_name) DO UPDATE SET last_tick_at = now(), last_error = $2, updated_at = now()`,
      [WORKER_NAME, error ? String(error) : null],
    )
    .catch((err) => logger.error({ err }, 'Failed to record worker heartbeat'));
}

export async function tick(): Promise<void> {
  if (running) {
    logger.warn('Previous worker tick still running; skipping this interval');
    return;
  }
  running = true;
  let tickError: unknown = null;
  try {
    const breachedCount = await breachOverdueSlas();
    await sendPendingBreachNotifications();
    if (breachedCount > 0) {
      logger.info({ breachedCount }, 'Worker tick complete');
    }
  } catch (err) {
    tickError = err;
    logger.error({ err }, 'Worker tick failed');
  } finally {
    await recordHeartbeat(tickError);
    running = false;
  }
}

/**
 * Starts the poll loop and returns a stop function. Does NOT register its own
 * process signal handlers or close the DB pool — callers own their own process
 * lifecycle (see the standalone bootstrap below, or src/api/server.ts when the
 * worker is run in-process alongside the API on a single-service deployment).
 */
export function startWorkerLoop(): () => Promise<void> {
  logger.info({ pollIntervalMs: env.WORKER_POLL_INTERVAL_MS }, 'SLA worker starting');
  const interval = setInterval(() => void tick(), env.WORKER_POLL_INTERVAL_MS);
  void tick(); // run immediately on boot instead of waiting for first interval

  return async function stop() {
    clearInterval(interval);
    for (let i = 0; i < 100 && running; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
  };
}

// Standalone bootstrap: only runs when this file is executed directly
// (`node dist/workers/slaWorker.js`), e.g. if you choose to run the worker as
// its own always-on process/service instead of merging it into the API.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = startWorkerLoop();
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'SLA worker shutting down gracefully');
    await stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
