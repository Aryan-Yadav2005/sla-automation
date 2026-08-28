import Fastify from 'fastify';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { registerWebhookRoutes } from './routes/webhook.js';
import { registerHealthRoutes } from './routes/health.js';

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

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'API server shutting down gracefully');
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js')) {
  void main();
}
