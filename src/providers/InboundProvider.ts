/**
 * Modular inbound-source abstraction. The SLA engine only ever talks to this
 * interface — it never knows whether events originated from Gmail, Outlook, a
 * form, or a CRM webhook. To connect a real email provider, implement this
 * interface (see GenericWebhookProvider for the reference shape) and swap it
 * in at the route layer (src/api/routes/webhook.ts).
 */

export interface NormalizedInboundEvent {
  /** Unique id for this specific inbound message/event — the idempotency key for SLA creation. */
  externalEventId: string;
  /** Unique id for the prospect/thread/deal this event belongs to. */
  externalLeadId: string;
  source: string;
  prospectName: string | null;
  prospectEmail: string | null;
  company: string | null;
  /** When the prospect's message was actually received (UTC). */
  receivedAt: Date;
  raw: unknown;
}

export interface NormalizedResponseEvent {
  /** Unique id for this specific response message/event — the idempotency key for response processing. */
  externalEventId: string;
  /** Must match the source of the inbound event it responds to. */
  source: string;
  /** Must match the externalLeadId of the inbound event it responds to. */
  externalLeadId: string;
  respondedAt: Date;
  /** ClickUp/team-member identifier of whoever responded, if known. */
  responderId: string | null;
  /**
   * True if this message was sent by a human team member; false for autoresponders,
   * out-of-office replies, system notifications, or anything else that must never be
   * allowed to stop an SLA clock.
   */
  isHuman: boolean;
  raw: unknown;
}

export interface InboundProvider {
  readonly name: string;

  /** Parse a raw inbound webhook payload (a prospect's message) into a normalized event. */
  receiveInboundEvent(payload: unknown): NormalizedInboundEvent;

  /** Given a normalized inbound event, resolve/derive the lead identity fields. */
  identifyLead(event: NormalizedInboundEvent): {
    externalLeadId: string;
    prospectName: string | null;
    prospectEmail: string | null;
    company: string | null;
  };

  /**
   * Parse a raw "response" webhook payload and classify whether it represents a real
   * human response. Returns null if the payload does not represent a response event
   * at all (e.g. a delivery receipt).
   */
  detectHumanResponse(payload: unknown): NormalizedResponseEvent | null;
}
