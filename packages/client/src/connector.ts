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
 * Patch targets are data-ts-sel values; "" targets the component root
 * [data-livets-id=componentId].
 */

type PatchHandler = (element: Element, args: unknown[]) => void;

const str = (value: unknown): string => (value == null ? '' : String(value));

/** Patch op → handler. Add new ops here. */
const PATCH_OPS: Record<string, PatchHandler> = {
  // set text
  t: (el, [text]) => {
    el.textContent = str(text);
  },
  // set attribute
  a: (el, [attr, value]) => {
    el.setAttribute(str(attr), str(value));
  },
  // remove attribute
  r: (el, [attr]) => {
    el.removeAttribute(str(attr));
  },
  // set innerHTML
  h: (el, [html]) => {
    el.innerHTML = str(html);
  },
  // replace element
  e: (el, [html]) => {
    el.outerHTML = str(html);
  },
  // insert adjacent HTML (position: beforebegin | afterbegin | beforeend | afterend)
  i: (el, [position, html]) => {
    el.insertAdjacentHTML(str(position) as InsertPosition, str(html));
  },
  // remove element
  d: el => {
    el.remove();
  }
};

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
        this.applyPatches(str(frame[1]), Array.isArray(frame[2]) ? frame[2] : []);
        break;
      case 'r':
        window.location.reload();
        break;
      default:
        console.warn('LiveTS: unknown server frame', frame[0]);
    }
  }

  private applyPatches(componentId: string, patches: unknown[]): void {
    for (const patch of patches) {
      if (!Array.isArray(patch)) continue;
      const [op, target, ...args] = patch;
      const handler = PATCH_OPS[str(op)];
      if (!handler) {
        console.warn('LiveTS: unknown patch op', op);
        continue;
      }
      const element = this.findTarget(componentId, str(target));
      if (!element) {
        console.warn('LiveTS: patch target not found', target);
        continue;
      }
      try {
        handler(element, args);
      } catch (error) {
        console.error('Failed to apply patch:', patch, error);
      }
    }
  }

  private findTarget(componentId: string, target: string): Element | null {
    const selector =
      target === ''
        ? `[data-livets-id="${CSS.escape(componentId)}"]`
        : `[data-ts-sel="${CSS.escape(target)}"]`;
    return document.querySelector(selector);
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
