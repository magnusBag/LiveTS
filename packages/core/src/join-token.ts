/**
 * Join tokens bind a server-rendered component to the WebSocket connection that
 * joins it, and carry a signed *mount descriptor* so any server process that
 * shares the secret can re-mount the component if it does not know the id
 * (after a restart, a crash, or when the WebSocket lands on another node).
 *
 * Format (v2), rendered as `data-livets-token` on the component root:
 *
 *   base64url(JSON payload) "." base64url(HMAC-SHA256(secret, "livets-join-v2:" + payloadB64))
 *
 * payload = { v: 2, i: componentId, t: issuedAtSeconds, r?: routeKey, p?: props,
 *             s?: sessionStoreKey, u?: userStoreKey }
 *
 * `s` and `u` are the component's store scope keys (HMACs of the session id
 * and user id, never the ids themselves; see store.ts), so a recovered
 * component finds the same session and user stores.
 *
 * The descriptor is signed, not encrypted: the browser can read the props
 * (they came from the page's query string). Tokens without `r` only allow
 * joining a live component, never a re-mount.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { ComponentProps } from './types';
import { defaultErrorReporter, type ErrorReporter } from './errors';

const TOKEN_CONTEXT = 'livets-join-v2:';
const TOKEN_VERSION = 2;

/** Max size of the JSON descriptor; larger ones are issued without `r`/`p`. */
export const MAX_DESCRIPTOR_BYTES = 2048;
/** Tokens longer than this are rejected before any crypto work. */
export const MAX_JOIN_TOKEN_LENGTH = 4096;

export interface MountDescriptor {
  /** Component id (always present). */
  componentId: string;
  /** Registered route / class key used to re-mount; absent = join-only token. */
  route?: string;
  /** Props the component was mounted with. */
  props?: ComponentProps;
  /** Issue time, ms since epoch (second precision). */
  issuedAt: number;
  /** Session store scope key (derived, see store.ts). */
  session?: string;
  /** User store scope key (derived, see store.ts). */
  user?: string;
}

/** Route, props and store scope keys a token needs to re-mount its component. */
export interface MountInfo {
  route: string;
  props?: ComponentProps;
  session?: string;
  user?: string;
}

export function generateServerSecret(): Buffer {
  return randomBytes(32);
}

function mac(secret: string | Buffer, payloadB64: string): string {
  return createHmac('sha256', secret)
    .update(TOKEN_CONTEXT + payloadB64)
    .digest('base64url');
}

/**
 * Creates a join token for `componentId`. With `mount` (route + props) the token
 * also lets any node holding the secret re-mount the component. If the
 * descriptor would exceed MAX_DESCRIPTOR_BYTES it is dropped (join-only token).
 */
export function createJoinToken(
  secret: string | Buffer,
  componentId: string,
  mount?: MountInfo & { reporter?: ErrorReporter },
  now: number = Date.now()
): string {
  const base = { v: TOKEN_VERSION, i: componentId, t: Math.floor(now / 1000) };
  let json = JSON.stringify(base);
  if (mount) {
    let withMount: string | undefined;
    try {
      withMount = JSON.stringify({
        ...base,
        r: mount.route,
        p: mount.props ?? {},
        ...(mount.session !== undefined ? { s: mount.session } : {}),
        ...(mount.user !== undefined ? { u: mount.user } : {})
      });
    } catch {
      withMount = undefined; // props not JSON-serializable
    }
    if (withMount !== undefined && Buffer.byteLength(withMount) <= MAX_DESCRIPTOR_BYTES) {
      json = withMount;
    } else {
      (mount.reporter ?? defaultErrorReporter).report({
        code: 'LTS0212',
        message:
          `The mount descriptor for route ${mount.route} is not JSON-serializable or larger than ` +
          `${MAX_DESCRIPTOR_BYTES} bytes; component ${componentId} cannot be recovered after a restart.`,
        route: mount.route,
        componentId
      });
    }
  }
  const payloadB64 = Buffer.from(json, 'utf8').toString('base64url');
  return `${payloadB64}.${mac(secret, payloadB64)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Verifies a token's signature (constant-time) and decodes its descriptor.
 * Returns null for anything forged, malformed, oversized or of another version.
 */
export function decodeJoinToken(secret: string | Buffer, token: unknown): MountDescriptor | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_JOIN_TOKEN_LENGTH) {
    return null;
  }
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, dot);
  const expected = Buffer.from(mac(secret, payloadB64), 'utf8');
  const actual = Buffer.from(token.slice(dot + 1), 'utf8');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (
    !isPlainObject(payload) ||
    payload.v !== TOKEN_VERSION ||
    typeof payload.i !== 'string' ||
    payload.i === '' ||
    typeof payload.t !== 'number' ||
    !Number.isFinite(payload.t)
  ) {
    return null;
  }
  const descriptor: MountDescriptor = { componentId: payload.i, issuedAt: payload.t * 1000 };
  if (payload.r !== undefined) {
    if (typeof payload.r !== 'string' || !isPlainObject(payload.p)) return null;
    descriptor.route = payload.r;
    descriptor.props = payload.p as ComponentProps;
    if (payload.s !== undefined) {
      if (typeof payload.s !== 'string') return null;
      descriptor.session = payload.s;
    }
    if (payload.u !== undefined) {
      if (typeof payload.u !== 'string') return null;
      descriptor.user = payload.u;
    }
  }
  return descriptor;
}

/** True if `token` is a valid token (any descriptor) for `componentId`. */
export function verifyJoinToken(
  secret: string | Buffer,
  componentId: string,
  token: unknown
): boolean {
  if (typeof componentId !== 'string') return false;
  const descriptor = decodeJoinToken(secret, token);
  return descriptor !== null && descriptor.componentId === componentId;
}
