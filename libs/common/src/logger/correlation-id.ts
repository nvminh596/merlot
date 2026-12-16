import { randomUUID } from 'node:crypto';

export const CORRELATION_ID_HEADER = 'x-correlation-id';

// Header is client-controlled: only accept a short safe token, otherwise mint a new one.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveCorrelationId(incoming: unknown): string {
  return typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : randomUUID();
}
