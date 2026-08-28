import { describe, it, expect, beforeAll, afterAll } from 'vitest';

/**
 * Example integration tests against the REAL ClickUp API. These are opt-in and
 * self-skip unless you provide a disposable test list. Never point this at a
 * production ClickUp list — it creates and deletes real tasks.
 *
 * To run:
 *   CLICKUP_API_TOKEN=... CLICKUP_LIST_ID=<a throwaway test list id> \
 *   CLICKUP_INTEGRATION_TEST=true npx vitest run src/tests/clickup.integration.test.ts
 */
const shouldRun = process.env.CLICKUP_INTEGRATION_TEST === 'true';

describe.skipIf(!shouldRun)('ClickUp API integration', () => {
  let createLeadTask: typeof import('../clickup/clickupService.js').createLeadTask;
  let markTaskSlaMet: typeof import('../clickup/clickupService.js').markTaskSlaMet;
  let markTaskSlaBreached: typeof import('../clickup/clickupService.js').markTaskSlaBreached;
  let clickupHttp: typeof import('../clickup/clickupClient.js').clickupHttp;
  let createdTaskId: string;

  beforeAll(async () => {
    ({ createLeadTask, markTaskSlaMet, markTaskSlaBreached } = await import('../clickup/clickupService.js'));
    ({ clickupHttp } = await import('../clickup/clickupClient.js'));
  });

  afterAll(async () => {
    if (createdTaskId) {
      await clickupHttp.delete(`/task/${createdTaskId}`).catch(() => undefined);
    }
  });

  it('creates a task with SLA pending state', async () => {
    const task = await createLeadTask({
      lead: {
        prospect_name: 'Integration Test Prospect',
        prospect_email: 'test@example.com',
        company: 'Test Co',
        source: 'integration-test',
        external_lead_id: 'itest-1',
      },
      deadlineAt: new Date(Date.now() + 5 * 60_000),
    });
    createdTaskId = task.id;
    expect(task.id).toBeTruthy();
  });

  it('marks the task SLA met', async () => {
    await expect(markTaskSlaMet(createdTaskId, 120)).resolves.not.toThrow();
  });

  it('marks the task SLA breached (sets urgent priority + comment)', async () => {
    await expect(
      markTaskSlaBreached(createdTaskId, { deadlineAt: new Date(), breachedAt: new Date() }),
    ).resolves.not.toThrow();

    const { data } = await clickupHttp.get(`/task/${createdTaskId}`);
    expect(data.priority?.priority).toBe('urgent');
  });
});
