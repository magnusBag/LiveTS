/**
 * LiveTS Client Connector - minimal browser runtime for LiveTS applications
 *
 * Speaks wire protocol v2: every WebSocket frame is a JSON array.
 *   client → server: ["e", componentId, eventName, value, checked, tagName]
 *                    ["j", componentId, joinToken]
 *                    ["h", componentId, eventName, payload]  (hook pushEvent)
 *                    ["p"]
 *   server → client: ["p", componentId, [[op, target, ...args], ...]]
 *                    ["h", componentId, eventName, payload]  (push to hooks)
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
  const touchedHooks = new Set<Element>();
  for (const patch of patches) {
    // A root-level "e" swaps the root element out; find the new one.
    if (!root || !root.isConnected) root = findComponentRoot(componentId);
    if (!root) {
      console.warn(`LiveTS: component ${componentId} not found, dropping patches`);
      break;
    }
    const [op, target, ...args] = patch;
    const handler = PATCH_OPS[op];
    const el = resolveTarget(root, target ?? '');
    if (!handler || !el) {
      console.warn('LiveTS: cannot apply patch', patch);
      continue;
    }
    if (isInsideIgnoreRegion(root, el, op)) continue;
    collectTouchedHooks(root, el, op, touchedHooks);
    try {
      handler(root, el, args);
    } catch (error) {
      console.error('LiveTS: failed to apply patch', patch, error);
    }
  }
  if (!root || !root.isConnected) root = findComponentRoot(componentId);
  syncHooksAfterPatches(root, touchedHooks);
}

// ===== Ignore regions (ts-update="ignore") =====
//
// The server's differ never patches the children of an element rendered with
// ts-update="ignore" (its own attributes are still patched). The client
// enforces the same rule defensively: a patch that would change anything
// inside such an element is skipped.

const UPDATE_ATTR = 'ts-update';

function isIgnoreRegion(el: Element): boolean {
  return (el.getAttribute(UPDATE_ATTR) ?? '').trim().toLowerCase() === 'ignore';
}

/** Ops that change their target's children rather than the target itself. */
const CHILD_OPS = new Set(['t', 'h', 'i', 'm']);

function isInsideIgnoreRegion(root: Element, el: Element, op: string): boolean {
  let node: Element | null = CHILD_OPS.has(op) ? el : el.parentElement;
  if (!node || !root.contains(node)) return false;
  for (; node; node = node.parentElement) {
    if (isIgnoreRegion(node)) return true;
    if (node === root) break;
  }
  return false;
}

// ===== Client hooks (JS interop) =====
//
// Register hooks on `window.LiveTS.hooks` (before or after this script loads):
//
//   window.LiveTS = window.LiveTS || {};
//   window.LiveTS.hooks = window.LiveTS.hooks || {};
//   window.LiveTS.hooks.Chart = { mounted() { ... }, updated() { ... } };
//
// and opt an element in with ts-hook="Chart" (give it a stable id or ts-key
// so the differ keeps matching it). Callbacks run with `this` set to a
// per-element object that inherits from the hook definition and has `el`,
// `componentId`, `pushEvent(name, payload)` and `handleEvent(name, cb)`.

export interface HookContext {
  /** The element carrying ts-hook. */
  readonly el: HTMLElement;
  /** Id of the LiveView component the element belongs to. */
  readonly componentId: string;
  /** Sends ["h", componentId, name, payload] to the server's `name` handler. */
  pushEvent(name: string, payload?: unknown): void;
  /** Subscribes to server pushes (`this.pushEvent(name, ...)` on the LiveView). */
  handleEvent(name: string, callback: (payload: any) => void): () => void;
  [key: string]: any;
}

export interface Hook {
  mounted?(this: HookContext): void;
  updated?(this: HookContext): void;
  destroyed?(this: HookContext): void;
  disconnected?(this: HookContext): void;
  reconnected?(this: HookContext): void;
  [key: string]: any;
}

type HookCallback = 'mounted' | 'updated' | 'destroyed' | 'disconnected' | 'reconnected';

interface HookInstance {
  name: string;
  def: Hook;
  ctx: HookContext;
  handlers: Map<string, Set<(payload: any) => void>>;
}

const HOOK_ATTR = 'ts-hook';
const HOOK_SELECTOR = `[${HOOK_ATTR}]`;

/** Max encoded size of a hook frame sent to the server (the broker caps messages at 64 KiB). */
export const MAX_HOOK_FRAME_BYTES = 60 * 1024;

const hookDefs: Record<string, Hook> = {};
const liveHooks = new Map<Element, HookInstance>();
let hooksStarted = false;
let hookTransport: (json: string) => void = () => {};
let hookScanQueued = false;

/**
 * Hook registry, exposed as `window.LiveTS.hooks`. Registering a hook after
 * page load mounts it on any matching element that is already on the page.
 */
export const hooks: Record<string, Hook> = new Proxy(hookDefs, {
  set(target, name, def) {
    (target as any)[name] = def;
    queueHookScan();
    return true;
  }
});

// Hooks registered before this script ran (`window.LiveTS.hooks` existed).
if (typeof window !== 'undefined') {
  const early = (window as any).LiveTS?.hooks;
  if (early && typeof early === 'object') Object.assign(hookDefs, early);
}

function lookupHook(name: string): Hook | undefined {
  const own = Object.prototype.hasOwnProperty.call(hookDefs, name) ? hookDefs[name] : undefined;
  // Also honour a registry object that replaced ours after load.
  const late = (window as any).LiveTS?.hooks;
  const def = own ?? (late && late !== hooks ? late[name] : undefined);
  return def && typeof def === 'object' ? def : undefined;
}

function queueHookScan(): void {
  if (!hooksStarted || hookScanQueued) return;
  hookScanQueued = true;
  queueMicrotask(() => {
    hookScanQueued = false;
    document.querySelectorAll('[data-livets-id]').forEach(root => mountHooksIn(root));
  });
}

function callHook(inst: HookInstance, callback: HookCallback): void {
  const fn = inst.def[callback];
  if (typeof fn !== 'function') return;
  try {
    fn.call(inst.ctx);
  } catch (error) {
    console.error(`LiveTS: hook ${inst.name}.${callback} threw`, error);
  }
}

function encodeHookFrame(componentId: string, name: string, payload: unknown): string | null {
  if (typeof name !== 'string' || name === '') {
    console.error('LiveTS: pushEvent needs a non-empty event name');
    return null;
  }
  let json: string;
  try {
    json = JSON.stringify(['h', componentId, name, payload === undefined ? {} : payload]);
  } catch (error) {
    console.error('LiveTS: pushEvent payload is not JSON-serializable', error);
    return null;
  }
  const bytes =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).length : json.length;
  if (bytes > MAX_HOOK_FRAME_BYTES) {
    console.error(`LiveTS: pushEvent '${name}' dropped: ${bytes} bytes > ${MAX_HOOK_FRAME_BYTES}`);
    return null;
  }
  return json;
}

function mountHook(el: Element): boolean {
  if (liveHooks.has(el)) return false;
  const name = el.getAttribute(HOOK_ATTR) ?? '';
  const def = name ? lookupHook(name) : undefined;
  // Unknown hook: mounted later, when it is registered or on the next patch.
  if (!def) return false;
  const componentId = el.closest<HTMLElement>('[data-livets-id]')?.dataset.livetsId;
  if (!componentId) return false;

  const handlers = new Map<string, Set<(payload: any) => void>>();
  const ctx = Object.create(def) as HookContext;
  Object.defineProperties(ctx, {
    el: { value: el, enumerable: true },
    componentId: { value: componentId, enumerable: true },
    pushEvent: {
      value(eventName: string, payload?: unknown) {
        const json = encodeHookFrame(componentId, eventName, payload);
        if (json !== null) hookTransport(json);
      }
    },
    handleEvent: {
      value(eventName: string, callback: (payload: any) => void) {
        let set = handlers.get(eventName);
        if (!set) handlers.set(eventName, (set = new Set()));
        set.add(callback);
        return () => set!.delete(callback);
      }
    }
  });
  const inst: HookInstance = { name, def, ctx, handlers };
  liveHooks.set(el, inst);
  callHook(inst, 'mounted');
  return true;
}

function destroyHook(el: Element): void {
  const inst = liveHooks.get(el);
  if (!inst) return;
  liveHooks.delete(el);
  callHook(inst, 'destroyed');
  inst.handlers.clear();
}

/**
 * Mounts every not-yet-mounted ts-hook element in `rootEl` (itself included).
 * Returns the elements mounted now. Safe to call repeatedly; used on page
 * load, after patches, and by code that inserts whole component roots.
 */
export function mountHooksIn(rootEl: Element): Element[] {
  const mounted: Element[] = [];
  const els = Array.from(rootEl.querySelectorAll(HOOK_SELECTOR));
  if (rootEl.hasAttribute(HOOK_ATTR)) els.unshift(rootEl);
  for (const el of els) if (mountHook(el)) mounted.push(el);
  return mounted;
}

/**
 * Calls `destroyed` on every mounted hook inside `rootEl` (itself included).
 * Call it before removing a whole component root from the page.
 */
export function destroyHooksIn(rootEl: Element): void {
  for (const el of Array.from(liveHooks.keys())) {
    if (el === rootEl || rootEl.contains(el)) destroyHook(el);
  }
}

/** Records the hooked elements (target and ancestors within root) a patch touches. */
function collectTouchedHooks(root: Element, el: Element, op: string, out: Set<Element>): void {
  // "e"/"x" remove the target itself: that is a destroy, not an update of it.
  let node: Element | null = op === 'e' || op === 'x' ? el.parentElement : el;
  while (node && root.contains(node)) {
    if (node.hasAttribute(HOOK_ATTR)) out.add(node);
    if (node === root) break;
    node = node.parentElement;
  }
}

/** After a batch of patches: destroyed → mounted → updated. */
function syncHooksAfterPatches(root: Element | null, touched: Set<Element>): void {
  for (const [el, inst] of Array.from(liveHooks)) {
    if (!el.isConnected || el.getAttribute(HOOK_ATTR) !== inst.name) destroyHook(el);
  }
  const mountedNow = new Set(root ? mountHooksIn(root) : []);
  for (const el of touched) {
    const inst = liveHooks.get(el);
    if (inst && !mountedNow.has(el)) callHook(inst, 'updated');
  }
}

/** Delivers a server push ["h", componentId, name, payload] to the component's hooks. */
function dispatchHookEvent(componentId: string, name: string, payload: unknown): void {
  for (const inst of Array.from(liveHooks.values())) {
    if (inst.ctx.componentId !== componentId) continue;
    for (const cb of Array.from(inst.handlers.get(name) ?? [])) {
      try {
        cb(payload);
      } catch (error) {
        console.error(`LiveTS: hook ${inst.name} handler for '${name}' threw`, error);
      }
    }
  }
}

function notifyHooks(callback: 'disconnected' | 'reconnected'): void {
  for (const inst of Array.from(liveHooks.values())) callHook(inst, callback);
}

/** Starts hook support: sets the outgoing transport and mounts hooks on the page. */
function startHooks(transport: (json: string) => void): void {
  hookTransport = transport;
  hooksStarted = true;
  document.querySelectorAll('[data-livets-id]').forEach(root => mountHooksIn(root));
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
  // Hook frames sent while the socket is not open; flushed after (re)joining.
  private hookOutbox: string[] = [];
  private hooksDisconnected = false;
  private connectedOnce = false;

  constructor() {
    startHooks(json => this.sendHookFrame(json));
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
    this.flushHookOutbox();
    this.startPing();
    this.connectedOnce = true;
    if (this.hooksDisconnected) {
      this.hooksDisconnected = false;
      notifyHooks('reconnected');
    }
  }

  private onClose(): void {
    console.log('🔌 LiveTS disconnected');
    this.stopPing();
    if (this.connectedOnce && !this.hooksDisconnected) {
      this.hooksDisconnected = true;
      notifyHooks('disconnected');
    }
    this.scheduleReconnect();
  }

  private sendHookFrame(json: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(json);
    } else if (this.hookOutbox.length < 100) {
      this.hookOutbox.push(json);
    } else {
      console.warn('LiveTS: not connected, dropping hook event');
    }
  }

  private flushHookOutbox(): void {
    const pending = this.hookOutbox;
    this.hookOutbox = [];
    for (const json of pending) this.sendHookFrame(json);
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
      case 'h':
        dispatchHookEvent(str(frame[1]), str(frame[2]), frame[3]);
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
