// Provides minimal valid env vars so `src/config/env.ts` doesn't throw during
// unit tests that don't need real credentials. Integration tests that need a
// real DATABASE_URL / CLICKUP_API_TOKEN read from actual process.env instead
// (see slaService.integration.test.ts) and self-skip when absent.
process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/sla_automation_test';
process.env.CLICKUP_API_TOKEN ??= 'test-token';
process.env.CLICKUP_WORKSPACE_ID ??= 'test-workspace';
process.env.CLICKUP_LIST_ID ??= 'test-list';
process.env.SLA_MINUTES ??= '5';
process.env.LOG_LEVEL ??= 'silent';
