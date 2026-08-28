import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { clickupHttp, type ClickUpTask } from './clickupClient.js';
import type { Lead } from '../models/lead.js';
import { formatDuration } from '../sla/slaEngine.js';

// ClickUp priority levels: 1 = Urgent, 2 = High, 3 = Normal, 4 = Low.
const PRIORITY_URGENT = 1;

function getDefaultAssigneeIds(): number[] {
  return env.CLICKUP_DEFAULT_ASSIGNEE_IDS.split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map(Number);
}

function resolveAssigneeIds(assigneeId?: string | null): number[] {
  return assigneeId ? [Number(assigneeId)] : getDefaultAssigneeIds();
}

export interface CreateTaskParams {
  lead: Pick<Lead, 'prospect_name' | 'prospect_email' | 'company' | 'source' | 'external_lead_id'>;
  deadlineAt: Date;
  assigneeId?: string | null;
}

export async function createLeadTask(params: CreateTaskParams): Promise<ClickUpTask> {
  const { lead, deadlineAt, assigneeId } = params;
  const name = `New lead: ${lead.prospect_name ?? lead.prospect_email ?? lead.external_lead_id}`;
  const assignees = resolveAssigneeIds(assigneeId);

  const description = [
    `**Source:** ${lead.source}`,
    lead.company ? `**Company:** ${lead.company}` : null,
    lead.prospect_email ? `**Email:** ${lead.prospect_email}` : null,
    '',
    `**SLA Status:** Pending`,
    `**SLA Deadline:** ${deadlineAt.toISOString()}`,
  ]
    .filter(Boolean)
    .join('\n');

  const body: Record<string, unknown> = {
    name,
    description,
    priority: PRIORITY_URGENT,
  };
  if (assignees.length) body.assignees = assignees;

  const res = await clickupHttp.post(`/list/${env.CLICKUP_LIST_ID}/task`, body);
  logger.info({ taskId: res.data.id, leadId: lead.external_lead_id }, 'Created ClickUp task for lead');
  return res.data as ClickUpTask;
}

export async function updateTaskSlaPending(taskId: string, deadlineAt: Date): Promise<void> {
  await appendCommentSafely(taskId, `⏱️ SLA started. Status: Pending. Deadline: ${deadlineAt.toISOString()}`);
  await setCustomFieldsIfConfigured(taskId, { status: 'Pending', deadline: deadlineAt.toISOString() });
}

export async function markTaskSlaMet(taskId: string, responseTimeSeconds: number): Promise<void> {
  const readable = formatDuration(responseTimeSeconds);
  await clickupHttp.put(`/task/${taskId}`, { priority: 3 }); // back to normal priority
  await appendCommentSafely(taskId, `✅ SLA met. Response time: ${readable}.`);
  await setCustomFieldsIfConfigured(taskId, { status: 'Met', responseTime: readable });
  logger.info({ taskId, responseTimeSeconds }, 'ClickUp task marked SLA met');
}

export async function markTaskSlaBreached(
  taskId: string,
  params: { deadlineAt: Date; breachedAt: Date; assigneeId?: string | null },
): Promise<void> {
  const { deadlineAt, breachedAt, assigneeId } = params;

  await clickupHttp.put(`/task/${taskId}`, { priority: PRIORITY_URGENT });

  const assignees = resolveAssigneeIds(assigneeId);
  if (assignees.length) {
    // Re-asserting the assignees (rather than assuming they're already set) is what
    // actually triggers a ClickUp notification to the responsible people.
    await clickupHttp.put(`/task/${taskId}`, { assignees: { add: assignees, rem: [] } });
  }

  await appendCommentSafely(
    taskId,
    [
      '🚨 5-minute SLA breached.',
      '',
      'No human response was recorded within the required 5-minute response window.',
      '',
      `SLA Deadline: ${deadlineAt.toISOString()}`,
      `Breached At: ${breachedAt.toISOString()}`,
      '',
      'Review and respond to this lead immediately.',
    ].join('\n'),
    { notifyAll: true },
  );

  await setCustomFieldsIfConfigured(taskId, {
    status: 'Breached',
    deadline: deadlineAt.toISOString(),
  });

  logger.warn({ taskId }, 'ClickUp task marked SLA breached and responsible person notified');
}

async function appendCommentSafely(taskId: string, commentText: string, opts?: { notifyAll?: boolean }) {
  await clickupHttp.post(`/task/${taskId}/comment`, {
    comment_text: commentText,
    notify_all: opts?.notifyAll ?? false,
  });
}

async function setCustomFieldsIfConfigured(
  taskId: string,
  fields: { status?: string; deadline?: string; responseTime?: string },
) {
  const jobs: Promise<unknown>[] = [];
  if (fields.status && env.CLICKUP_FIELD_SLA_STATUS) {
    jobs.push(setCustomField(taskId, env.CLICKUP_FIELD_SLA_STATUS, fields.status));
  }
  if (fields.deadline && env.CLICKUP_FIELD_SLA_DEADLINE) {
    jobs.push(setCustomField(taskId, env.CLICKUP_FIELD_SLA_DEADLINE, fields.deadline));
  }
  if (fields.responseTime && env.CLICKUP_FIELD_RESPONSE_TIME) {
    jobs.push(setCustomField(taskId, env.CLICKUP_FIELD_RESPONSE_TIME, fields.responseTime));
  }
  await Promise.all(jobs);
}

async function setCustomField(taskId: string, fieldId: string, value: unknown) {
  await clickupHttp.post(`/task/${taskId}/field/${fieldId}`, { value });
}
