/**
 * LiveView base class - The foundation for all LiveTS components
 */

import { randomUUID } from 'crypto';
import { escapeHtml } from './utils';
import { getDecoratedEventMethod } from './decorators';
import type { PubSubAdapter, PubSubHandler, Unsubscribe } from './pubsub';
import type { Presence, PresenceDiff, PresenceEntry } from './presence';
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
  'handleUpload',
  'onPresenceDiff'
]);

const MAX_EVENT_NAME_LENGTH = 128;

/**
 * What a component needs from the server that renders it (internal; set by
 * LiveTSServer before mount). Lets state changes made outside a client event
 * (timers, pub/sub, async callbacks) re-render and push patches.
 */
export interface LiveViewHost {
  /** Schedules a re-render + patch push for a component (batched, queued). */
  requestRender(componentId: string): void;
  readonly pubsub: PubSubAdapter;
  readonly presence: Presence;
}

interface PresenceTrack {
  key: string;
  meta: object;
  /** Set once applied to the tracker (from the first join on). */
  ref?: string;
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
  // ----- Presence -----
  private _presenceTracks: Map<string, PresenceTrack> = new Map();
  private _presenceWatches: Map<string, () => void> = new Map();
  private _joined = false;
  private uploadConfigs: Map<string, ResolvedUploadConfig> = new Map();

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

  // ===== Presence =====

  /**
   * Marks this component (one browser tab) present in `topic` under `key`
   * (e.g. a user id) with `meta` (a small JSON object, e.g. a name). Several
   * tabs of one user track the same key: `presence()` lists one entry with
   * several metas. Calling it again for the same topic replaces key and meta.
   * Takes effect when a browser first joins the component (not during the
   * HTTP render), and is released when the component unmounts. The component
   * re-renders when the topic's presence changes. Throws for an invalid
   * topic/key or an oversized meta. See docs/design/presence.md.
   */
  protected track<M extends object>(topic: string, key: string, meta: M = {} as M): void {
    if (!this.canAcquireResource('track')) return;
    const presence = this.requireHost('track').presence;
    // Validate now, so mistakes surface in mount() rather than at join time
    presence.validate(topic, key, meta);
    const previous = this._presenceTracks.get(topic);
    if (previous?.ref) presence.untrack(previous.ref);
    const entry: PresenceTrack = { key, meta };
    this._presenceTracks.set(topic, entry);
    this.watchPresenceTopic(topic);
    if (this._joined) this.applyTrack(topic, entry);
  }

  /** Stops tracking this component in `topic` (it keeps re-rendering on changes). */
  protected untrack(topic: string): void {
    const entry = this._presenceTracks.get(topic);
    if (!entry) return;
    this._presenceTracks.delete(topic);
    if (entry.ref) this._host?.presence.untrack(entry.ref);
  }

  /**
   * Who is present in `topic`: one entry per key, oldest first, each with the
   * metas of its connections (plus `presenceRef` and `onlineAt`). Includes
   * every node. Reading a topic makes this component re-render when it changes.
   */
  protected presence<M extends object = Record<string, unknown>>(
    topic: string
  ): PresenceEntry<M>[] {
    const presence = this.requireHost('presence').presence;
    if (!this._disposed) this.watchPresenceTopic(topic);
    return presence.list<M>(topic);
  }

  /**
   * Optional: called with what changed in a watched topic (coalesced: one call
   * per topic per batch window, however many joins/leaves it holds), just
   * before the component re-renders. `diff.joined` / `diff.left` list keys
   * that came online / went offline.
   */
  onPresenceDiff?(topic: string, diff: PresenceDiff<any>): void | Promise<void>;

  private watchPresenceTopic(topic: string): void {
    if (this._presenceWatches.has(topic)) return;
    const stop = this.requireHost('presence').presence.watch(topic, diff => {
      if (this._disposed) return;
      if (this.onPresenceDiff) {
        this.runGuarded(`onPresenceDiff for '${topic}'`, () => this.onPresenceDiff!(topic, diff));
      }
      if (this.metadata.mounted) this._host?.requestRender(this.componentId);
    });
    this._presenceWatches.set(topic, stop);
  }

  private applyTrack(topic: string, entry: PresenceTrack): void {
    try {
      entry.ref = this.requireHost('track').presence.track(topic, entry.key, entry.meta);
    } catch (error) {
      console.error(
        `Presence: could not track component ${this.componentId} in '${topic}':`,
        error
      );
    }
  }

  /**
   * A browser joined this component (internal use, called by the server).
   * Applies the presence tracked so far; later calls do nothing.
   */
  _markJoined(): void {
    if (this._joined || this._disposed) return;
    this._joined = true;
    for (const [topic, entry] of this._presenceTracks) {
      if (!entry.ref) this.applyTrack(topic, entry);
    }
  }

  /** Number of live managed timers and subscriptions (diagnostics; internal). */
  _resourceCounts(): { timers: number; subscriptions: number; presences: number } {
    return {
      timers: this._timers.size,
      subscriptions: this._subscriptions.size,
      presences: this._presenceTracks.size
    };
  }

  /** Connects the component to the server that renders it (internal use). */
  _attachHost(host: LiveViewHost): void {
    this._host = host;
  }

  /** Clears every managed timer and subscription; idempotent (internal use). */
  _disposeResources(): void {
    this._disposed = true;
    for (const handle of this._timers) {
      clearTimeout(handle);
      clearInterval(handle);
    }
    this._timers.clear();
    const presence = this._host?.presence;
    for (const entry of this._presenceTracks.values()) {
      if (entry.ref) presence?.untrack(entry.ref);
    }
    this._presenceTracks.clear();
    for (const stop of this._presenceWatches.values()) stop();
    this._presenceWatches.clear();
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
    return JSON.stringify(this.serializeState());
  }

  /** Applies a JSON snapshot (internal use, called by the server). */
  _restoreState(json: string): void {
    this.restoreState(JSON.parse(json));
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
