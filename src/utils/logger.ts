import pino from 'pino';
import { env } from '../config/env.js';

const REDACT_PATHS = [
  'req.headers.authorization',
  '*.token',
  '*.apiToken',
  '*.CLICKUP_API_TOKEN',
  '*.password',
  '*.secret',
  '*.signature',
];

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  transport:
    process.env.NODE_ENV === 'production'
      ? undefined
      : { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } },
});

export function child(bindings: Record<string, unknown>) {
  return logger.child(bindings);
}
