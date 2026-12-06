import crypto from 'node:crypto';
import { config } from './config';

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function signHmac(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmac(payload: string, signature: string, secret: string): boolean {
  const expected = signHmac(payload, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface QrPayload {
  admitCardId: string;
  candidateId: string;
  cardVersion: number;
  shiftId: string;
  centreId: string;
}

export function signQrToken(payload: QrPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signHmac(body, config.qrHmacSecret);
  return `${body}.${sig}`;
}

export function verifyQrToken(token: string): QrPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!verifyHmac(body, sig, config.qrHmacSecret)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as QrPayload;
  } catch {
    return null;
  }
}

export function signDepartmentWebhook(
  bodyJson: string,
  timestamp: string,
  eventId: string,
  secret: string
): string {
  const signingInput = `${timestamp}.${eventId}.${bodyJson}`;
  return signHmac(signingInput, secret);
}

export function verifyDepartmentWebhook(
  bodyJson: string,
  timestamp: string,
  eventId: string,
  signature: string,
  secret: string
): boolean {
  const signingInput = `${timestamp}.${eventId}.${bodyJson}`;
  return verifyHmac(signingInput, signature, secret);
}

