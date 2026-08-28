import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

  CLICKUP_API_TOKEN: z.string().min(1, 'CLICKUP_API_TOKEN is required'),
  CLICKUP_WORKSPACE_ID: z.string().min(1, 'CLICKUP_WORKSPACE_ID is required'),
  CLICKUP_SPACE_ID: z.string().optional().default(''),
  CLICKUP_FOLDER_ID: z.string().optional().default(''),
  CLICKUP_LIST_ID: z.string().min(1, 'CLICKUP_LIST_ID is required'),
  // Comma-separated ClickUp user IDs, e.g. "100566705,90776523"
  CLICKUP_DEFAULT_ASSIGNEE_IDS: z.string().optional().default(''),

  CLICKUP_FIELD_SLA_STATUS: z.string().optional().default(''),
  CLICKUP_FIELD_SLA_DEADLINE: z.string().optional().default(''),
  CLICKUP_FIELD_RESPONSE_TIME: z.string().optional().default(''),

  SLA_MINUTES: z.coerce.number().int().positive().default(5),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  // Set true to run the SLA breach-sweep loop inside the API process itself —
  // for single-service deployments (e.g. a host with no separate background
  // worker tier). Leave false when running `start:worker` as its own process.
  RUN_WORKER_IN_PROCESS: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),

  INBOUND_WEBHOOK_SECRET: z.string().optional().default(''),
  RESPONSE_WEBHOOK_SECRET: z.string().optional().default(''),

  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),

  LOG_LEVEL: z.string().default('info'),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

export const env = loadEnv();
