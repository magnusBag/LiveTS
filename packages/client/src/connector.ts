/**
 * LiveTS Client Connector - minimal browser runtime for LiveTS applications
 *
 * Speaks wire protocol v2: every WebSocket frame is a JSON array.
 *   client → server: ["e", componentId, eventName, value, checked, tagName]
 *                    ["j", componentId, joinToken]
 *                    ["p"]
 *   server → client: ["p", componentId, [[op, target, ...args], ...]]
 *                    ["r"]  (reload the page)
 *
 * Patch targets are element-child index paths from the component root
 * ([data-livets-id=componentId]); "" is the root itself. See below.
 */

const str = (value: unknown): string => (value == null ? '' : String(value));

// ===== DOM patching (protocol v2) =====
//
// A patch is `[op, target, ...args]`. `target` is a path of element-child
// indices from the component root (the `[data-livets-id]` element): "" is the
// root, "2.0" is root.children[2].children[0]. Only element children count,
// so text and comment nodes never shift a path. Patches must be applied in
// the order received; the server emits them so every path is valid at the
// moment it is applied (see packages/rust-core/src/differ.rs).
//
//   ["t", target, text]          set textContent
//   ["a", target, attr, value]   set attribute
//   ["r", target, attr]          remove attribute
//   ["h", target, html]          set innerHTML
//   ["e", target, html]          replace element (outerHTML)
//   ["i", parent, index, html]   insert html so it becomes child `index`
//   ["x", target]                remove element
//   ["m", parent, from, to]      move child `from` so it ends up at index `to`

export type PatchHandler = (root: Element, target: Element, args: any[]) => void;

function isFormField(
  el: Element
): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Keeps a form field's live `.value` in step with a server-side change.
 * `previous` is what the server rendered last time. A focused field whose
 * value differs from that has been edited by the user since, so the user's
 * text is newer than the server's and is left alone.
 */
function syncValue(el: Element, next: string, previous: string): void {
  if (!isFormField(el) || el.value === next) return;
  if (el.ownerDocument.activeElement === el && el.value !== previous) return;
  el.value = next;
}

function syncProperty(
  el: Element,
  attr: string,
  value: string | null,
  previous: string | null
): void {
  if (attr === 'value') {
    syncValue(el, value ?? '', previous ?? '');
  } else if (attr === 'checked' && el.tagName === 'INPUT') {
    (el as HTMLInputElement).checked = value !== null;
  } else if (attr === 'selected' && el.tagName === 'OPTION') {
    (el as HTMLOptionElement).selected = value !== null;
  }
}

export const PATCH_OPS: Record<string, PatchHandler> = {
  t: (_root, el, [text]) => {
    const previous = el.textContent ?? '';
    el.textContent = text ?? '';
    if (el.tagName === 'TEXTAREA') syncValue(el, text ?? '', previous);
  },
  a: (_root, el, [attr, value]) => {
    const previous = el.getAttribute(attr);
    el.setAttribute(attr, value ?? '');
    syncProperty(el, attr, value ?? '', previous);
  },
  r: (_root, el, [attr]) => {
    const previous = el.getAttribute(attr);
    el.removeAttribute(attr);
    syncProperty(el, attr, null, previous);
  },
  h: (_root, el, [html]) => {
    el.innerHTML = html ?? '';
  },
  e: (_root, el, [html]) => {
    el.outerHTML = html ?? '';
  },
  i: (_root, parent, [index, html]) => {
    const ref = parent.children[index];
    if (ref) ref.insertAdjacentHTML('beforebegin', html);
    else parent.insertAdjacentHTML('beforeend', html);
  },
  x: (_root, el) => {
    el.remove();
  },
  m: (_root, parent, [from, to]) => {
    const child = parent.children[from];
    if (!child) throw new Error(`no child at index ${from}`);
    child.remove();
    parent.insertBefore(child, parent.children[to] ?? null);
  }
};

/** Resolves a patch target path ("" or "0.3.1") against the component root. */
export function resolveTarget(root: Element, target: string): Element | null {
  if (!target) return root;
  let el: Element | undefined = root;
  for (const part of target.split('.')) {
    el = el.children[Number(part)];
    if (!el) return null;
  }
  return el;
}

/** Finds a component root by full id, or by the short id prefix the server may send. */
function findComponentRoot(componentId: string): Element | null {
  const id = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(componentId) : componentId;
  return (
    document.querySelector(`[data-livets-id="${id}"]`) ??
    document.querySelector(`[data-livets-id^="${id}"]`)
  );
}

/** Applies protocol v2 patches, in order, to one component. */
export function applyPatches(componentId: string, patches: any[][]): void {
  let root = findComponentRoot(componentId);
  for (const patch of patches) {
    // A root-level "e" swaps the root element out; find the new one.
    if (!root || !root.isConnected) root = findComponentRoot(componentId);
    if (!root) {
      console.warn(`LiveTS: component ${componentId} not found, dropping patches`);
      return;
    }
    const [op, target, ...args] = patch;
    const handler = PATCH_OPS[op];
    const el = resolveTarget(root, target ?? '');
    if (!handler || !el) {
      console.warn('LiveTS: cannot apply patch', patch);
      continue;
    }
    try {
      handler(root, el, args);
    } catch (error) {
      console.error('LiveTS: failed to apply patch', patch, error);
    }
  }
}

/** Events handled via event delegation. */
const DELEGATED_EVENTS = ['click', 'input', 'change', 'submit'];

/** Matches ts-on:<type> with optional modifiers, e.g. ts-on:click.prevent.stop */
const EVENT_ATTR = /^ts-on:([a-z]+)((?:\.[a-z]+)*)$/;

interface Binding {
  attrName: string;
  handler: string;
  modifiers: Set<string>;
}

const MAX_RECONNECT_DELAY = 30000;
const BASE_RECONNECT_DELAY = 500;

class LiveTSConnector {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private pingInterval: number | null = null;

  constructor() {
    this.connect();
    this.setupEventDelegation();
  }

  // ----- Connection -----

  private connect(): void {
    try {
      this.ws = new WebSocket(this.getWebSocketUrl());
      this.ws.onopen = () => this.onOpen();
      this.ws.onmessage = event => this.onMessage(event);
      this.ws.onclose = () => this.onClose();
      this.ws.onerror = error => console.error('WebSocket error:', error);
    } catch (error) {
      console.error('Failed to create WebSocket connection:', error);
      this.scheduleReconnect();
    }
  }

  private onOpen(): void {
    console.log('🔗 LiveTS connected');
    this.reconnectAttempts = 0;
    this.joinAll();
    this.startPing();
  }

  private onClose(): void {
    console.log('🔌 LiveTS disconnected');
    this.stopPing();
    this.scheduleReconnect();
  }

  /** Exponential backoff with full jitter, unlimited attempts, capped. */
  private scheduleReconnect(): void {
    const cap = Math.min(MAX_RECONNECT_DELAY, BASE_RECONNECT_DELAY * 2 ** this.reconnectAttempts);
    this.reconnectAttempts++;
    const delay = cap / 2 + Math.random() * (cap / 2);
    setTimeout(() => this.connect(), delay);
  }

  /** (Re-)join every component on the page; done on every (re)connect. */
  private joinAll(): void {
    document.querySelectorAll<HTMLElement>('[data-livets-id]').forEach(el => {
      const id = el.dataset.livetsId;
      if (id) this.send(['j', id, el.getAttribute('data-livets-token') ?? '']);
    });
  }

  private send(frame: unknown[]): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingInterval = window.setInterval(() => this.send(['p']), 30000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  // ----- Incoming -----

  private onMessage(event: MessageEvent): void {
    let frame: unknown;
    try {
      frame = JSON.parse(event.data);
    } catch (error) {
      console.error('Failed to parse message:', error);
      return;
    }
    if (!Array.isArray(frame)) return;

    switch (frame[0]) {
      case 'p':
        applyPatches(str(frame[1]), Array.isArray(frame[2]) ? frame[2] : []);
        break;
      case 'r':
        window.location.reload();
        break;
      default:
        console.warn('LiveTS: unknown server frame', frame[0]);
    }
  }

  // ----- Outgoing events -----

  private setupEventDelegation(): void {
    for (const type of DELEGATED_EVENTS) {
      document.addEventListener(type, e => this.handleEvent(e));
    }
  }

  /** Finds the closest element (from the event target up) bound to this event type. */
  private findBinding(start: Element | null, type: string): [Element, Binding] | null {
    for (let el = start; el; el = el.parentElement) {
      for (const attr of Array.from(el.attributes)) {
        const match = EVENT_ATTR.exec(attr.name);
        if (match && match[1] === type) {
          return [
            el,
            {
              attrName: attr.name,
              handler: attr.value,
              modifiers: new Set(match[2]!.split('.').filter(Boolean))
            }
          ];
        }
      }
    }
    return null;
  }

  private handleEvent(event: Event): void {
    const found = this.findBinding(event.target as Element | null, event.type);
    if (!found) return;
    const [element, binding] = found;

    const componentElement = element.closest<HTMLElement>('[data-livets-id]');
    const componentId = componentElement?.dataset.livetsId;
    if (!binding.handler || !componentId) return;

    if (event.type === 'submit' || binding.modifiers.has('prevent')) event.preventDefault();
    if (binding.modifiers.has('stop')) event.stopPropagation();
    if (binding.modifiers.has('once')) element.removeAttribute(binding.attrName);

    const input = element as HTMLInputElement;
    this.send([
      'e',
      componentId,
      binding.handler,
      typeof input.value === 'string' ? input.value : '',
      input.checked === true,
      element.tagName.toLowerCase()
    ]);
  }

  private getWebSocketUrl(): string {
    // Allow server to inject custom WS URL
    const override = (window as any).LIVETS_WS_URL as string | undefined;
    if (override) return override;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }
}

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => new LiveTSConnector());
} else {
  new LiveTSConnector();
}

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
  module.exports = LiveTSConnector;
}
if (typeof window !== 'undefined') {
  (window as any).LiveTSConnector = LiveTSConnector;
}
