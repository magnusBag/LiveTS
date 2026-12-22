/**
 * LiveTS WebSocket wire protocol v2.
 *
 * Every frame is a JSON array, always encoded/decoded with real JSON.
 *
 * Client → server:
 *   ["e", componentId, eventName, value, checked, tagName, ref?, meta?]   event
 *   ["j", componentId, joinToken]                                  join
 *   ["h", componentId, eventName, payload]                         hook event (payload: any JSON)
 *   ["p"]                                                          ping
 *   ["l", componentId]                                             leave (navigated away)
 *
 * Server → client:
 *   ["p", componentId, [patch, ...], ref?]   patches; patch = [op, target, ...args]
 *   ["a", componentId, ref]                  ack of an event that produced no patch
 *   ["h", componentId, eventName, payload]   push to the component's client hooks
 *   ["n", {to, kind, replace?}]              navigate: kind "live" (no reload) or "full"
 *   ["r"]                                    reload the page (unknown component that
 *                                            could not be recovered)
 *   ["d", reconnectWindowMs, retryMs?]       server is draining (deploy/restart):
 *                                            reconnect within the window, no reload;
 *                                            with retryMs (dev restarts), keep retrying
 *                                            at that fixed interval instead of backing off
 *   ["dv", {type: "css"} | {type: "note", message}]
 *                                            dev mode only: reload stylesheets, or log a
 *                                            note in the browser console
 *   ["t", {scope, retryAfterMs, componentId?, event?, ref?, join?}]
 *                                            rate limited: a frame was dropped. The
 *                                            event (if any) is acked separately; a
 *                                            dropped join (join: true) should be retried
 *                                            after retryAfterMs
 *   ["x", DevError]                          development only (`dev: true`): an error
 *                                            to show in the browser's error overlay
 *
 * Event refs (loading states): a client may append an integer `ref` to an
 * event frame. The server acknowledges every ref exactly once after the event
 * has been processed (also when the handler threw or the event was rejected):
 * as the 4th element of the patch frame it caused, or with an "a" frame.
 * Patch frames the server pushes on its own carry no ref.
 *
 * Event meta: an event frame may carry an 8th element (only after a ref)
 * with event details, an object `{key, ctrlKey?, shiftKey?, altKey?,
 * metaKey?}`. Clients send it for keyboard events only, so frames for other
 * events stay readable by older servers. Missing modifiers decode as false,
 * unknown fields are ignored (room for more details later).
 *
 * Patch target is a path of element-child indices from the component root
 * element [data-livets-id=componentId], e.g. "0.3.1"; "" is the root itself.
 * Ops and their argument shapes are documented in rust-core/src/differ.rs.
 *
 * The Rust engine (parser.rs / types.rs) implements the same contract; the
 * decoded shape below matches what `LiveTsEngine.parseClientFrame` returns.
 */

/** Details of a keyboard event, the optional 8th element of an event frame. */
export interface EventMeta {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export type ClientFrame =
  | {
      kind: 'e';
      componentId: string;
      eventName: string;
      value: string;
      checked: boolean;
      tagName: string;
      /** Optional client event ref, acknowledged after processing. */
      ref?: number;
      /** Optional event details (keyboard events). */
      meta?: EventMeta;
    }
  | { kind: 'j'; componentId: string; token: string }
  | { kind: 'h'; componentId: string; eventName: string; payload: unknown }
  | { kind: 'p' }
  | { kind: 'l'; componentId: string };

export type WirePatch = [op: string, target: string, ...args: string[]];

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Field '${name}' must be a non-empty string`);
  }
  return value;
}

function stringField(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Field '${name}' must be a string`);
  }
  return value;
}

function refField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Field 'ref' must be a non-negative safe integer");
  }
  return value;
}

function metaField(value: unknown): EventMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error("Field 'meta' must be an object");
  }
  const obj = value as Record<string, unknown>;
  const flag = (name: string): boolean => {
    const v = obj[name];
    if (v === undefined) return false;
    if (typeof v !== 'boolean') throw new Error(`Field 'meta.${name}' must be a boolean`);
    return v;
  };
  if (typeof obj.key !== 'string') throw new Error("Field 'meta.key' must be a string");
  return {
    key: obj.key,
    ctrlKey: flag('ctrlKey'),
    shiftKey: flag('shiftKey'),
    altKey: flag('altKey'),
    metaKey: flag('metaKey')
  };
}

/** True if `value` is a valid event ref (non-negative safe integer). */
export function isEventRef(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Decodes a raw client→server frame. Throws on anything malformed. */
export function parseClientFrame(raw: string): ClientFrame {
  const parts: unknown = JSON.parse(raw);
  if (!Array.isArray(parts) || typeof parts[0] !== 'string') {
    throw new Error('Frame must be a JSON array starting with its kind');
  }

  const kind = parts[0];
  if (kind === 'p' && parts.length === 1) {
    return { kind: 'p' };
  }
  if (kind === 'e' && parts.length >= 6 && parts.length <= 8) {
    if (typeof parts[4] !== 'boolean') {
      throw new Error("Field 'checked' must be a boolean");
    }
    const frame: ClientFrame = {
      kind: 'e',
      componentId: nonEmptyString(parts[1], 'componentId'),
      eventName: nonEmptyString(parts[2], 'eventName'),
      value: stringField(parts[3], 'value'),
      checked: parts[4],
      tagName: stringField(parts[5], 'tagName')
    };
    if (parts.length >= 7) {
      frame.ref = refField(parts[6]);
    }
    if (parts.length === 8) {
      frame.meta = metaField(parts[7]);
    }
    return frame;
  }
  if (kind === 'j' && parts.length === 3) {
    return {
      kind: 'j',
      componentId: nonEmptyString(parts[1], 'componentId'),
      token: stringField(parts[2], 'token')
    };
  }
  if (kind === 'h' && parts.length === 4) {
    return {
      kind: 'h',
      componentId: nonEmptyString(parts[1], 'componentId'),
      eventName: nonEmptyString(parts[2], 'eventName'),
      payload: parts[3]
    };
  }
  if (kind === 'l' && parts.length === 2) {
    return { kind: 'l', componentId: nonEmptyString(parts[1], 'componentId') };
  }
  throw new Error(`Unknown frame kind '${kind}' with ${parts.length} elements`);
}

/** Encodes a server→client patch frame, optionally acknowledging an event ref. */
export function encodePatchFrame(componentId: string, patches: WirePatch[], ref?: number): string {
  return JSON.stringify(
    ref === undefined ? ['p', componentId, patches] : ['p', componentId, patches, ref]
  );
}

/** Encodes a server→client ack for an event that produced no patch. */
export function encodeAckFrame(componentId: string, ref: number): string {
  return JSON.stringify(['a', componentId, ref]);
}

/**
 * Appends an event ref to an already-encoded patch frame
 * (`["p",id,[...]]` → `["p",id,[...],ref]`) without re-parsing it.
 */
export function withPatchRef(patchFrame: string, ref: number): string {
  const end = patchFrame.lastIndexOf(']');
  if (end < 0 || !isEventRef(ref)) {
    throw new Error('withPatchRef: not an encoded frame or invalid ref');
  }
  return `${patchFrame.slice(0, end)},${ref}]`;
}

/**
 * Encodes a server→client hook push: `["h", componentId, eventName, payload]`.
 * `undefined` payloads are sent as `null`.
 */
export function encodeHookFrame(componentId: string, eventName: string, payload: unknown): string {
  return JSON.stringify(['h', componentId, eventName, payload === undefined ? null : payload]);
}

/** What a `["t", info]` (rate limited) frame says. */
export interface RateLimitNotice {
  /** Which limit: `connection` (broker), `event` (handler), `join` or `upload`. */
  scope: 'connection' | 'event' | 'join' | 'upload';
  retryAfterMs: number;
  componentId?: string;
  /** Handler name, for `event`. */
  event?: string;
  /** Ref of the dropped event (it is also acked with an "a" frame). */
  ref?: number;
  /** The dropped frame was a join: re-join after retryAfterMs. */
  join?: boolean;
}

/** Encodes a server→client rate-limit notice: `["t", info]`. */
export function encodeRateLimitFrame(notice: RateLimitNotice): string {
  return JSON.stringify([
    't',
    { ...notice, retryAfterMs: Math.max(0, Math.ceil(notice.retryAfterMs)) }
  ]);
}

/** Server→client frame telling the browser to reload the page. */
export const RELOAD_FRAME = JSON.stringify(['r']);

// ===== Navigation =====

/** How the browser should follow a server-requested navigation. */
export interface NavigateFrame {
  /** Target URL. For `live` a same-origin path ("/x?y#z"). */
  to: string;
  /** `live`: swap in the new view over the open socket; `full`: normal page load. */
  kind: 'live' | 'full';
  /** Replace the current history entry instead of pushing one. */
  replace?: boolean;
}

/** Encodes a server→client navigation frame: `["n", {to, kind, replace?}]`. */
export function encodeNavigateFrame(nav: NavigateFrame): string {
  const body: NavigateFrame = { to: nav.to, kind: nav.kind };
  if (nav.replace) body.replace = true;
  return JSON.stringify(['n', body]);
}

/**
 * Server→client drain frame: the server is shutting down or restarting. The
 * client reconnects after a random delay within `reconnectWindowMs` and
 * re-joins; components are then recovered from their signed tokens.
 */
export function encodeDrainFrame(reconnectWindowMs: number, retryMs?: number): string {
  const frame: unknown[] = ['d', Math.max(0, Math.floor(reconnectWindowMs))];
  if (retryMs !== undefined && retryMs > 0) frame.push(Math.floor(retryMs));
  return JSON.stringify(frame);
}

// ===== Dev mode =====

/** Dev-only server→client message (see docs/design/dev-reload.md). */
export type DevFrame = { type: 'css' } | { type: 'note'; message: string };

/** Encodes a dev-only frame: `["dv", {type: "css"}]` or `["dv", {type: "note", message}]`. */
export function encodeDevFrame(frame: DevFrame): string {
  return JSON.stringify(['dv', frame]);
}

// ===== Development errors =====

/** What failed, for a development error frame. */
export type DevErrorKind = 'handler' | 'render' | 'event-not-allowed' | 'upload';

/**
 * Body of a server→client development error frame. Only ever sent when the
 * server runs with `dev: true`; production servers never send message or stack.
 * The coded fields match a line of the JSONL error log (see errors.ts).
 */
export interface DevError {
  kind: DevErrorKind;
  componentId: string;
  /** Component class name. */
  component: string;
  /** Event (or upload) name, when the error happened while handling one. */
  event?: string;
  /** What happened, naming the component and event. */
  message: string;
  /** Server-side stack trace. */
  stack?: string;
  /** Error code, e.g. `LTS0001`; its section in the docs is `docs`. */
  code?: string;
  title?: string;
  /** How to fix it. */
  fix?: string;
  docs?: string;
  /** Where it happened in user code (`path:line:column`), when known. */
  file?: string;
  /** The valid choices (e.g. allowlisted handlers) and what they are. */
  options?: string[];
  optionsLabel?: string;
  didYouMean?: string;
}

const DEV_ERROR_OPTIONAL = [
  'event',
  'stack',
  'code',
  'title',
  'fix',
  'docs',
  'file',
  'options',
  'optionsLabel',
  'didYouMean'
] as const;

/** Encodes a server→client development error frame: `["x", DevError]`. */
export function encodeDevErrorFrame(error: DevError): string {
  const body: Record<string, unknown> = {
    kind: error.kind,
    componentId: error.componentId,
    component: error.component,
    message: error.message
  };
  for (const key of DEV_ERROR_OPTIONAL) {
    if (error[key] !== undefined) body[key] = error[key];
  }
  return JSON.stringify(['x', body]);
}
