/**
 * LiveView base class - The foundation for all LiveTS components
 */

import { randomUUID } from 'crypto';
import { escapeHtml, html, raw, type Html } from './utils';
import { getDecoratedEventMethod } from './decorators';
import type { PubSubAdapter, PubSubHandler, Unsubscribe } from './pubsub';
import {
  resolveUploadConfig,
  type UploadConfig,
  type ResolvedUploadConfig,
  type UploadedFile
} from './uploads';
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
const RESERVED_EVENT_NAMES = new Set([
  'constructor',
  'mount',
  'render',
  'updated',
  'unmount',
  'handleUpload'
]);

const MAX_EVENT_NAME_LENGTH = 128;
/** Upper bound for a child-scoped event name (`@path/to/child:event`). */
const MAX_SCOPED_EVENT_LENGTH = 1024;

/** Marks a persisted snapshot that also holds children's state. */
const TREE_MARKER = '$livetsTree';

/**
 * `ts-on:<type>[.modifiers]="value"` in rendered markup (either quote style).
 * Used to scope a child's event handlers to that child.
 */
const EVENT_ATTR_VALUE = /(\sts-on:[a-z]+(?:\.[a-z]+)*\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

/** The opening tag of a render's root element, after optional whitespace. */
const ROOT_TAG = /^(\s*)<(\w+)([^>]*)>/;

let slotNonceCounter = 0;

/** Identity of a stateful child among its parent's children (see LiveView#child). */
export interface ChildKey {
  /** Unique among the direct children of one parent; reused across renders. */
  id: string | number;
}

/**
 * What a slot can hold: an `html` fragment (inserted as-is) or a plain value
 * (escaped, like any `html` interpolation). `null`/`undefined`/`false` = empty.
 */
export type SlotContent = Html | string | number | null | undefined | false;

/** Slot contents passed to `this.child(...)`, keyed by slot name. */
export type Slots<S extends string = 'default'> = Partial<Record<S, SlotContent>>;

/** A LiveComponent subclass, as passed to `this.child(...)`. */
export type LiveComponentClass<P extends object, S extends string> = new (
  props: P & ChildKey
) => LiveComponent<P, S>;

interface ChildEntry {
  Component: LiveComponentClass<any, any>;
  instance: LiveComponent<any, any>;
}

/**
 * What a component needs from the server that renders it (internal; set by
 * LiveTSServer before mount). Lets state changes made outside a client event
 * (timers, pub/sub, async callbacks) re-render and push patches.
 */
export interface LiveViewHost {
  /** Schedules a re-render + patch push for a component (batched, queued). */
  requestRender(componentId: string): void;
  readonly pubsub: PubSubAdapter;
}

/** Opaque handle returned by LiveView#setTimeout / LiveView#setInterval. */
export type TimerHandle = ReturnType<typeof setTimeout>;

export abstract class LiveView {
  protected state: LiveViewState = {};
  protected readonly componentId: ComponentId;
  protected props: ComponentProps;
  protected metadata: LiveViewMetadata;
  protected eventHandlers: Map<string, EventHandler> = new Map();
  private joinToken?: string;
  private hookPushSink?: (name: string, payload: unknown) => void;
  private pendingNavigation?: NavigateFrame;
  // ----- Server-initiated updates (timers, pub/sub) -----
  private _host?: LiveViewHost;
  private _timers: Set<TimerHandle> = new Set();
  private _subscriptions: Set<Promise<Unsubscribe | undefined>> = new Set();
  private _disposed = false;
  private uploadConfigs: Map<string, ResolvedUploadConfig> = new Map();
  // ----- Composition (stateful children, see child()) -----
  // encoded child id -> child, kept across renders
  private _children: Map<string, ChildEntry> = new Map();
  // ids rendered by the render() currently running; undefined outside render()
  private _seenChildren?: Set<string>;
  // path of this component from the root ('' for a root LiveView)
  private _childPath = '';
  // children's snapshots restored with a persisted root, applied on creation
  private _pendingChildSnapshots?: Record<string, unknown>;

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
   * Updates the component state. During a client event the server re-renders
   * once the handler returns. Outside an event (timers, pub/sub, async
   * callbacks) on a joined component, the server re-renders and pushes the
   * patches; several calls in a row are batched into one render.
   */
  protected setState(updates: Partial<LiveViewState>): void {
    this.state = { ...this.state, ...updates };

    if (this.metadata.mounted && !this._disposed) {
      this._host?.requestRender(this.componentId);
    }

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
    if (typeof event === 'string' && event.startsWith('@')) {
      return this.resolveChildEventHandler(event);
    }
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

  /**
   * Resolves `@<path>:<event>`, the name a child's `ts-on:` attributes are
   * rendered with: `<path>` is the child ids from this (root) component,
   * joined with '/'. The child's own allowlist applies to `<event>`.
   */
  private resolveChildEventHandler(
    event: string
  ): ((payload: EventPayload) => void | Promise<void>) | undefined {
    if (event.length > MAX_SCOPED_EVENT_LENGTH) return undefined;
    const colon = event.indexOf(':');
    if (colon < 2) return undefined;
    const name = event.slice(colon + 1);
    if (name.startsWith('@')) return undefined;
    let children = this._children;
    let target: LiveView | undefined;
    for (const segment of event.slice(1, colon).split('/')) {
      target = children.get(segment)?.instance;
      if (!target) return undefined;
      children = target._children;
    }
    return target?.resolveEventHandler(name);
  }

  private static isAllowedEventName(name: unknown): name is string {
    return (
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= MAX_EVENT_NAME_LENGTH &&
      !name.startsWith('_') &&
      !RESERVED_EVENT_NAMES.has(name) &&
      !(name in LiveView.prototype) &&
      !(name in LiveComponent.prototype)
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
    let nav = this.pendingNavigation;
    this.pendingNavigation = undefined;
    // navigate()/redirect() called by a child is sent by its root
    for (const { instance } of this._children.values()) {
      const childNav = instance._takeNavigation();
      nav ??= childNav;
    }
    return nav;
  }

  private queueNavigation(to: string, kind: NavigateFrame['kind'], replace?: boolean): void {
    if (!isNavigationTarget(to, kind === 'full')) {
      throw new Error(
        `Invalid ${kind === 'live' ? 'navigate' : 'redirect'} target ${JSON.stringify(String(to).slice(0, 200))}`
      );
    }
    this.pendingNavigation = replace ? { to, kind, replace: true } : { to, kind };
    // Outside an event handler (timer, pub/sub) nothing else would send it:
    // request a render, which flushes the navigation after its patches.
    // Inside a handler this is a no-op and the event sends it.
    this._host?.requestRender(this.componentId);
  }

  // ===== Server-initiated updates: managed timers and pub/sub =====

  /**
   * Like the global `setTimeout`, but owned by the component: cleared
   * automatically when it unmounts (including when the server reaps it after
   * a disconnect). Errors thrown by `fn` (sync or async) are logged, never
   * crash the server. Call `setState` in `fn` to push an update.
   */
  protected setTimeout(fn: () => void | Promise<void>, ms: number): TimerHandle | undefined {
    if (!this.canAcquireResource('setTimeout')) return undefined;
    const handle: TimerHandle = setTimeout(() => {
      this._timers.delete(handle);
      this.runGuarded('setTimeout callback', fn);
    }, ms);
    handle.unref?.();
    this._timers.add(handle);
    return handle;
  }

  /**
   * Like the global `setInterval`, but owned by the component: cleared
   * automatically when it unmounts. Errors in `fn` are logged and the
   * interval keeps running.
   */
  protected setInterval(fn: () => void | Promise<void>, ms: number): TimerHandle | undefined {
    if (!this.canAcquireResource('setInterval')) return undefined;
    const handle: TimerHandle = setInterval(() => {
      this.runGuarded('setInterval callback', fn);
    }, ms);
    handle.unref?.();
    this._timers.add(handle);
    return handle;
  }

  /** Cancels a timer created with this.setTimeout / this.setInterval. */
  protected clearTimer(handle: TimerHandle | undefined): void {
    if (handle === undefined) return;
    clearTimeout(handle);
    clearInterval(handle);
    this._timers.delete(handle);
  }

  /**
   * Subscribes to a pub/sub topic for the lifetime of the component (it is
   * unsubscribed automatically on unmount). Messages are delivered whether
   * or not a client is currently connected; call `setState` in the handler
   * to push an update. Returns a function to unsubscribe early.
   */
  protected subscribe(topic: string, handler: PubSubHandler): () => void {
    if (!this.canAcquireResource('subscribe')) return () => {};
    const pubsub = this.requireHost('subscribe').pubsub;
    const guarded: PubSubHandler = (payload, t) => {
      if (this._disposed) return;
      this.runGuarded(`pub/sub handler for '${t}'`, () => handler(payload, t));
    };

    const subscription: Promise<Unsubscribe | undefined> = Promise.resolve()
      .then(() => pubsub.subscribe(topic, guarded))
      .then(
        unsubscribe => {
          // Unmounted (or unsubscribed) while the adapter was subscribing
          if (!this._subscriptions.has(subscription)) {
            void Promise.resolve()
              .then(() => unsubscribe())
              .catch(() => {});
            return undefined;
          }
          return unsubscribe;
        },
        error => {
          console.error(`Error subscribing component ${this.componentId} to '${topic}':`, error);
          this._subscriptions.delete(subscription);
          return undefined;
        }
      );
    this._subscriptions.add(subscription);
    return () => {
      if (this._subscriptions.delete(subscription)) {
        void LiveView.releaseSubscription(subscription);
      }
    };
  }

  /**
   * Publishes `payload` to every subscriber of `topic` (this component
   * included, if subscribed). Errors are logged; the returned promise never
   * rejects.
   */
  protected broadcast(topic: string, payload: unknown): Promise<void> {
    const pubsub = this.requireHost('broadcast').pubsub;
    return Promise.resolve()
      .then(() => pubsub.publish(topic, payload))
      .catch(error => {
        console.error(`Error broadcasting to '${topic}' from ${this.componentId}:`, error);
      });
  }

  /** Number of live managed timers and subscriptions (diagnostics; internal). */
  _resourceCounts(): { timers: number; subscriptions: number } {
    let timers = this._timers.size;
    let subscriptions = this._subscriptions.size;
    for (const { instance } of this._children.values()) {
      const counts = instance._resourceCounts();
      timers += counts.timers;
      subscriptions += counts.subscriptions;
    }
    return { timers, subscriptions };
  }

  /** Connects the component to the server that renders it (internal use). */
  _attachHost(host: LiveViewHost): void {
    this._host = host;
  }

  /** Clears every managed timer and subscription; idempotent (internal use). */
  _disposeResources(): void {
    this._disposed = true;
    for (const { instance } of this._children.values()) {
      instance._disposeResources();
    }
    for (const handle of this._timers) {
      clearTimeout(handle);
      clearInterval(handle);
    }
    this._timers.clear();
    const subscriptions = [...this._subscriptions];
    this._subscriptions.clear();
    for (const subscription of subscriptions) {
      void LiveView.releaseSubscription(subscription);
    }
  }

  private static async releaseSubscription(
    subscription: Promise<Unsubscribe | undefined>
  ): Promise<void> {
    try {
      const unsubscribe = await subscription;
      await unsubscribe?.();
    } catch (error) {
      console.error('Error unsubscribing:', error);
    }
  }

  private canAcquireResource(what: string): boolean {
    if (this._disposed) {
      console.warn(`Ignoring ${what} on unmounted component ${this.componentId}`);
      return false;
    }
    return true;
  }

  private requireHost(what: string): LiveViewHost {
    if (!this._host) {
      throw new Error(
        `${what}() needs a component rendered by a LiveTSServer (component ${this.componentId})`
      );
    }
    return this._host;
  }

  private runGuarded(what: string, fn: () => void | Promise<void>): void {
    if (this._disposed) return;
    try {
      const result = fn();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(error => {
          console.error(`Error in ${what} of component ${this.componentId}:`, error);
        });
      }
    } catch (error) {
      console.error(`Error in ${what} of component ${this.componentId}:`, error);
    }
  }

  // ===== File uploads =====

  /**
   * Declares a file upload this component accepts (call it in `mount`).
   * Markup: `<input type="file" ts-upload="avatar">`. Received files are
   * passed to `handleUpload(name, files)`; see packages/core/src/uploads.ts.
   *
   *   this.allowUpload('avatar', { accept: ['.png', '.jpg'], maxFileSize: 5_000_000 });
   */
  protected allowUpload(name: string, config: UploadConfig): void {
    this.uploadConfigs.set(name, resolveUploadConfig(name, config));
  }

  /** Stops accepting an upload declared with `allowUpload`. */
  protected disallowUpload(name: string): void {
    this.uploadConfigs.delete(name);
  }

  /**
   * Called (on the component's event queue) with the files of a completed
   * upload. The temp files under `file.path` are deleted when this returns:
   * move or copy them to keep them. The component is re-rendered afterwards.
   */
  handleUpload?(name: string, files: UploadedFile[]): void | Promise<void>;

  /** Upload config for `name`, if declared (internal use, read by the server). */
  _getUploadConfig(name: string): ResolvedUploadConfig | undefined {
    return this.uploadConfigs.get(name);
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
      // Timers/subscriptions started before the failure must not outlive it
      this._disposeResources();
      console.error(`Error mounting component ${this.componentId}:`, error);
      throw error;
    }
  }

  /**
   * Unmounts the component (internal use)
   */
  async _unmount(): Promise<void> {
    await this.unmountChildren();
    if (!this.metadata.mounted) {
      this._disposeResources();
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
    } finally {
      // Managed timers and subscriptions never outlive the component
      this._disposeResources();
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
      return this.wrapWithComponentId(this._renderTracked());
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

  // ===== Recovery & persistence (scaling / deploy) =====
  //
  // Set `static persist = true` on a component class to have its state saved
  // to the server's StateStore after every render and restored when the
  // component is re-mounted after a restart or on another node.

  /**
   * Serializable snapshot of the state to persist. Override to persist only
   * part of the state; the result must survive JSON round-tripping.
   */
  protected serializeState(): unknown {
    return this.state;
  }

  /**
   * Restores a snapshot produced by serializeState(). Called after mount() and
   * before the first render of a recovered component. Default: shallow merge.
   */
  protected restoreState(saved: unknown): void {
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      this.state = { ...this.state, ...(saved as LiveViewState) };
    }
  }

  /** JSON of serializeState() (internal use, called by the server). */
  _snapshotState(): string {
    return JSON.stringify(this.snapshotTree());
  }

  /** Applies a JSON snapshot (internal use, called by the server). */
  _restoreState(json: string): void {
    this.restoreTree(JSON.parse(json));
  }

  /**
   * serializeState(), plus the children's snapshots (by id) when there are
   * children. Without children the format is exactly serializeState().
   */
  private snapshotTree(): unknown {
    const state = this.serializeState();
    if (this._children.size === 0) return state;
    const children: Record<string, unknown> = {};
    for (const [key, { instance }] of this._children) {
      children[key] = instance.snapshotTree();
    }
    return { [TREE_MARKER]: 1, state, children };
  }

  private restoreTree(saved: unknown): void {
    const tree = saved as { [TREE_MARKER]?: unknown; state?: unknown; children?: unknown } | null;
    if (
      tree &&
      typeof tree === 'object' &&
      tree[TREE_MARKER] === 1 &&
      tree.children &&
      typeof tree.children === 'object'
    ) {
      this.restoreState(tree.state);
      this._pendingChildSnapshots = { ...(tree.children as Record<string, unknown>) };
      return;
    }
    this.restoreState(saved);
  }

  /**
   * Re-uses the id of a component being recovered from a signed mount
   * descriptor (internal use, called by the server before mount).
   */
  _adoptComponentId(componentId: ComponentId): void {
    if (this.metadata.mounted) {
      throw new Error('Cannot change the id of a mounted component');
    }
    (this as unknown as { componentId: ComponentId }).componentId = componentId;
    this.metadata.componentId = componentId;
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
    return addRootAttributes(html, () => attrs);
  }

  // ===== Composition: stateful children =====

  /**
   * Renders a stateful child component. Call it in `render()`:
   *
   *   ${this.state.todos.map(t =>
   *     this.child(TodoItem, { id: t.id, todo: t, onRemove: id => this.remove(id) })
   *   )}
   *
   * - `props.id` is required and unique among this component's children. The
   *   same id on the next render reuses the instance (its state survives) with
   *   the new props; an id no longer rendered is unmounted after the render.
   * - Events flow up through callback props (`onRemove` above).
   * - `slots` fills the child's `this.slot()` (`default`) and named slots;
   *   `ts-on:` handlers in slot content belong to this component.
   */
  protected child<P extends object, S extends string = 'default'>(
    Component: LiveComponentClass<P, S>,
    props: P & ChildKey,
    slots?: Slots<S>
  ): Html {
    const seen = this._seenChildren;
    if (!seen) {
      throw new Error('child() can only be called while render() runs');
    }
    if (typeof Component !== 'function' || !(Component.prototype instanceof LiveComponent)) {
      throw new Error('child() takes a class that extends LiveComponent');
    }
    const id = (props as Partial<ChildKey> | undefined)?.id;
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
      throw new Error(`child(${Component.name}) needs a non-empty string or number \`id\` prop`);
    }
    // URI-encoded, and no quotes, so it is safe in paths and attribute values
    const key = encodeURIComponent(String(id)).replace(/'/g, '%27');
    if (seen.has(key)) {
      throw new Error(
        `Duplicate child id ${JSON.stringify(String(id))} in ${this.constructor.name}.render()`
      );
    }
    seen.add(key);

    let entry = this._children.get(key);
    if (entry && entry.Component !== Component) {
      // Same id, different class: a different component
      this._children.delete(key);
      LiveView.unmountChild(entry.instance);
      entry = undefined;
    }
    if (entry) {
      entry.instance._setChildProps(props);
    } else {
      const instance = new Component(props);
      instance._attachToParent(this, this._childPath ? `${this._childPath}/${key}` : key);
      const snapshot = this._pendingChildSnapshots?.[key];
      if (this._pendingChildSnapshots) delete this._pendingChildSnapshots[key];
      instance._mountAsChild(snapshot);
      entry = { Component, instance };
      this._children.set(key, entry);
    }
    return raw(entry.instance._renderAsChild(slots ?? {}));
  }

  /**
   * Runs render() while tracking which children it renders, then unmounts
   * the children it no longer renders. Nothing is unmounted if render throws
   * (internal use).
   */
  _renderTracked(): string {
    const seen = new Set<string>();
    const outer = this._seenChildren;
    this._seenChildren = seen;
    let out: string;
    try {
      out = String(this.render());
    } finally {
      this._seenChildren = outer;
    }
    for (const [key, { instance }] of this._children) {
      if (!seen.has(key)) {
        this._children.delete(key);
        LiveView.unmountChild(instance);
      }
    }
    // Snapshots of children the first render did not re-create are stale
    this._pendingChildSnapshots = undefined;
    return out;
  }

  /** Path of this component from its root ('' for a root LiveView; internal). */
  _getChildPath(): string {
    return this._childPath;
  }

  /** Wires a new child to its parent (internal, called by child()). */
  _attachToParent(parent: LiveView, path: string): void {
    this._childPath = path;
    // setState in the child re-renders the root (through each ancestor's host)
    this._attachHost({
      requestRender: () => parent._host?.requestRender(parent.componentId),
      get pubsub(): PubSubAdapter {
        return parent.requireHost('subscribe').pubsub;
      }
    });
    this._setHookPushSink((name, payload) => parent.pushEvent(name, payload));
  }

  private async unmountChildren(): Promise<void> {
    const children = [...this._children.values()];
    this._children.clear();
    for (const { instance } of children) {
      try {
        await instance._unmount();
      } catch (error) {
        console.error(`Error unmounting child component ${instance.componentId}:`, error);
      }
    }
  }

  private static unmountChild(instance: LiveView): void {
    void instance._unmount().catch(error => {
      console.error(`Error unmounting child component ${instance.componentId}:`, error);
    });
  }
}

/**
 * A stateful child component, rendered by a parent with `this.child(...)`.
 * It has its own state, `@Event()` handlers, timers and subscriptions, and
 * lives (in the same process and render) as long as its parent keeps
 * rendering its `id`. `P` types its props, `S` names its slots.
 *
 *   class TodoItem extends LiveComponent<{ todo: Todo; onRemove: (id: string) => void }> {
 *     mount() { this.setState({ editing: false }); }
 *     render() {
 *       return html`<li>${this.props.todo.text}<button ts-on:click="remove">×</button></li>`;
 *     }
 *     @Event() remove() { this.props.onRemove(this.props.todo.id); }
 *   }
 *
 * See docs/design/composition.md.
 */
export abstract class LiveComponent<
  P extends object = object,
  S extends string = 'default'
> extends LiveView {
  /** The props from the parent's latest render (replaced on every render). */
  declare protected props: Readonly<P & ChildKey>;
  // Type-only markers so child() can infer P and S from the class
  declare readonly __livetsProps?: P;
  declare readonly __livetsSlots?: S;
  private _slotContent?: Slots<S>;
  private _slotNonce = 0;
  private _slotNames: string[] = [];

  constructor(props: P & ChildKey) {
    super(props as unknown as ComponentProps);
    if (!props || typeof props !== 'object') {
      throw new Error(`${new.target.name} needs props with an \`id\``);
    }
  }

  /**
   * Called once, synchronously, when the parent first renders this child's
   * id. `this.props` is already set, so seed local state from it here. It
   * must not be async: load data in the parent and pass it down.
   */
  mount(): void {}

  /**
   * The content the parent passed for slot `name` (default: `'default'`), or
   * an empty string. Handlers (`ts-on:`) in it belong to the parent.
   */
  protected slot(name: S = 'default' as S): Html {
    if (!this._slotContent) return raw('');
    let index = this._slotNames.indexOf(name);
    if (index === -1) index = this._slotNames.push(name) - 1;
    return raw(`<!--livets-slot:${this._slotNonce}:${index}-->`);
  }

  /** True if the parent passed non-empty content for slot `name`. */
  protected hasSlot(name: S = 'default' as S): boolean {
    const value = this._slotContent?.[name];
    return value !== undefined && value !== null && value !== false && String(value) !== '';
  }

  /** Replaces the props on a re-render by the parent (internal use). */
  _setChildProps(props: P & ChildKey): void {
    this.props = props;
  }

  /** Mounts the child synchronously, inside its parent's render (internal use). */
  _mountAsChild(snapshot: unknown): void {
    let result: unknown;
    try {
      result = this.mount();
      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>).then(undefined, () => {});
        throw new Error(
          `${this.constructor.name}.mount() must be synchronous: load data in the parent and pass it as props`
        );
      }
      if (snapshot !== undefined) this._restoreState(JSON.stringify(snapshot));
    } catch (error) {
      this._disposeResources();
      throw error;
    }
    this.metadata.mounted = true;
  }

  /**
   * Renders the child for its parent's markup (internal use): scopes its
   * `ts-on:` handlers to it, then fills its slots (whose handlers stay with
   * the parent) and marks its root element.
   */
  _renderAsChild(slots: Slots<S>): string {
    const path = this._getChildPath();
    const nonce = ++slotNonceCounter;
    const outerContent = this._slotContent;
    const outerNonce = this._slotNonce;
    this._slotContent = slots;
    this._slotNonce = nonce;
    this._slotNames = [];
    let out: string;
    try {
      out = this.renderOwn();
    } finally {
      this._slotContent = outerContent;
      this._slotNonce = outerNonce;
    }
    out = out.replace(EVENT_ATTR_VALUE, (match, prefix: string, dq?: string, sq?: string) => {
      const value = dq ?? sq ?? '';
      // '' is not a handler; '@...' was already scoped by a nested child
      if (value === '' || value.startsWith('@')) return match;
      const quote = dq !== undefined ? '"' : "'";
      return `${prefix}${quote}@${path}:${value}${quote}`;
    });
    const names = this._slotNames;
    out = out.replace(
      new RegExp(`<!--livets-slot:${nonce}:(\\d+)-->`, 'g'),
      (_m, index: string) => {
        const name = names[Number(index)] as S;
        return String(html`${slots[name]}`);
      }
    );
    return addRootAttributes(out, rest => {
      let attrs = ` data-livets-child="${escapeHtml(path)}"`;
      if (!/\sts-key\s*=/.test(rest)) attrs += ` ts-key="${escapeHtml(path)}"`;
      return attrs;
    });
  }

  private renderOwn(): string {
    if (!this.isMounted()) {
      throw new Error(`Cannot render unmounted child component ${this.getComponentId()}`);
    }
    return this._renderTracked();
  }
}

/**
 * Adds attributes to the first element of `markup`, or wraps it in a `<div>`
 * if it does not start with an element. `attrs` gets the root tag's
 * existing attribute text.
 */
function addRootAttributes(markup: string, attrs: (existing: string) => string): string {
  if (!ROOT_TAG.test(markup)) {
    return `<div${attrs('')}>${markup}</div>`;
  }
  // Function replacer so '$' sequences in values are never interpreted
  return markup.replace(ROOT_TAG, (_m, ws, tag, rest: string) =>
    rest.endsWith('/')
      ? `${ws}<${tag}${rest.slice(0, -1)}${attrs(rest)} />`
      : `${ws}<${tag}${rest}${attrs(rest)}>`
  );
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
