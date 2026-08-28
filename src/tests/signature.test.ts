import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyHmacSignature } from '../utils/signature.js';

describe('verifyHmacSignature', () => {
  const secret = 'super-secret';
  const body = JSON.stringify({ hello: 'world' });
  const validSig = createHmac('sha256', secret).update(body).digest('hex');

  it('accepts a valid signature', () => {
    expect(verifyHmacSignature(secret, body, validSig)).toBe(true);
  });

  it('accepts a valid signature with sha256= prefix', () => {
    expect(verifyHmacSignature(secret, body, `sha256=${validSig}`)).toBe(true);
  });

  it('rejects a tampered body', () => {
    expect(verifyHmacSignature(secret, JSON.stringify({ hello: 'tampered' }), validSig)).toBe(false);
  });

  it('rejects a wrong secret', () => {
    expect(verifyHmacSignature('wrong-secret', body, validSig)).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(verifyHmacSignature(secret, body, undefined)).toBe(false);
  });

  it('rejects when secret is empty', () => {
    expect(verifyHmacSignature('', body, validSig)).toBe(false);
  });
});
