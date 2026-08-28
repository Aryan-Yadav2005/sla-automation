import { z } from 'zod';
import type { InboundProvider, NormalizedInboundEvent, NormalizedResponseEvent } from './InboundProvider.js';

/**
 * Default InboundProvider. Expects callers (Zapier, Make, a CRM, a custom email
 * parser, etc.) to POST a JSON payload already shaped roughly like this. This is
 * the integration point to replace when you connect a real mailbox: implement
 * InboundProvider against the Gmail/Outlook API instead, and swap it in at
 * src/api/routes/webhook.ts. Nothing in the SLA engine needs to change.
 */

const inboundPayloadSchema = z.object({
  event_id: z.string().min(1),
  lead_id: z.string().min(1),
  source: z.string().min(1).default('generic'),
  prospect_name: z.string().nullable().optional(),
  prospect_email: z.string().nullable().optional(),
  company: z.string().nullable().optional(),
  received_at: z.string().datetime().optional(),
});

const responsePayloadSchema = z.object({
  event_id: z.string().min(1),
  lead_id: z.string().min(1),
  source: z.string().min(1).default('generic'),
  responded_at: z.string().datetime().optional(),
  responder_id: z.string().nullable().optional(),
  // Explicit flag the sender must set. Defaults to false so that unknown/ambiguous
  // senders are never accidentally treated as a human response.
  is_human: z.boolean().optional().default(false),
});

export class GenericWebhookProvider implements InboundProvider {
  readonly name = 'generic-webhook';

  receiveInboundEvent(payload: unknown): NormalizedInboundEvent {
    const parsed = inboundPayloadSchema.parse(payload);
    return {
      externalEventId: parsed.event_id,
      externalLeadId: parsed.lead_id,
      source: parsed.source,
      prospectName: parsed.prospect_name ?? null,
      prospectEmail: parsed.prospect_email ?? null,
      company: parsed.company ?? null,
      receivedAt: parsed.received_at ? new Date(parsed.received_at) : new Date(),
      raw: payload,
    };
  }

  identifyLead(event: NormalizedInboundEvent) {
    return {
      externalLeadId: event.externalLeadId,
      prospectName: event.prospectName,
      prospectEmail: event.prospectEmail,
      company: event.company,
    };
  }

  detectHumanResponse(payload: unknown): NormalizedResponseEvent | null {
    const parsed = responsePayloadSchema.parse(payload);
    return {
      externalEventId: parsed.event_id,
      source: parsed.source,
      externalLeadId: parsed.lead_id,
      respondedAt: parsed.responded_at ? new Date(parsed.responded_at) : new Date(),
      responderId: parsed.responder_id ?? null,
      isHuman: parsed.is_human,
      raw: payload,
    };
  }
}
