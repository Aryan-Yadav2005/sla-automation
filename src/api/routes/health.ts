import type { FastifyInstance } from 'fastify';
import { checkDbHealth, pool } from '../../db/pool.js';
import { env } from '../../config/env.js';

async function getWorkerHealthFromDb() {
  try {
    const { rows } = await pool.query<{ last_tick_at: Date | null; last_error: string | null }>(
      `SELECT last_tick_at, last_error FROM worker_heartbeats WHERE worker_name = 'sla-worker'`,
    );
    const row = rows[0];
    if (!row) return { healthy: false, reason: 'no_heartbeat_yet', lastTickAt: null, lastError: null };

    const staleAfterMs = env.WORKER_POLL_INTERVAL_MS * 3;
    const ageMs = row.last_tick_at ? Date.now() - new Date(row.last_tick_at).getTime() : Infinity;
    const stale = ageMs > staleAfterMs;

    return {
      healthy: !stale && !row.last_error,
      reason: stale ? 'stale_heartbeat' : row.last_error ? 'last_tick_errored' : 'ok',
      lastTickAt: row.last_tick_at,
      lastError: row.last_error,
    };
  } catch (err) {
    return { healthy: false, reason: 'heartbeat_query_failed', error: String(err) };
  }
}

export function registerHealthRoutes(app: FastifyInstance) {
  app.get('/health', async (_req, reply) => {
    const [dbHealthy, worker] = await Promise.all([checkDbHealth(), getWorkerHealthFromDb()]);
    const healthy = dbHealthy && worker.healthy;

    reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
      db: dbHealthy ? 'up' : 'down',
      worker,
      time: new Date().toISOString(),
    });
  });
}
