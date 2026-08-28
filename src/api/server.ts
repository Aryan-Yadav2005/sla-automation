import Fastify from 'fastify';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { registerWebhookRoutes } from './routes/webhook.js';
import { registerHealthRoutes } from './routes/health.js';
import { startWorkerLoop } from '../workers/slaWorker.js';
import { pool } from '../db/pool.js';

export function buildServer() {
  const app = Fastify({ loggerInstance: logger as any });

  // Capture the raw body so webhook signature verification hashes exactly what
  // the sender signed, before any JSON parsing/reserialization can change it.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      done(null, body.length ? JSON.parse(body as string) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  registerHealthRoutes(app);
  registerWebhookRoutes(app);

  return app;
}

async function main() {
  const app = buildServer();
  try {
    await app.listen({ port: env.PORT, host: env.HOST });
    logger.info({ port: env.PORT }, 'SLA automation API listening');
  } catch (err) {
    logger.error({ err }, 'Failed to start API server');
    process.exit(1);
  }

  // Single-service deployments (e.g. a host with no separate background-worker
  // tier) run the SLA breach sweep inside this same process. Note this means
  // the sweep only runs while the process is warm — if the host puts an idle
  // web service to sleep, breach detection pauses until the next request wakes
  // it. The SLA deadline itself is unaffected either way: it's a timestamp in
  // Postgres, so nothing is lost, only detection is delayed.
  const stopWorker = env.RUN_WORKER_IN_PROCESS ? startWorkerLoop() : null;
  if (stopWorker) {
    logger.info('SLA worker loop running in-process alongside the API');
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'API server shutting down gracefully');
    if (stopWorker) await stopWorker();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js')) {
  void main();
}
