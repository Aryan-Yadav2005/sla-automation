import axios, { AxiosInstance, isAxiosError } from 'axios';
import axiosRetry from 'axios-retry';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const CLICKUP_BASE_URL = 'https://api.clickup.com/api/v2';

export interface ClickUpTask {
  id: string;
  name: string;
  status: { status: string };
  url: string;
}

/**
 * Pure retry-decision logic, extracted so it's unit-testable without a live
 * ClickUp API or network mocking. Retries transient failures (429 rate limits,
 * 5xx, network errors); never retries 4xx auth/validation errors.
 */
export function isRetryableClickUpStatus(status: number | undefined, isNetworkError: boolean): boolean {
  if (isNetworkError) return true;
  if (status === undefined) return false;
  return status === 429 || status >= 500;
}

/** Honors ClickUp's Retry-After header on 429s; otherwise exponential backoff with a floor. */
export function computeRetryDelayMs(retryCount: number, retryAfterHeader: string | undefined): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (!Number.isNaN(seconds) && seconds >= 0) return seconds * 1000;
  }
  const base = 1000;
  return base * 2 ** (retryCount - 1);
}

function createHttpClient(): AxiosInstance {
  const client = axios.create({
    baseURL: CLICKUP_BASE_URL,
    headers: {
      Authorization: env.CLICKUP_API_TOKEN,
      'Content-Type': 'application/json',
    },
    timeout: 15_000,
  });

  axiosRetry(client, {
    retries: 5,
    retryDelay: (retryCount, error) => computeRetryDelayMs(retryCount, error.response?.headers?.['retry-after']),
    retryCondition: (error) =>
      isRetryableClickUpStatus(error.response?.status, axiosRetry.isNetworkOrIdempotentRequestError(error)),
    onRetry: (retryCount, error, requestConfig) => {
      logger.warn(
        { retryCount, status: error.response?.status, url: requestConfig.url, method: requestConfig.method },
        'Retrying ClickUp API request',
      );
    },
  });

  return client;
}

export const clickupHttp = createHttpClient();

export function isClickUpNotFound(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 404;
}
