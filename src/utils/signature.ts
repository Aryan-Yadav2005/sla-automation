import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies an HMAC-SHA256 webhook signature over the raw request body.
 * Returns false (never throws) on any malformed input so callers can treat
 * this as a simple boolean gate.
 */
export function verifyHmacSignature(secret: string, rawBody: string, signatureHeader: string | undefined): boolean {
  if (!secret || !signatureHeader) return false;
  try {
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const provided = signatureHeader.replace(/^sha256=/, '').trim();
    const expectedBuf = Buffer.from(expected, 'hex');
    const providedBuf = Buffer.from(provided, 'hex');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  } catch {
    return false;
  }
}
