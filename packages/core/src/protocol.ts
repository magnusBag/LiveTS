/**
 * LiveTS WebSocket wire protocol v2.
 *
 * Every frame is a JSON array, always encoded/decoded with real JSON.
 *
 * Client → server:
 *   ["e", componentId, eventName, value, checked, tagName]   event
 *   ["j", componentId, joinToken]                            join
 *   ["p"]                                                    ping
 *
 * Server → client:
 *   ["p", componentId, [patch, ...]]   patches; patch = [op, target, ...args]
 *   ["r"]                              reload the page (unknown component that
 *                                      could not be recovered)
 *   ["d", reconnectWindowMs]           server is draining (deploy/restart):
 *                                      reconnect within the window, no reload
 *
 * Patch target is a path of element-child indices from the component root
 * element [data-livets-id=componentId], e.g. "0.3.1"; "" is the root itself.
 * Ops and their argument shapes are documented in rust-core/src/differ.rs.
 *
 * The Rust engine (parser.rs / types.rs) implements the same contract; the
 * decoded shape below matches what `LiveTsEngine.parseClientFrame` returns.
 */

export type ClientFrame =
  | {
      kind: 'e';
      componentId: string;
      eventName: string;
      value: string;
      checked: boolean;
      tagName: string;
    }
  | { kind: 'j'; componentId: string; token: string }
  | { kind: 'p' };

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
  if (kind === 'e' && parts.length === 6) {
    if (typeof parts[4] !== 'boolean') {
      throw new Error("Field 'checked' must be a boolean");
    }
    return {
      kind: 'e',
      componentId: nonEmptyString(parts[1], 'componentId'),
      eventName: nonEmptyString(parts[2], 'eventName'),
      value: stringField(parts[3], 'value'),
      checked: parts[4],
      tagName: stringField(parts[5], 'tagName')
    };
  }
  if (kind === 'j' && parts.length === 3) {
    return {
      kind: 'j',
      componentId: nonEmptyString(parts[1], 'componentId'),
      token: stringField(parts[2], 'token')
    };
  }
  throw new Error(`Unknown frame kind '${kind}' with ${parts.length} elements`);
}

/** Encodes a server→client patch frame. */
export function encodePatchFrame(componentId: string, patches: WirePatch[]): string {
  return JSON.stringify(['p', componentId, patches]);
}

/** Server→client frame telling the browser to reload the page. */
export const RELOAD_FRAME = JSON.stringify(['r']);

/**
 * Server→client drain frame: the server is shutting down or restarting. The
 * client reconnects after a random delay within `reconnectWindowMs` and
 * re-joins; components are then recovered from their signed tokens.
 */
export function encodeDrainFrame(reconnectWindowMs: number): string {
  return JSON.stringify(['d', Math.max(0, Math.floor(reconnectWindowMs))]);
}
