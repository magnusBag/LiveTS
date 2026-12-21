/**
 * LiveView base class - The foundation for all LiveTS components
 */

import { randomUUID } from 'crypto';
import { escapeHtml } from './utils';
import { getDecoratedEventMethod } from './decorators';
import type {
  LiveViewState,
  EventPayload,
  ComponentProps,
  EventHandler,
  LiveViewMetadata,
  ComponentId
} from './types';
import type { NavigateFrame } from './protocol';

/**
 * Names that can never be invoked as client events, regardless of how they are
 * declared. Anything defined on LiveView.prototype (and Object.prototype) is
 * rejected as well, see isAllowedEventName().
 */
const RESERVED_EVENT_NAMES = new Set(['constructor', 'mount', 'render', 'updated', 'unmount']);

const MAX_EVENT_NAME_LENGTH = 128;

export abstract class LiveView {
  protected state: LiveViewState = {};
  protected readonly componentId: ComponentId;
  protected props: ComponentProps;
  protected metadata: LiveViewMetadata;
  protected eventHandlers: Map<string, EventHandler> = new Map();
  private joinToken?: string;
  private hookPushSink?: (name: string, payload: unknown) => void;
  private pendingNavigation?: NavigateFrame;

  constructor(props: ComponentProps = {}) {
    // Component IDs are always server-generated; never derived from props/query.
    this.componentId = randomUUID();
    this.props = props;
    this.metadata = {
      componentId: this.componentId,
      mounted: false
    };
  }

  // ===== Abstract Methods (must be implemented by subclasses) =====

  /**
   * Called when the component is first mounted
   * Use this to initialize state
   */
  abstract mount(): void | Promise<void>;

  /**
   * Renders the component to an HTML string
   * This method is called whenever the component needs to re-render
   */
  abstract render(): string;

  // ===== Optional Lifecycle Methods =====

  /**
   * Called after the component state has been updated
   * Use this for side effects after state changes
   */
  updated?(): void | Promise<void>;

  /**
   * Called when the component is being unmounted
   * Use this to clean up timers and other resources
   */
  unmount?(): void | Promise<void>;

  // ===== State Management =====

  /**
   * Updates the component state. The server re-renders and sends patches
   * after each client event is handled.
   */
  protected setState(updates: Partial<LiveViewState>): void {
    this.state = { ...this.state, ...updates };

    // Call updated lifecycle hook if it exists (only once mounted)
    if (this.metadata.mounted && this.updated) {
      Promise.resolve(this.updated()).catch(error => {
        console.error(`Error in updated lifecycle for component ${this.componentId}:`, error);
      });
    }
  }

  /**
   * Gets the current state (read-only)
   */
  protected getState(): Readonly<LiveViewState> {
    return Object.freeze({ ...this.state });
  }

  // ===== Event Handling =====

  /**
   * Handles events from the client.
   *
   * Only explicitly allowed handlers are invoked, in this order:
   *  1. handlers registered with `this.on(event, handler)`
   *  2. methods decorated with `@Event()` / `@Event('name')`
   *  3. methods listed in a static `events` array on the component class
   *     (`static events = ['increment', 'decrement']`)
   *
   * Event names starting with '_', lifecycle names (mount, render, updated,
   * unmount, constructor) and any LiveView base-class / Object.prototype member
   * are always rejected. Override this method only if you validate event names
   * yourself.
   */
  handleEvent(event: string, payload: EventPayload): void | Promise<void> {
    const invoke = this.resolveEventHandler(event);
    if (!invoke) {
      console.warn(
        `Rejected event '${String(event).slice(0, MAX_EVENT_NAME_LENGTH)}' on component ${this.componentId}: not a declared event handler`
      );
      return;
    }
    return invoke(payload);
  }

  /**
   * Returns true if `event` resolves to an allowed handler on this component.
   */
  canHandleEvent(event: string): boolean {
    return this.resolveEventHandler(event) !== undefined;
  }

  private resolveEventHandler(
    event: string
  ): ((payload: EventPayload) => void | Promise<void>) | undefined {
    if (!LiveView.isAllowedEventName(event)) {
      return undefined;
    }

    const handler = this.eventHandlers.get(event);
    if (handler) {
      return payload => handler(event, payload);
    }

    let methodName = getDecoratedEventMethod(this, event);
    if (methodName === undefined) {
      const staticEvents = (this.constructor as { events?: unknown }).events;
      if (Array.isArray(staticEvents) && staticEvents.includes(event)) {
        methodName = event;
      }
    }

    if (methodName === undefined || !LiveView.isAllowedEventName(methodName)) {
      return undefined;
    }

    const method = (this as any)[methodName];
    if (typeof method !== 'function') {
      return undefined;
    }
    return payload => method.call(this, payload);
  }

  private static isAllowedEventName(name: unknown): name is string {
    return (
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= MAX_EVENT_NAME_LENGTH &&
      !name.startsWith('_') &&
      !RESERVED_EVENT_NAMES.has(name) &&
      !(name in LiveView.prototype)
    );
  }

  /**
   * Registers an event handler
   */
  protected on(event: string, handler: EventHandler): void {
    this.eventHandlers.set(event, handler);
  }

  /**
   * Removes an event handler
   */
  protected off(event: string): void {
    this.eventHandlers.delete(event);
  }

  // ===== Client hooks (JS interop) =====

  /**
   * Pushes an event to this component's client hooks: every hook instance in
   * the component that called `this.handleEvent(name, cb)` gets `cb(payload)`.
   * Sent as `["h", componentId, name, payload]`; `payload` must be
   * JSON-serializable. A push made while an event handler runs is delivered
   * after that event's patches. If the component is not currently joined by
   * a client (e.g. during `mount()` or while reconnecting) the push is
   * dropped.
   */
  protected pushEvent(name: string, payload?: unknown): void {
    this.hookPushSink?.(name, payload);
  }

  /** Sets where `pushEvent` sends to (internal use, set by the server). */
  _setHookPushSink(sink: (name: string, payload: unknown) => void): void {
    this.hookPushSink = sink;
  }

  // ===== Navigation =====

  /**
   * Navigates the browser to another LiveTS page without a full reload, e.g.
   * `this.navigate('/items')` after saving. `to` must be a same-origin path
   * starting with `/`. The navigation is sent after the current event has been
   * rendered and patched; the client then leaves this component (which unmounts
   * it) and joins the new page's component over the same WebSocket. If the
   * target is not a LiveTS page the client falls back to a normal page load.
   */
  protected navigate(to: string, options: { replace?: boolean } = {}): void {
    this.queueNavigation(to, 'live', options.replace);
  }

  /**
   * Sends the browser to `to` with a full page load. `to` is a path starting
   * with `/` or an absolute http(s) URL.
   */
  protected redirect(to: string, options: { replace?: boolean } = {}): void {
    this.queueNavigation(to, 'full', options.replace);
  }

  /** Returns and clears the navigation requested by the last handler (internal use). */
  _takeNavigation(): NavigateFrame | undefined {
    const nav = this.pendingNavigation;
    this.pendingNavigation = undefined;
    return nav;
  }

  private queueNavigation(to: string, kind: NavigateFrame['kind'], replace?: boolean): void {
    if (!isNavigationTarget(to, kind === 'full')) {
      throw new Error(
        `Invalid ${kind === 'live' ? 'navigate' : 'redirect'} target ${JSON.stringify(String(to).slice(0, 200))}`
      );
    }
    this.pendingNavigation = replace ? { to, kind, replace: true } : { to, kind };
  }

  // ===== Component Lifecycle Management =====

  /**
   * Mounts the component (internal use)
   */
  async _mount(): Promise<void> {
    if (this.metadata.mounted) {
      return;
    }

    try {
      await Promise.resolve(this.mount());
      this.metadata.mounted = true;
    } catch (error) {
      console.error(`Error mounting component ${this.componentId}:`, error);
      throw error;
    }
  }

  /**
   * Unmounts the component (internal use)
   */
  async _unmount(): Promise<void> {
    if (!this.metadata.mounted) {
      return;
    }

    try {
      // Call unmount lifecycle hook if it exists
      if (this.unmount) {
        await Promise.resolve(this.unmount());
      }

      this.metadata.mounted = false;
    } catch (error) {
      console.error(`Error unmounting component ${this.componentId}:`, error);
      throw error;
    }
  }

  /**
   * Renders the component (internal use)
   */
  _render(): string {
    if (!this.metadata.mounted) {
      throw new Error(`Cannot render unmounted component ${this.componentId}`);
    }

    try {
      // Patches address elements by child-index path from the root, so no
      // per-element selector attributes are injected.
      return this.wrapWithComponentId(String(this.render()));
    } catch (error) {
      console.error(`Error rendering component ${this.componentId}:`, error);
      throw error;
    }
  }

  // ===== Utility Methods =====

  /**
   * Gets the component ID
   */
  getComponentId(): ComponentId {
    return this.componentId;
  }

  /**
   * Gets the component props
   */
  getProps(): Readonly<ComponentProps> {
    return Object.freeze({ ...this.props });
  }

  /**
   * Checks if the component is mounted
   */
  isMounted(): boolean {
    return this.metadata.mounted;
  }

  /**
   * Sets the join token rendered on the component root (internal use, set by the server)
   */
  _setJoinToken(token: string): void {
    this.joinToken = token;
  }

  /**
   * Wraps the rendered HTML with component identification
   */
  private wrapWithComponentId(html: string): string {
    // Add data attributes to identify this component (values are always escaped)
    let attrs = ` data-livets-id="${escapeHtml(this.componentId)}"`;
    if (this.joinToken) {
      attrs += ` data-livets-token="${escapeHtml(this.joinToken)}"`;
    }

    // Handle leading whitespace by finding the first tag
    const rootTag = /^(\s*)<(\w+)([^>]*)>/;
    if (!rootTag.test(html)) {
      return `<div${attrs}>${html}</div>`;
    }
    // Function replacer so '$' sequences in values are never interpreted
    return html.replace(rootTag, (_m, ws, tag, rest: string) =>
      rest.endsWith('/')
        ? `${ws}<${tag}${rest.slice(0, -1)}${attrs} />`
        : `${ws}<${tag}${rest}${attrs}>`
    );
  }
}

/**
 * A same-origin path ("/a?b#c", not protocol-relative "//host" or "/\\host"),
 * or with `allowAbsolute` an absolute http(s) URL. No control characters.
 */
function isNavigationTarget(to: unknown, allowAbsolute: boolean): to is string {
  if (typeof to !== 'string' || to.length === 0 || to.length > 2048) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(to)) return false;
  if (/^\/(?![/\\])/.test(to)) return true;
  return allowAbsolute && /^https?:\/\/[^/\\]/i.test(to);
}
