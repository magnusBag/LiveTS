/**
 * LiveTS Client Connector - minimal browser runtime for LiveTS applications
 *
 * Speaks wire protocol v2: every WebSocket frame is a JSON array.
 *   client → server: ["e", componentId, eventName, value, checked, tagName]
 *                    ["j", componentId, joinToken]
 *                    ["p"]
 *                    ["l", componentId]  (leave: navigated away from it)
 *   server → client: ["p", componentId, [[op, target, ...args], ...]]
 *                    ["r"]  (reload the page)
 *                    ["n", {to, kind: "live" | "full", replace?}]  (navigate)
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

// ===== Live navigation =====
//
// Links marked `ts-nav` are followed without a page reload: the client fetches
// the page with `X-LiveTS-Nav: 1`, the server answers with just the rendered
// component(s) as JSON (see LiveTSServer), and the client leaves the old
// components, swaps the content of the layout container, updates title and
// history, and joins the new components on the already open socket.

/** Attribute that opts a link into live navigation. */
const NAV_ATTR = 'ts-nav';
/** The layout element whose content is swapped (see renderLayout). */
const NAV_CONTAINER = '[data-livets-root]';
/** Class on <html> while a navigation fetch is in flight. */
const LOADING_CLASS = 'ts-loading';

interface NavPayload {
  livets: 1;
  title: string;
  html: string;
  styles: string[];
  scripts: string[];
}

type NavMode = 'push' | 'replace' | 'pop';

function isNavPayload(body: unknown): body is NavPayload {
  const value = body as Partial<NavPayload> | null;
  return (
    value != null &&
    value.livets === 1 &&
    typeof value.html === 'string' &&
    typeof value.title === 'string' &&
    Array.isArray(value.styles) &&
    Array.isArray(value.scripts)
  );
}

/** Same document, ignoring the hash. */
function samePage(a: URL, b: URL): boolean {
  return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
}

/**
 * A page whose stylesheets or scripts are not all on the current page needs a
 * real load: swapped-in markup cannot bring them along.
 */
function assetsAlreadyLoaded(payload: NavPayload): boolean {
  const have = (selector: string, attr: string, url: string): boolean => {
    const wanted = new URL(url, location.href).href;
    return Array.from(document.querySelectorAll(selector)).some(el => {
      const value = el.getAttribute(attr);
      return value != null && new URL(value, location.href).href === wanted;
    });
  };
  return (
    payload.styles.every(href => have('link[rel="stylesheet"][href]', 'href', String(href))) &&
    payload.scripts.every(src => have('script[src]', 'src', String(src)))
  );
}

const MAX_RECONNECT_DELAY = 30000;
const BASE_RECONNECT_DELAY = 500;

class LiveTSConnector {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private pingInterval: number | null = null;
  /** Incremented per navigation; a response for an older one is dropped. */
  private navSeq = 0;
  /** The page currently rendered (popstate to a mere hash change is ignored). */
  private currentUrl = new URL(location.href);

  constructor() {
    this.connect();
    this.setupEventDelegation();
    this.setupNavigation();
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
    this.joinIn(document);
  }

  /** Joins every component inside `root`. */
  private joinIn(root: ParentNode): void {
    root.querySelectorAll<HTMLElement>('[data-livets-id]').forEach(el => {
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
      case 'n':
        this.onNavigateFrame(frame[1]);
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

  // ----- Live navigation -----

  private setupNavigation(): void {
    document.addEventListener('click', e => this.onNavClick(e));
    window.addEventListener('popstate', () => this.onPopState());
  }

  /** Intercepts plain left clicks on same-origin `a[ts-nav]` links. */
  private onNavClick(event: MouseEvent): void {
    const plainClick =
      event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
    if (event.defaultPrevented || !plainClick) return;
    const url = this.liveLinkTarget(event.target as Element | null);
    if (!url) return;
    event.preventDefault();
    void this.navigate(url.href, 'push');
  }

  /** The URL of the `a[ts-nav]` around `el`, if the client should follow it live. */
  private liveLinkTarget(el: Element | null): URL | null {
    const link = el?.closest?.('a[href]') as HTMLAnchorElement | null | undefined;
    if (!link || !link.hasAttribute(NAV_ATTR) || link.hasAttribute('download')) return null;
    const target = link.getAttribute('target');
    if (target && target !== '_self') return null;

    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return null;
    // Same page, only the hash differs: let the browser scroll.
    if (url.hash && samePage(url, this.currentUrl)) return null;
    return url;
  }

  private onPopState(): void {
    const url = new URL(location.href);
    if (samePage(url, this.currentUrl)) {
      this.currentUrl = url;
      return;
    }
    void this.navigate(url.href, 'pop');
  }

  /** `["n", {to, kind, replace?}]`: navigation requested by a server handler. */
  private onNavigateFrame(frame: unknown): void {
    const nav = frame as { to?: unknown; kind?: unknown; replace?: unknown } | null;
    if (!nav || typeof nav.to !== 'string') return;
    let url: URL;
    try {
      url = new URL(nav.to, location.href);
    } catch {
      return;
    }
    if (!/^https?:$/.test(url.protocol)) return;
    if (nav.kind === 'live' && url.origin === location.origin) {
      void this.navigate(url.href, nav.replace ? 'replace' : 'push');
    } else if (nav.replace) {
      location.replace(url.href);
    } else {
      location.assign(url.href);
    }
  }

  /**
   * Fetches `href` as a LiveTS page and swaps it in. Anything unexpected
   * (network error, non-LiveTS response, missing container, new assets)
   * falls back to a normal page load.
   */
  async navigate(href: string, mode: NavMode): Promise<void> {
    const seq = ++this.navSeq;
    const root = document.documentElement;
    root.classList.add(LOADING_CLASS);
    let page: { payload: NavPayload; url: URL } | null;
    try {
      page = await this.fetchPage(href, () => seq !== this.navSeq);
    } catch (error) {
      console.warn('LiveTS: navigation fetch failed, loading the page instead', error);
      page = null;
    }
    if (seq !== this.navSeq) return; // superseded by a newer navigation
    root.classList.remove(LOADING_CLASS);

    const container = document.querySelector(NAV_CONTAINER);
    if (page && container && assetsAlreadyLoaded(page.payload)) {
      this.swap(container, page.payload, page.url, mode);
    } else if (mode === 'pop') {
      location.reload();
    } else if (mode === 'replace') {
      location.replace(href);
    } else {
      location.assign(href);
    }
  }

  /**
   * Fetches the nav payload for `href`; null if the response is not a
   * same-origin LiveTS page. `stale()` cuts work short once superseded.
   */
  private async fetchPage(
    href: string,
    stale: () => boolean
  ): Promise<{ payload: NavPayload; url: URL } | null> {
    const response = await fetch(href, {
      headers: { 'X-LiveTS-Nav': '1' },
      credentials: 'same-origin'
    });
    const url = new URL(response.url || href);
    const isJson = (response.headers.get('content-type') ?? '').includes('application/json');
    if (stale() || !response.ok || !isJson || url.origin !== location.origin) return null;
    const payload: unknown = await response.json();
    if (!isNavPayload(payload)) return null;
    // fetch() drops the fragment; keep it (unless the server redirected).
    if (!response.redirected) url.hash = new URL(href).hash;
    return { payload, url };
  }

  private swap(container: Element, payload: NavPayload, url: URL, mode: NavMode): void {
    // Leave the old components so the server unmounts them now.
    container.querySelectorAll<HTMLElement>('[data-livets-id]').forEach(el => {
      const id = el.dataset.livetsId;
      if (id) this.send(['l', id]);
    });

    this.onBeforeSwap(container);
    if (mode !== 'pop') {
      // Remember where we were, so going back restores the scroll position.
      const state = typeof history.state === 'object' && history.state ? history.state : {};
      history.replaceState({ ...state, livetsScroll: window.scrollY }, '');
      if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    }
    container.innerHTML = payload.html;
    document.title = payload.title;
    if (mode === 'push') history.pushState({}, '', url.href);
    else if (mode === 'replace') history.replaceState({}, '', url.href);
    this.currentUrl = new URL(location.href);
    this.onAfterSwap(container);

    this.joinIn(container);
    this.scrollAfterNavigation(url, mode);
  }

  /**
   * Called right before the old content is removed. Integration point for
   * per-element teardown (e.g. client hooks' destroy).
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private onBeforeSwap(_oldRoot: Element): void {}

  /**
   * Called right after the new content is in the DOM, before its components
   * are joined. Integration point for per-element setup (e.g. client hooks' mount).
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private onAfterSwap(_newRoot: Element): void {}

  private scrollAfterNavigation(url: URL, mode: NavMode): void {
    if (mode === 'pop') {
      const saved = history.state?.livetsScroll;
      window.scrollTo(0, typeof saved === 'number' ? saved : 0);
      return;
    }
    const id = url.hash ? decodeURIComponent(url.hash.slice(1)) : '';
    const anchor = id ? document.getElementById(id) : null;
    if (anchor) anchor.scrollIntoView();
    else window.scrollTo(0, 0);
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
