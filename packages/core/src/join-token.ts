/**
 * Join tokens bind a server-rendered component to the WebSocket connection that
 * joins it. The token is an HMAC-SHA256 of the component ID keyed with a
 * per-server secret, rendered as `data-livets-token` on the component root.
 * Only a client that received the rendered page can join (and then drive) it.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const TOKEN_CONTEXT = 'livets-join-v1:';

export function generateServerSecret(): Buffer {
  return randomBytes(32);
}

export function createJoinToken(secret: string | Buffer, componentId: string): string {
  return createHmac('sha256', secret)
    .update(TOKEN_CONTEXT + componentId)
    .digest('base64url');
}

export function verifyJoinToken(
  secret: string | Buffer,
  componentId: string,
  token: unknown
): boolean {
  if (typeof token !== 'string' || typeof componentId !== 'string') {
    return false;
  }
  const expected = Buffer.from(createJoinToken(secret, componentId), 'utf8');
  const actual = Buffer.from(token, 'utf8');
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}
