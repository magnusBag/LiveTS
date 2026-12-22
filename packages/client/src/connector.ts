/**
 * LiveTS Client Connector - minimal browser runtime for LiveTS applications
 *
 * Speaks wire protocol v2: every WebSocket frame is a JSON array.
 *   client → server: ["e", componentId, eventName, value, checked, tagName, ref, meta?]
 *                    (meta = {key, ctrlKey, shiftKey, altKey, metaKey}, keyboard events only)
 *                    ["j", componentId, joinToken]
 *                    ["h", componentId, eventName, payload]  (hook pushEvent)
 *                    ["p"]
 *                    ["l", componentId]  (leave: navigated away, or tab closed)
 *   server → client: ["p", componentId, [[op, target, ...args], ...], ref?]
 *                    ["a", componentId, ref]  (event done, nothing to patch)
 *                    ["h", componentId, eventName, payload]  (push to hooks)
 *                    ["n", {to, kind: "live" | "full", replace?}]  (navigate)
 *                    ["r"]  (reload the page; at most 3 times in 30 s)
 *                    ["d", reconnectWindowMs, retryMs?]  (server draining: reconnect, no reload)
 *                    ["dv", {type: "css"} | {type: "note", message}]  (dev mode only)
 *                    ["t", {scope, retryAfterMs, componentId?, event?, ref?, join?}]
 *                      (rate limited: the event was dropped and acked; a dropped
 *                      join is retried after retryAfterMs)
 *
 * Every event carries an incrementing `ref`; the server acknowledges each one
 * after the handler ran (see "Loading states" below). File uploads go over
 * HTTP, not the socket (see "File uploads" below).
 *
 * Patch targets are element-child index paths from the component root
 * ([data-livets-id=componentId]); "" is the root itself. See below.
 */

import { planDispatch, type Binding, type EventLike } from './bindings';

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

/**
 * Events handled via event delegation on `document`: DOM event listened for →
 * the `ts-on:` binding it triggers. `focus` and `blur` don't bubble, so their
 * bubbling twins `focusin`/`focusout` stand in for them.
 */
const DELEGATED_EVENTS: Record<string, string> = {
  click: 'click',
  input: 'input',
  change: 'change',
  submit: 'submit',
  keydown: 'keydown',
  keyup: 'keyup',
  focusin: 'focus',
  focusout: 'blur'
};

/** Bindings that only match on the event target itself, like the DOM events. */
const TARGET_ONLY_EVENTS = new Set(['focus', 'blur']);

/** Event details sent as the 8th element of an event frame (keyboard events). */
interface EventMeta {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

function eventMeta(event: Event): EventMeta | undefined {
  if (!(event instanceof KeyboardEvent)) return undefined;
  return {
    key: event.key,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey
  };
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

// LOADING_CLASS ('ts-loading') is shared with live navigation (see above).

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

// ===== Scaling / deploy: drain handling and reload-loop protection =====

/** WebSocket close codes meaning "server going away / restarting": reconnect soon. */
const RESTART_CLOSE_CODES = new Set([1001, 1012]);
const MIN_RESTART_DELAY = 100;
const DEFAULT_DRAIN_WINDOW = 1000;
/** After a drain frame with a retry interval (dev restarts), retry at it for this long. */
const FAST_RETRY_FOR_MS = 30000;

/** At most MAX_RELOADS server-requested reloads per RELOAD_WINDOW_MS (per tab). */
const RELOAD_STORAGE_KEY = 'livets:reloads';
const MAX_RELOADS = 3;
const RELOAD_WINDOW_MS = 30000;
const CONNECTION_LOST_ID = 'livets-connection-lost';

/**
 * Records a server-requested reload. Returns false when the tab already
 * reloaded MAX_RELOADS times within RELOAD_WINDOW_MS, or when sessionStorage is
 * unavailable (no way to tell a loop from a single reload, so be safe).
 */
export function allowReload(now = Date.now()): boolean {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    const recent = (Array.isArray(parsed) ? parsed : []).filter(
      (t): t is number => typeof t === 'number' && now - t >= 0 && now - t < RELOAD_WINDOW_MS
    );
    if (recent.length >= MAX_RELOADS) return false;
    recent.push(now);
    window.sessionStorage.setItem(RELOAD_STORAGE_KEY, JSON.stringify(recent));
    return true;
  } catch {
    return false;
  }
}

// ===== Rate limiting =====
//
// The server drops frames over its limits and answers with ["t", info]. The
// dropped event's ref is acked as usual (loading states clear); a dropped join
// is retried after info.retryAfterMs. A `livets:ratelimit` CustomEvent (detail:
// info) fires on document for every notice. In development
// (window.LIVETS_DEV, set by the server outside NODE_ENV=production) a small
// notice is shown too. A connection the server closed for flooding (1008)
// reconnects with a longer backoff.

const DEV_NOTICE_ID = 'livets-dev-notice';
const RATE_LIMIT_CLOSE_CODE = 1008;
const RATE_LIMIT_LOG_INTERVAL = 1000;
const MAX_REJOIN_DELAY = 60000;

interface RateLimitInfo {
  scope?: string;
  retryAfterMs?: number;
  componentId?: string;
  event?: string;
  ref?: number;
  join?: boolean;
}

/** Shows (or refreshes) a small developer notice for a few seconds. */
function showDevNotice(text: string): void {
  let el = document.getElementById(DEV_NOTICE_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = DEV_NOTICE_ID;
    el.setAttribute('role', 'status');
    el.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:360px;' +
      'padding:8px 12px;border-radius:6px;background:#7a1f1f;color:#fff;' +
      'font:13px/1.4 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = text;
  const timer = Number(el.dataset.timer);
  if (timer) clearTimeout(timer);
  el.dataset.timer = String(window.setTimeout(() => el?.remove(), 4000));
}

/** Shows a small "connection lost, click to reload" banner instead of looping. */
function showConnectionLost(): void {
  if (document.getElementById(CONNECTION_LOST_ID)) return;
  const banner = document.createElement('button');
  banner.id = CONNECTION_LOST_ID;
  banner.type = 'button';
  banner.setAttribute('role', 'alert');
  banner.textContent = 'Connection lost. Click to reload.';
  banner.style.cssText =
    'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;' +
    'padding:8px 16px;border:0;border-radius:6px;background:#222;color:#fff;' +
    'font:14px/1.4 system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)';
  banner.addEventListener('click', () => {
    try {
      window.sessionStorage.removeItem(RELOAD_STORAGE_KEY);
    } catch {
      // ignore: the user asked for this reload
    }
    window.location.reload();
  });
  document.body.appendChild(banner);
}

// ===== Dev mode =====

/**
 * Re-fetches every same-origin stylesheet: a copy with a cache-busting query
 * is inserted next to each `<link>`, and the old one is removed once the copy
 * has loaded, so the page never flashes unstyled.
 */
export function reloadStylesheets(): void {
  const stamp = String(Date.now());
  document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]').forEach(link => {
    let url: URL;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return;
    }
    if (url.origin !== location.origin) return;
    url.searchParams.set('livets-css', stamp);
    const copy = link.cloneNode() as HTMLLinkElement;
    copy.href = url.href;
    const swap = () => link.remove();
    copy.addEventListener('load', swap, { once: true });
    copy.addEventListener('error', swap, { once: true });
    link.after(copy);
  });
}

function onDevFrame(body: unknown): void {
  if (!body || typeof body !== 'object') return;
  const frame = body as { type?: unknown; message?: unknown };
  if (frame.type === 'css') {
    reloadStylesheets();
  } else if (frame.type === 'note') {
    console.info(str(frame.message));
  }
}

// ===== Development error overlay (["x", DevError], only sent by dev servers) =====

const DEV_OVERLAY_ID = 'livets-dev-errors';
const DEV_OVERLAY_MAX = 5;

const DEV_ERROR_TITLES: Record<string, string> = {
  handler: 'Error in event handler',
  render: 'Error in render()',
  'event-not-allowed': 'Event has no handler',
  upload: 'Error in upload handler'
};

function devEl(tag: string, css: string, text?: string): HTMLElement {
  const el = document.createElement(tag);
  el.style.cssText = css;
  if (text) el.textContent = text; // never innerHTML: messages come from the server
  return el;
}

/** Returns the overlay's error list, creating the overlay if needed. */
function devOverlayList(): Element {
  const existing = document.getElementById(DEV_OVERLAY_ID)?.lastElementChild;
  if (existing) return existing;
  const overlay = devEl(
    'div',
    'position:fixed;top:12px;right:12px;left:12px;max-width:760px;margin-left:auto;' +
      'max-height:80vh;overflow:auto;z-index:2147483647;background:#1e1e1e;color:#eee;' +
      'border-top:4px solid #e5484d;border-radius:6px;box-shadow:0 4px 24px rgba(0,0,0,.4);' +
      'font:13px/1.45 system-ui,sans-serif;text-align:left'
  );
  overlay.id = DEV_OVERLAY_ID;
  overlay.setAttribute('role', 'alert');
  const close = devEl(
    'button',
    'float:right;margin:6px;padding:2px 10px;border:0;border-radius:4px;background:#333;' +
      'color:#eee;font:16px/1.4 system-ui,sans-serif;cursor:pointer',
    '\u00d7'
  );
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', 'Dismiss LiveTS errors');
  close.setAttribute('data-livets-dev-close', '');
  close.addEventListener('click', () => overlay.remove());
  overlay.appendChild(close);
  const list = devEl('div', 'padding:4px 14px 10px');
  overlay.appendChild(list);
  document.body.appendChild(overlay);
  return list;
}

/** Shows a server error in a dismissible overlay (newest first, at most 5). */
function showDevError(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const err = raw as Record<string, unknown>;
  console.error('LiveTS:', err);
  const item = devEl('section', 'padding:8px 0;border-bottom:1px solid #333');
  const where = [str(err.component), err.event != null ? `event '${str(err.event)}'` : '']
    .filter(Boolean)
    .join(' \u00b7 ');
  const title = str(err.title) || DEV_ERROR_TITLES[str(err.kind)] || 'Error';
  const code = err.code ? `${str(err.code)} ` : '';
  item.appendChild(
    devEl(
      'div',
      'color:#ff8a8a;font-weight:600',
      where ? `${code}${title} \u2014 ${where}` : `${code}${title}`
    )
  );
  item.appendChild(devEl('div', 'margin-top:4px;white-space:pre-wrap', str(err.message)));
  if (err.file) {
    item.appendChild(devEl('div', 'margin-top:4px;color:#aaa', `at ${str(err.file)}`));
  }
  const fix = err.fix ?? err.hint;
  if (fix) item.appendChild(devEl('div', 'margin-top:4px;color:#9fd3a0', `Fix: ${str(fix)}`));
  const options: string[] = [];
  if (Array.isArray(err.options)) {
    const list = err.options.map(str).join(', ') || '(none)';
    options.push(`${str(err.optionsLabel) || 'Valid options'}: ${list}.`);
  }
  if (err.didYouMean) options.push(`Did you mean '${str(err.didYouMean)}'?`);
  if (options.length > 0) {
    item.appendChild(devEl('div', 'margin-top:4px;color:#f5d77a', options.join(' ')));
  }
  const docs = str(err.docs);
  if (/^https:\/\//.test(docs)) {
    const link = devEl('a', 'display:inline-block;margin-top:4px;color:#8ab4ff', 'Docs');
    link.setAttribute('href', docs);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    item.appendChild(link);
  }
  if (err.stack) {
    item.appendChild(
      devEl(
        'pre',
        'margin:6px 0 0;padding:8px;background:#111;border-radius:4px;overflow:auto;' +
          'font:12px/1.4 ui-monospace,monospace;color:#bbb;white-space:pre',
        str(err.stack)
      )
    );
  }
  const list = devOverlayList();
  list.insertBefore(item, list.firstChild);
  while (list.children.length > DEV_OVERLAY_MAX) list.lastElementChild?.remove();
}

class LiveTSConnector {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private pingInterval: number | null = null;
  // Hook frames sent while the socket is not open; flushed after (re)joining.
  private hookOutbox: string[] = [];
  private hooksDisconnected = false;
  private connectedOnce = false;
  /** Incremented per navigation; a response for an older one is dropped. */
  private navSeq = 0;
  /** The page currently rendered (popstate to a mere hash change is ignored). */
  private currentUrl = new URL(location.href);
  /** Set by a ["d"] frame: reconnect within this window instead of backing off. */
  private drainWindow: number | null = null;
  /** Set by a ["d", ms, retryMs] frame: retry at a fixed interval until `until`. */
  private fastRetry: { interval: number; until: number } | null = null;
  /** A reload is in progress, or the tab gave up (connection-lost banner shown). */
  private halted = false;
  private nextRef = 0;
  private pending: Map<number, PendingEvent> = new Map();
  private loadingCounts: Map<Element, number> = new Map();
  private debounceTimers: WeakMap<Element, Map<string, number>> = new WeakMap();
  private throttleState: WeakMap<Element, Map<string, { last: number; timer: number | null }>> =
    new WeakMap();
  /** componentId -> pending re-join after a rate-limited join. */
  private rejoinTimers: Map<string, number> = new Map();
  private lastRateLimitLog = 0;

  constructor() {
    startHooks(json => this.sendHookFrame(json));
    this.connect();
    this.setupEventDelegation();
    this.setupNavigation();
    // Tab closed or navigated away for good: leave now, so the server unmounts
    // (and releases presence) at once instead of after the reconnect grace.
    // A page kept in the back/forward cache stays joined.
    window.addEventListener('pagehide', event => {
      if (!event.persisted) this.leaveAll();
    });
  }

  /** Sends a leave for every component on the page (best effort). */
  private leaveAll(): void {
    document.querySelectorAll<HTMLElement>('[data-livets-id]').forEach(el => {
      const id = el.dataset.livetsId;
      if (id) this.send(['l', id]);
    });
  }

  // ----- Connection -----

  private connect(): void {
    try {
      this.ws = new WebSocket(this.getWebSocketUrl());
      this.ws.onopen = () => this.onOpen();
      this.ws.onmessage = event => this.onMessage(event);
      this.ws.onclose = event => this.onClose(event);
      this.ws.onerror = error => console.error('WebSocket error:', error);
    } catch (error) {
      console.error('Failed to create WebSocket connection:', error);
      this.scheduleReconnect();
    }
  }

  private onOpen(): void {
    console.log('🔗 LiveTS connected');
    this.reconnectAttempts = 0;
    this.fastRetry = null;
    this.joinAll();
    this.flushHookOutbox();
    this.startPing();
    this.connectedOnce = true;
    if (this.hooksDisconnected) {
      this.hooksDisconnected = false;
      notifyHooks('reconnected');
    }
  }

  private onClose(event?: CloseEvent): void {
    console.log('🔌 LiveTS disconnected');
    this.stopPing();
    if (this.connectedOnce && !this.hooksDisconnected) {
      this.hooksDisconnected = true;
      notifyHooks('disconnected');
    }
    this.clearPending();
    if (this.halted) return;
    // A server restart/drain is not fatal: reconnect soon, spread over a window,
    // and recover components by re-joining (no page reload).
    if (this.drainWindow === null && event && RESTART_CLOSE_CODES.has(event.code)) {
      this.drainWindow = DEFAULT_DRAIN_WINDOW;
    }
    if (event?.code === RATE_LIMIT_CLOSE_CODE) {
      // Closed for flooding: back off for a while (~4–8 s) before reconnecting
      console.warn(`LiveTS: connection closed by the server (${event.reason || 'policy'})`);
      this.reconnectAttempts = Math.max(this.reconnectAttempts, 4);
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
    let delay = cap / 2 + Math.random() * (cap / 2);
    if (this.drainWindow !== null) {
      // First attempt after a drain: anywhere in the window (thundering-herd
      // protection); repeated failures fall back to normal backoff.
      delay = Math.max(MIN_RESTART_DELAY, Math.random() * this.drainWindow);
      this.drainWindow = null;
    } else if (this.fastRetry && Date.now() < this.fastRetry.until) {
      // Dev restart: the server is back within a second or two
      delay = this.fastRetry.interval;
    }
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
      case 'h':
        dispatchHookEvent(str(frame[1]), str(frame[2]), frame[3]);
        break;
      case 'a':
        if (isEventRef(frame[2])) this.finishEvent(frame[2]);
        break;
      case 'r':
        this.onReloadRequested();
        break;
      case 'd':
        this.onDrain(frame[1], frame[2]);
        break;
      case 'dv':
        onDevFrame(frame[1]);
        break;
      case 'n':
        this.onNavigateFrame(frame[1]);
        break;
      case 't':
        this.onRateLimited(frame[1]);
        break;
      case 'x':
        showDevError(frame[1]);
        break;
      default:
        console.warn('LiveTS: unknown server frame', frame[0]);
    }
  }

  /** Server could not recover a component: reload, unless we are looping. */
  private onReloadRequested(): void {
    if (this.halted) return; // one reload per page, however many components ask
    this.halted = true;
    if (allowReload()) {
      window.location.reload();
      return;
    }
    console.warn('LiveTS: too many reloads, giving up until the user reloads');
    this.ws?.close();
    showConnectionLost();
  }

  /** The server dropped a frame over a rate limit (see "Rate limiting"). */
  private onRateLimited(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const info = raw as RateLimitInfo;
    const retry =
      typeof info.retryAfterMs === 'number' && info.retryAfterMs >= 0
        ? Math.min(info.retryAfterMs, MAX_REJOIN_DELAY)
        : 1000;
    // The ack normally comes in its own "a" frame; finishing twice is harmless.
    if (isEventRef(info.ref)) this.finishEvent(info.ref);
    if (info.join && typeof info.componentId === 'string') {
      this.scheduleRejoin(info.componentId, retry);
    }
    document.dispatchEvent(new CustomEvent('livets:ratelimit', { detail: info }));

    const now = Date.now();
    if (now - this.lastRateLimitLog < RATE_LIMIT_LOG_INTERVAL) return;
    this.lastRateLimitLog = now;
    let what = 'this connection';
    if (info.scope === 'event' && info.event) what = `event '${info.event}'`;
    else if (info.join) what = 'join';
    else if (info.scope === 'upload') what = 'upload';
    const message = `LiveTS: rate limited (${what}); dropped, retry in ${retry} ms`;
    console.warn(message);
    if ((window as unknown as { LIVETS_DEV?: boolean }).LIVETS_DEV) showDevNotice(message);
  }

  /** Re-joins one component after a rate-limited join (once per component). */
  private scheduleRejoin(componentId: string, delay: number): void {
    if (this.rejoinTimers.has(componentId)) return;
    const timer = window.setTimeout(
      () => {
        this.rejoinTimers.delete(componentId);
        const el = document.querySelector(`[data-livets-id="${CSS.escape(componentId)}"]`);
        if (el) this.send(['j', componentId, el.getAttribute('data-livets-token') ?? '']);
      },
      delay + Math.random() * Math.min(1000, delay)
    );
    this.rejoinTimers.set(componentId, timer);
  }

  /** Server is draining: close now and reconnect within its window. */
  private onDrain(windowMs: unknown, retryMs?: unknown): void {
    const ms = typeof windowMs === 'number' && windowMs >= 0 ? windowMs : DEFAULT_DRAIN_WINDOW;
    this.drainWindow = Math.min(ms, MAX_RECONNECT_DELAY);
    this.fastRetry =
      typeof retryMs === 'number' && retryMs > 0
        ? {
            interval: Math.max(MIN_RESTART_DELAY, Math.min(retryMs, MAX_RECONNECT_DELAY)),
            until: Date.now() + FAST_RETRY_FOR_MS
          }
        : null;
    this.reconnectAttempts = 0;
    this.ws?.close();
  }

  // ----- Outgoing events -----

  /**
   * Two document listeners per delegated event: one in the capture phase for
   * `.capture` bindings (they fire before the event reaches the target), one
   * in the bubble phase for the others. See planDispatch in bindings.ts.
   */
  private setupEventDelegation(): void {
    for (const domType of Object.keys(DELEGATED_EVENTS)) {
      document.addEventListener(domType, e => this.handleEvent(e, true), true);
      document.addEventListener(domType, e => this.handleEvent(e, false));
    }
  }

  private handleEvent(event: Event, capturePhase: boolean): void {
    if (!capturePhase && event.type === 'change') this.maybeUpload(event.target);

    const type = DELEGATED_EVENTS[event.type];
    if (!type) return;
    const target = event.target instanceof Element ? event.target : null;
    const plan = planDispatch(target, type, event as EventLike, TARGET_ONLY_EVENTS.has(type));
    for (const { element, binding } of plan) {
      if (binding.modifiers.has('capture') !== capturePhase) continue;
      this.fireBinding(event, type, element, binding);
      if (binding.modifiers.has('stop')) {
        // Like stopPropagation() in a DOM listener of this phase: a capture
        // binding keeps the event from reaching the elements inside it
        // (bubble bindings included); a bubble binding keeps it from window.
        event.stopPropagation();
        return;
      }
    }
  }

  private fireBinding(event: Event, type: string, element: Element, binding: Binding): void {
    const componentElement = element.closest<HTMLElement>('[data-livets-id]');
    const componentId = componentElement?.dataset.livetsId;
    if (!binding.handler || !componentId) return;

    if (type === 'submit' || binding.modifiers.has('prevent')) event.preventDefault();
    if (binding.modifiers.has('once')) element.removeAttribute(binding.attrName);

    const submitter = type === 'submit' ? ((event as SubmitEvent).submitter ?? null) : null;
    const root = componentElement as HTMLElement;
    const meta = eventMeta(event);
    const fire = () => this.sendEvent(element, root, binding.handler, submitter, meta);

    if (type === 'input') {
      const debounce = msAttr(element, 'ts-debounce');
      if (debounce !== null) {
        const timers = this.timersFor(this.debounceTimers, element);
        window.clearTimeout(timers.get(binding.attrName));
        timers.set(binding.attrName, window.setTimeout(fire, debounce));
        return;
      }
      const throttle = msAttr(element, 'ts-throttle');
      if (throttle !== null) {
        this.throttle(element, binding.attrName, throttle, fire);
        return;
      }
    }
    fire();
  }

  /** Per-element, per-binding state (one element may carry several bindings). */
  private timersFor<T>(map: WeakMap<Element, Map<string, T>>, element: Element): Map<string, T> {
    let timers = map.get(element);
    if (!timers) map.set(element, (timers = new Map()));
    return timers;
  }

  /** Leading + trailing throttle: at most one send per `ms` for this element. */
  private throttle(element: Element, attrName: string, ms: number, fire: () => void): void {
    const states = this.timersFor(this.throttleState, element);
    let state = states.get(attrName);
    if (!state) {
      state = { last: -Infinity, timer: null };
      states.set(attrName, state);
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
    submitter: HTMLElement | null,
    meta?: EventMeta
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
      ref,
      // Only keyboard events carry meta, so other frames stay readable by older servers.
      ...(meta ? [meta] : [])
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
    // Join before mounting hooks, so a hook's pushEvent in mounted() reaches
    // a component this connection has already joined.
    this.joinIn(container);
    this.onAfterSwap(container);
    this.scrollAfterNavigation(url, mode);
  }

  /**
   * Called right before the old content is removed. Integration point for
   * per-element teardown: client hooks in the old content are destroyed.
   */
  private onBeforeSwap(oldRoot: Element): void {
    destroyHooksIn(oldRoot);
  }

  /**
   * Called right after the new content is in the DOM and its components'
   * joins are sent. Integration point for per-element setup: client hooks in the
   * new content are mounted.
   */
  private onAfterSwap(newRoot: Element): void {
    mountHooksIn(newRoot);
  }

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
