export interface Lead {
  id: string;
  external_lead_id: string;
  prospect_name: string | null;
  prospect_email: string | null;
  company: string | null;
  source: string;
  clickup_task_id: string | null;
  owner_id: string | null;
  status: 'active' | 'cancelled';
  created_at: Date;
  updated_at: Date;
}

export interface CreateLeadInput {
  external_lead_id: string;
  prospect_name?: string | null;
  prospect_email?: string | null;
  company?: string | null;
  source: string;
  owner_id?: string | null;
}
