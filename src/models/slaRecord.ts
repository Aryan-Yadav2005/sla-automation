export type SlaStatus = 'pending' | 'met' | 'breached' | 'cancelled';

export interface SlaRecord {
  id: string;
  lead_id: string;
  inbound_event_id: string;
  received_at: Date;
  deadline_at: Date;
  responded_at: Date | null;
  breached_at: Date | null;
  response_time_seconds: number | null;
  status: SlaStatus;
  breach_notification_sent: boolean;
  created_at: Date;
  updated_at: Date;
}
