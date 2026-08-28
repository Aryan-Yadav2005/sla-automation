import type { FastifyInstance, FastifyRequest } from 'fastify';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { verifyHmacSignature } from '../../utils/signature.js';
import { GenericWebhookProvider } from '../../providers/GenericWebhookProvider.js';
import { ingestInboundEvent, recordHumanResponse } from '../../services/slaService.js';

// The active InboundProvider. Swap this for a real email-provider implementation
// (see src/providers/InboundProvider.ts) without touching route or SLA logic.
const provider = new GenericWebhookProvider();

function getRawBody(req: FastifyRequest): string {
  return (req as unknown as { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
}

export function registerWebhookRoutes(app: FastifyInstance) {
  // Inbound prospect message/lead -> starts the 5-minute SLA clock.
  app.post('/webhooks/inbound', async (req, reply) => {
    if (env.INBOUND_WEBHOOK_SECRET) {
      const signature = req.headers['x-signature'] as string | undefined;
      if (!verifyHmacSignature(env.INBOUND_WEBHOOK_SECRET, getRawBody(req), signature)) {
        logger.warn({ ip: req.ip }, 'Rejected inbound webhook: invalid signature');
        return reply.status(401).send({ error: 'invalid_signature' });
      }
    }

    try {
      const event = provider.receiveInboundEvent(req.body);
      logger.info({ eventId: event.externalEventId, leadId: event.externalLeadId }, 'Inbound event received');
      const result = await ingestInboundEvent(event);
      return reply.status(result.created ? 201 : 200).send({
        ok: true,
        created: result.created,
        leadId: result.leadId,
        slaRecordId: result.slaRecordId,
      });
    } catch (err) {
      logger.error({ err }, 'Failed to process inbound webhook');
      return reply.status(400).send({ error: 'invalid_payload', message: (err as Error).message });
    }
  });

  // Human team-member response -> stops the SLA clock (if genuinely human).
  app.post('/webhooks/response', async (req, reply) => {
    if (env.RESPONSE_WEBHOOK_SECRET) {
      const signature = req.headers['x-signature'] as string | undefined;
      if (!verifyHmacSignature(env.RESPONSE_WEBHOOK_SECRET, getRawBody(req), signature)) {
        logger.warn({ ip: req.ip }, 'Rejected response webhook: invalid signature');
        return reply.status(401).send({ error: 'invalid_signature' });
      }
    }

    try {
      const event = provider.detectHumanResponse(req.body);
      if (!event) {
        return reply.status(200).send({ ok: true, processed: false, reason: 'not_a_response_event' });
      }
      const result = await recordHumanResponse(event);
      return reply.status(200).send({ ok: true, ...result });
    } catch (err) {
      logger.error({ err }, 'Failed to process response webhook');
      return reply.status(400).send({ error: 'invalid_payload', message: (err as Error).message });
    }
  });
}
