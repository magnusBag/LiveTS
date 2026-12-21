/**
 * LiveTS WebSocket wire protocol v2.
 *
 * Every frame is a JSON array, always encoded/decoded with real JSON.
 *
 * Client → server:
 *   ["e", componentId, eventName, value, checked, tagName, ref?]   event
 *   ["j", componentId, joinToken]                                  join
 *   ["p"]                                                          ping
 *
 * Server → client:
 *   ["p", componentId, [patch, ...], ref?]   patches; patch = [op, target, ...args]
 *   ["a", componentId, ref]                  ack of an event that produced no patch
 *   ["r"]                                    reload the page (unknown component)
 *
 * Event refs (loading states): a client may append an integer `ref` to an
 * event frame. The server acknowledges every ref exactly once after the event
 * has been processed (also when the handler threw or the event was rejected):
 * as the 4th element of the patch frame it caused, or with an "a" frame.
 * Patch frames the server pushes on its own carry no ref.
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
      /** Optional client event ref, acknowledged after processing. */
      ref?: number;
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

function refField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Field 'ref' must be a non-negative safe integer");
  }
  return value;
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
  if (kind === 'e' && (parts.length === 6 || parts.length === 7)) {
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
    if (parts.length === 7) {
      frame.ref = refField(parts[6]);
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

/** Server→client frame telling the browser to reload the page. */
export const RELOAD_FRAME = JSON.stringify(['r']);
