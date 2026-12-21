/**
 * LiveTS Client Connector - minimal browser runtime for LiveTS applications
 *
 * Speaks wire protocol v2: every WebSocket frame is a JSON array.
 *   client → server: ["e", componentId, eventName, value, checked, tagName, ref]
 *                    ["j", componentId, joinToken]
 *                    ["p"]
 *   server → client: ["p", componentId, [[op, target, ...args], ...], ref?]
 *                    ["a", componentId, ref]  (event done, nothing to patch)
 *                    ["r"]  (reload the page)
 *
 * Every event carries an incrementing `ref`; the server acknowledges each one
 * after the handler ran (see "Loading states" below). File uploads go over
 * HTTP, not the socket (see "File uploads" below).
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

// ===== Loading states =====
//
// While an event is in flight (sent, not yet acknowledged by the server):
//  - the element that triggered it and its component root get the
//    `ts-loading` class and `aria-busy="true"` (always on);
//  - an element with `ts-disable-with="Saving…"` is disabled and its text is
//    swapped (empty value: disable only). On a form the attribute is read from
//    the submit button that was used (or the form), and the button is
//    disabled. Disabling is opt-in so rapid repeated clicks (e.g. a counter)
//    keep working; add `ts-disable-with` to prevent double submits.
// On the ack, the element is restored *before* the ack's patches are applied,
// so the server's render always wins; an element the patch replaced is simply
// gone. Everything in flight is cleared when the socket closes.

const LOADING_CLASS = 'ts-loading';

type Disableable = HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

interface PendingEvent {
  element: Element;
  root: Element;
  disabled?: {
    el: Disableable;
    /** Original content (innerHTML for <button>, value for <input>) and the swap text. */
    swap?: { original: string; text: string };
  };
}

function isDisableable(el: Element | null | undefined): el is Disableable {
  return (
    !!el &&
    (el.tagName === 'BUTTON' ||
      el.tagName === 'INPUT' ||
      el.tagName === 'SELECT' ||
      el.tagName === 'TEXTAREA')
  );
}

function isEventRef(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Parses a non-negative millisecond attribute (ts-debounce / ts-throttle). */
function msAttr(el: Element, name: string): number | null {
  const raw = el.getAttribute(name);
  if (raw === null) return null;
  const ms = Number(raw === '' ? 300 : raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

// ===== File uploads =====
//
// `<input type="file" ts-upload="avatar">` uploads on `change` (no separate
// submit step) with XMLHttpRequest, so upload progress is observable:
//  - while uploading: classes `ts-loading ts-uploading`, `data-progress`
//    (0–100) and the CSS variable `--ts-progress` (e.g. "42%") on the input;
//  - done: `data-upload-status="done"`; the server runs the component's
//    `handleUpload` and pushes the re-render over the WebSocket;
//  - failed: class `ts-upload-error`, `data-upload-status="error"` and the
//    server's message in `data-upload-error`.
// A bubbling `livets:upload` CustomEvent ({ status, error?, files? }) fires
// on the input when an upload ends. Auth: the component's join token goes in
// the X-LiveTS-Token header (never a cookie).

const UPLOAD_PATH = '/livets/upload';

const MAX_RECONNECT_DELAY = 30000;
const BASE_RECONNECT_DELAY = 500;

class LiveTSConnector {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private pingInterval: number | null = null;
  private nextRef = 0;
  private pending: Map<number, PendingEvent> = new Map();
  private loadingCounts: Map<Element, number> = new Map();
  private debounceTimers: WeakMap<Element, number> = new WeakMap();
  private throttleState: WeakMap<Element, { last: number; timer: number | null }> = new WeakMap();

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
    this.clearPending();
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

  private send(frame: unknown[]): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
      return true;
    }
    return false;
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
        // Restore loading state first so the patches (the server's render) win.
        if (isEventRef(frame[3])) this.finishEvent(frame[3]);
        applyPatches(str(frame[1]), Array.isArray(frame[2]) ? frame[2] : []);
        break;
      case 'a':
        if (isEventRef(frame[2])) this.finishEvent(frame[2]);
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
    if (event.type === 'change') this.maybeUpload(event.target);

    const found = this.findBinding(event.target as Element | null, event.type);
    if (!found) return;
    const [element, binding] = found;

    const componentElement = element.closest<HTMLElement>('[data-livets-id]');
    const componentId = componentElement?.dataset.livetsId;
    if (!binding.handler || !componentId) return;

    if (event.type === 'submit' || binding.modifiers.has('prevent')) event.preventDefault();
    if (binding.modifiers.has('stop')) event.stopPropagation();
    if (binding.modifiers.has('once')) element.removeAttribute(binding.attrName);

    const submitter = event.type === 'submit' ? ((event as SubmitEvent).submitter ?? null) : null;
    const root = componentElement as HTMLElement;
    const fire = () => this.sendEvent(element, root, binding.handler, submitter);

    if (event.type === 'input') {
      const debounce = msAttr(element, 'ts-debounce');
      if (debounce !== null) {
        window.clearTimeout(this.debounceTimers.get(element));
        this.debounceTimers.set(element, window.setTimeout(fire, debounce));
        return;
      }
      const throttle = msAttr(element, 'ts-throttle');
      if (throttle !== null) {
        this.throttle(element, throttle, fire);
        return;
      }
    }
    fire();
  }

  /** Leading + trailing throttle: at most one send per `ms` for this element. */
  private throttle(element: Element, ms: number, fire: () => void): void {
    let state = this.throttleState.get(element);
    if (!state) {
      state = { last: -Infinity, timer: null };
      this.throttleState.set(element, state);
    }
    const now = Date.now();
    if (now - state.last >= ms && state.timer === null) {
      state.last = now;
      fire();
      return;
    }
    if (state.timer !== null) return;
    const s = state;
    s.timer = window.setTimeout(
      () => {
        s.timer = null;
        s.last = Date.now();
        fire();
      },
      Math.max(0, ms - (now - state.last))
    );
  }

  /** Sends an event frame with a fresh ref and enters the loading state. */
  private sendEvent(
    element: Element,
    root: HTMLElement,
    handler: string,
    submitter: HTMLElement | null
  ): void {
    const componentId = root.dataset.livetsId;
    if (!componentId || !root.isConnected) return;
    const input = element as HTMLInputElement;
    const ref = ++this.nextRef;
    const sent = this.send([
      'e',
      componentId,
      handler,
      typeof input.value === 'string' ? input.value : '',
      input.checked === true,
      element.tagName.toLowerCase(),
      ref
    ]);
    if (sent) this.beginEvent(ref, element, root, submitter);
  }

  // ----- Loading states -----

  private beginEvent(
    ref: number,
    element: Element,
    root: Element,
    submitter: HTMLElement | null
  ): void {
    const pending: PendingEvent = { element, root };
    this.markLoading(element);
    if (root !== element) this.markLoading(root);

    // ts-disable-with: on the element itself, or for a form on its submit button
    let target: Element | null = element;
    let text = element.getAttribute('ts-disable-with');
    if (element.tagName === 'FORM') {
      const button =
        submitter ??
        element.querySelector('button[type=submit], button:not([type]), input[type=submit]');
      const buttonText = button?.getAttribute('ts-disable-with');
      target = button;
      text = buttonText ?? text;
    }
    if (text !== null && isDisableable(target) && !target.disabled) {
      // (Already-disabled elements are left alone, so restoring means enabling.)
      const disabled: NonNullable<PendingEvent['disabled']> = { el: target };
      if (text !== '') {
        if (target.tagName === 'INPUT') {
          disabled.swap = { original: (target as HTMLInputElement).value, text };
          (target as HTMLInputElement).value = text;
        } else if (target.tagName === 'BUTTON') {
          disabled.swap = { original: target.innerHTML, text };
          target.textContent = text;
        }
      }
      target.disabled = true;
      pending.disabled = disabled;
    }
    this.pending.set(ref, pending);
  }

  /** Ends the loading state of one acknowledged event (unknown refs are ignored). */
  private finishEvent(ref: number): void {
    const pending = this.pending.get(ref);
    if (!pending) return;
    this.pending.delete(ref);
    this.unmarkLoading(pending.element);
    if (pending.root !== pending.element) this.unmarkLoading(pending.root);
    const d = pending.disabled;
    // An element replaced/removed by a patch has nothing left to restore.
    if (d && d.el.isConnected) {
      if (d.swap) {
        if (d.el.tagName === 'INPUT') {
          const el = d.el as HTMLInputElement;
          if (el.value === d.swap.text) el.value = d.swap.original;
        } else if (d.el.textContent === d.swap.text) {
          d.el.innerHTML = d.swap.original;
        }
      }
      d.el.disabled = false;
    }
  }

  private clearPending(): void {
    for (const ref of [...this.pending.keys()]) this.finishEvent(ref);
  }

  private markLoading(el: Element): void {
    const count = this.loadingCounts.get(el) ?? 0;
    this.loadingCounts.set(el, count + 1);
    if (count === 0) {
      el.classList.add(LOADING_CLASS);
      el.setAttribute('aria-busy', 'true');
    }
  }

  private unmarkLoading(el: Element): void {
    const count = (this.loadingCounts.get(el) ?? 1) - 1;
    if (count > 0) {
      this.loadingCounts.set(el, count);
      return;
    }
    this.loadingCounts.delete(el);
    el.classList.remove(LOADING_CLASS);
    el.removeAttribute('aria-busy');
  }

  // ----- File uploads -----

  private maybeUpload(target: EventTarget | null): void {
    const input = target as HTMLInputElement | null;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return;
    const name = input.getAttribute('ts-upload');
    if (!name || !input.files || input.files.length === 0) return;
    const root = input.closest<HTMLElement>('[data-livets-id]');
    const componentId = root?.dataset.livetsId;
    if (!root || !componentId) return;

    const body = new FormData();
    for (const file of Array.from(input.files)) body.append('files', file, file.name);

    const xhr = new XMLHttpRequest();
    xhr.open(
      'POST',
      `${UPLOAD_PATH}/${encodeURIComponent(componentId)}/${encodeURIComponent(name)}`
    );
    xhr.setRequestHeader('X-LiveTS-Token', root.getAttribute('data-livets-token') ?? '');

    input.classList.remove('ts-upload-error');
    input.removeAttribute('data-upload-error');
    input.classList.add('ts-uploading');
    input.setAttribute('data-upload-status', 'uploading');
    this.markLoading(input);
    this.markLoading(root);
    const setProgress = (pct: number) => {
      input.setAttribute('data-progress', String(pct));
      input.style.setProperty('--ts-progress', `${pct}%`);
    };
    setProgress(0);

    let finished = false;
    const finish = (ok: boolean, error?: string, files?: unknown) => {
      if (finished) return;
      finished = true;
      this.unmarkLoading(input);
      this.unmarkLoading(root);
      input.classList.remove('ts-uploading');
      input.value = '';
      if (ok) {
        setProgress(100);
        input.setAttribute('data-upload-status', 'done');
      } else {
        input.classList.add('ts-upload-error');
        input.setAttribute('data-upload-status', 'error');
        input.setAttribute('data-upload-error', error ?? 'Upload failed');
      }
      input.dispatchEvent(
        new CustomEvent('livets:upload', {
          bubbles: true,
          detail: { status: ok ? 'done' : 'error', error, files }
        })
      );
    };

    xhr.upload.onprogress = e => {
      if (e.lengthComputable && e.total > 0) {
        setProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      }
    };
    xhr.onload = () => {
      let response: { error?: unknown; files?: unknown } = {};
      try {
        response = JSON.parse(xhr.responseText);
      } catch {
        // non-JSON error page
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(true, undefined, response.files);
      } else {
        finish(false, typeof response.error === 'string' ? response.error : `HTTP ${xhr.status}`);
      }
    };
    xhr.onerror = () => finish(false, 'Upload failed');
    xhr.onabort = () => finish(false, 'Upload aborted');
    xhr.send(body);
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
