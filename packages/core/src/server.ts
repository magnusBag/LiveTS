/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono, type Context } from 'hono';
import { readFileSync } from 'fs';
import { LiveView, type LiveViewHost } from './live-view';
import { InMemoryPubSub, type PubSubAdapter, type PubSubHandler, type Unsubscribe } from './pubsub';
import { renderLayout } from './renderer';
import { createJoinToken, generateServerSecret, verifyJoinToken } from './join-token';
import type { ServerOptions, ComponentProps, RenderOptions, EventPayload } from './types';
import {
  parseClientFrame,
  encodePatchFrame,
  encodeHookFrame,
  encodeNavigateFrame,
  RELOAD_FRAME,
  type ClientFrame
} from './protocol';

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 10_000;

// Import the Rust core engine types
import type { LiveTsEngine, LiveTsWebSocketBroker } from '@magnusbag/livets-rust-core';

// Import the Rust core engine
let LiveTSEngine: typeof LiveTsEngine | null;
let LiveTSWebSocketBroker: typeof LiveTsWebSocketBroker | null;
try {
  // Optional native module: loaded with require so a missing binary is not fatal
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rustCore = require('@magnusbag/livets-rust-core');
  LiveTSEngine = rustCore.LiveTsEngine; // Note: lowercase 's' in generated binding
  LiveTSWebSocketBroker = rustCore.LiveTsWebSocketBroker;
} catch (error) {
  console.warn('Rust core not available, using fallback JavaScript implementation');
  LiveTSEngine = null;
  LiveTSWebSocketBroker = null;
}

export class LiveTSServer {
  private components: Map<string, new (props?: ComponentProps) => LiveView> = new Map();
  private activeComponents: Map<string, LiveView> = new Map();
  // HTML snapshots for diffing; only used when the Rust engine (and its cache) is absent
  private componentHtmlCache: Map<string, string> = new Map();
  private rustEngine?: LiveTsEngine;
  // Rust WS broker
  private rustBroker?: LiveTsWebSocketBroker;
  private connectionComponents: Map<string, Set<string>> = new Map();
  // componentId -> connectionId that joined it (with a valid join token)
  private componentConnection: Map<string, string> = new Map();
  // componentId -> timer that reaps it if it isn't (re)joined in time
  private reapTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  // componentId -> tail of the per-component event queue (serializes events)
  private eventQueues: Map<string, Promise<void>> = new Map();
  // componentId -> hook pushes made while one of its events is running (sent after its patch)
  private hookPushBuffers: Map<string, string[]> = new Map();
  private readonly secret: string | Buffer;
  private readonly joinTimeoutMs: number;
  private readonly reconnectGraceMs: number;
  private port: number;
  private host: string;
  private app: Hono;
  private wsPort: number;
  private wsPublicUrl?: string;
  private allowedOrigins?: string[];
  // ----- Server-initiated updates -----
  private readonly pubsub: PubSubAdapter;
  // componentIds whose server-initiated render is scheduled but not started yet
  private pendingRenders: Set<string> = new Set();
  // componentIds currently running a client event (its own render covers setState)
  private componentsInEvent: Set<string> = new Set();
  // componentIds that have been joined at least once (a later join is a reconnect)
  private everJoined: Set<string> = new Set();
  private readonly liveViewHost: LiveViewHost;

  constructor(options: ServerOptions) {
    this.port = options.port ?? 3000;
    this.host = options.host ?? 'localhost';
    this.app = options.app;
    this.wsPort = options.wsPort ?? this.port + 1;
    this.wsPublicUrl = options.wsPublicUrl;
    this.allowedOrigins = options.allowedOrigins;
    this.secret = options.secret ?? generateServerSecret();
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
    this.reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.pubsub = options.pubsub ?? new InMemoryPubSub();
    this.liveViewHost = {
      requestRender: componentId => this.requestRender(componentId),
      pubsub: this.pubsub
    };

    // Initialize Rust engine/broker if available
    if (LiveTSEngine) {
      this.rustEngine = new LiveTSEngine();
    } else {
      console.log('📝 Using JavaScript fallback for DOM manipulation');
    }

    // Initialize Rust broker if available
    if (LiveTSWebSocketBroker) {
      try {
        this.rustBroker = new LiveTSWebSocketBroker();
        this.rustBroker.setEventHandler((...args: any[]) => {
          // Handle broker events from Rust
          const evtJson = args[1];
          this.handleBrokerEvent(evtJson);
        });
        this.setupWebSocketServer();
      } catch (error) {
        console.error('Failed to initialize Rust broker:', error);
        this.rustBroker = undefined;
      }
    } else {
      console.log('📝 Rust broker not available, will use Node.js WebSocket fallback');
    }

    this.setupMiddleware();
  }

  /**
   * Registers a LiveView component with a simple path-based route
   */
  registerComponent<T extends LiveView>(
    path: string,
    ComponentClass: new (props?: ComponentProps) => T,
    options?: RenderOptions
  ): void {
    this.registerSimpleComponent(path, ComponentClass, options);
  }

  private registerSimpleComponent<T extends LiveView>(
    path: string,
    ComponentClass: new (props?: ComponentProps) => T,
    options?: RenderOptions
  ): void {
    this.components.set(path, ComponentClass);

    this.app.get(path, async c => {
      try {
        const props = this.extractPropsFromContext(c);
        const component = new ComponentClass(props);
        const componentId = component.getComponentId();
        component._setJoinToken(createJoinToken(this.secret, componentId));
        this.attachHookPushSink(component);
        component._attachHost(this.liveViewHost);

        // Mount the component
        await component._mount();

        // Render the component
        let html: string;
        try {
          html = component._render();
        } catch (e) {
          await component._unmount().catch(() => {});
          throw e;
        }

        // Store active component; reap it if no client joins it in time
        this.activeComponents.set(componentId, component);
        this.scheduleReap(componentId, this.joinTimeoutMs);

        // Cache the initial HTML for diffing
        this.setCachedHtml(componentId, html);

        // Same mount + token path for both; caches must key on the nav header.
        c.header('Vary', 'X-LiveTS-Nav');
        if (c.req.header(LiveTSServer.NAV_HEADER) === '1') {
          return this.navResponse(c, html, options);
        }

        const fullHtml = this.wrapInLayout(html, options);

        return c.html(fullHtml);
      } catch (error) {
        console.error(`Error rendering component for ${path}:`, error);
        return c.text('Internal Server Error', 500 as any);
      }
    });
  }

  async close(): Promise<void> {
    for (const timer of this.reapTimers.values()) {
      clearTimeout(timer);
    }
    this.reapTimers.clear();

    if (this.rustBroker) {
      try {
        await this.rustBroker.stop();
      } catch (e) {
        console.error('Failed to stop Rust broker:', e);
      }
    }

    // Clean up active components
    for (const componentId of [...this.activeComponents.keys()]) {
      await this.destroyComponent(componentId);
    }
    this.activeComponents.clear();
    this.componentHtmlCache.clear();
    this.componentConnection.clear();
    this.connectionComponents.clear();
    this.eventQueues.clear();
    this.hookPushBuffers.clear();
    this.pendingRenders.clear();
    this.componentsInEvent.clear();
    this.everJoined.clear();
  }

  /**
   * Binds a rendered component to a WebSocket connection.
   * Called for join frames: ["j", componentId, joinToken].
   * Returns true if the token is valid for the component and it was bound.
   * An unknown component (e.g. after a server restart) makes the client reload.
   */
  async handleJoin(connectionId: string, componentId: string, token: string): Promise<boolean> {
    if (typeof connectionId !== 'string' || typeof componentId !== 'string') {
      return false;
    }
    if (!this.activeComponents.has(componentId)) {
      this.send(connectionId, RELOAD_FRAME);
      return false;
    }
    if (!verifyJoinToken(this.secret, componentId, token)) {
      console.warn(`Rejected join for component ${componentId.slice(0, 64)}: invalid token`);
      return false;
    }
    const boundTo = this.componentConnection.get(componentId);
    if (boundTo !== undefined && boundTo !== connectionId) {
      // Already driven by another live connection
      console.warn(
        `Rejected join for component ${componentId}: already joined by another connection`
      );
      return false;
    }
    const alreadyBound = boundTo === connectionId;

    this.clearReap(componentId);
    this.componentConnection.set(componentId, connectionId);
    let set = this.connectionComponents.get(connectionId);
    if (!set) {
      set = new Set();
      this.connectionComponents.set(connectionId, set);
    }
    set.add(componentId);

    if (!alreadyBound) {
      // Bring the client up to date with state changed while it was not joined
      const reconnect = this.everJoined.has(componentId);
      this.everJoined.add(componentId);
      await this.enqueueComponentTask(componentId, 'join sync', () =>
        this.syncJoinedClient(connectionId, componentId, reconnect)
      );
    }
    return true;
  }

  /**
   * Destroys a component the client navigated away from (`["l", componentId]`).
   * Only the connection that joined the component may leave it; anything else
   * is ignored. Returns true if the component was destroyed.
   */
  async handleLeave(connectionId: string, componentId: string): Promise<boolean> {
    if (
      typeof componentId !== 'string' ||
      this.componentConnection.get(componentId) !== connectionId
    ) {
      return false;
    }
    await this.destroyComponent(componentId);
    return true;
  }

  /**
   * Handles a client event for a component. The component must have been joined
   * on this connection (see handleJoin); otherwise the event is dropped.
   * Events for the same component are processed strictly one at a time.
   * The resulting patch frame is sent to the connection via the broker.
   */
  handleClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload
  ): Promise<void> {
    if (typeof componentId === 'string' && !this.activeComponents.has(componentId)) {
      this.send(connectionId, RELOAD_FRAME);
      return Promise.resolve();
    }
    if (
      typeof componentId !== 'string' ||
      typeof eventName !== 'string' ||
      this.componentConnection.get(componentId) !== connectionId
    ) {
      console.warn(
        `Rejected event for component ${String(componentId).slice(0, 64)}: not joined on connection ${connectionId}`
      );
      return Promise.resolve();
    }

    return this.enqueueComponentTask(componentId, `event '${eventName}'`, () =>
      this.withHookPushBuffer(componentId, () =>
        this.runClientEvent(connectionId, componentId, eventName, payload ?? {})
      )
    );
  }

  /**
   * Appends a task to a component's queue. Client events, server-initiated
   * renders and join syncs all go through it, so they never interleave.
   * The returned promise never rejects.
   */
  private enqueueComponentTask(
    componentId: string,
    label: string,
    task: () => Promise<void>
  ): Promise<void> {
    const previous = this.eventQueues.get(componentId) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.catch(e => {
      console.error(`Error processing ${label} for component ${componentId}:`, e);
    });
    this.eventQueues.set(componentId, tail);
    void tail.then(() => {
      if (this.eventQueues.get(componentId) === tail) {
        this.eventQueues.delete(componentId);
      }
    });
    return tail;
  }

  // ===== Client hooks (JS interop) =====

  /**
   * Handles a client hook event (`["h", componentId, eventName, payload]`,
   * sent by `this.pushEvent()` inside a client hook). It takes exactly the
   * same path as a DOM event: the connection must have joined the component,
   * `eventName` must be an allowlisted handler (`@Event()`, `static events`
   * or `this.on()`), and it runs in the component's event queue followed by
   * a re-render and patch. The handler receives the hook's payload as-is
   * (any JSON value; `null` arrives as `{}`).
   */
  handleHookEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: unknown
  ): Promise<void> {
    return this.handleClientEvent(connectionId, componentId, eventName, payload as EventPayload);
  }

  /** Wires `LiveView.pushEvent()` of a component to this server. */
  private attachHookPushSink(component: LiveView): void {
    const componentId = component.getComponentId();
    component._setHookPushSink((name, payload) => this.pushHookEvent(componentId, name, payload));
  }

  /**
   * Sends `["h", componentId, name, payload]` to the connection that joined
   * the component. While one of the component's events is being handled the
   * push is held back and sent right after that event's patch frame. A push
   * for a component that is not joined (before the first join, or while its
   * client is reconnecting) is dropped: render initial widget data into the
   * HTML instead.
   */
  private pushHookEvent(componentId: string, name: string, payload: unknown): void {
    if (typeof name !== 'string' || name === '') {
      throw new Error('pushEvent: event name must be a non-empty string');
    }
    const frame = encodeHookFrame(componentId, name, payload);
    const buffer = this.hookPushBuffers.get(componentId);
    if (buffer) {
      buffer.push(frame);
      return;
    }
    // Outside an event (timer, pub/sub handler): not joined now means dropped.
    // Otherwise go through the component's queue one microtask later, so a
    // render requested by a setState just before this push (queued on a
    // microtask too) is sent first. Only send to the connection joined at push
    // time; a push must not reach a later (re)joined connection.
    const connectionId = this.componentConnection.get(componentId);
    if (connectionId === undefined) return;
    queueMicrotask(() => {
      void this.enqueueComponentTask(componentId, 'hook push', async () => {
        if (this.componentConnection.get(componentId) === connectionId) {
          this.send(connectionId, frame);
        }
      });
    });
  }

  /** Runs one queued event, then flushes the hook pushes it made. */
  private async withHookPushBuffer(componentId: string, run: () => Promise<void>): Promise<void> {
    const buffer: string[] = [];
    this.hookPushBuffers.set(componentId, buffer);
    try {
      await run();
    } finally {
      if (this.hookPushBuffers.get(componentId) === buffer) {
        this.hookPushBuffers.delete(componentId);
      }
      const connectionId = this.componentConnection.get(componentId);
      if (connectionId !== undefined) {
        for (const frame of buffer) this.send(connectionId, frame);
      }
    }
  }

  // ===== Server-initiated updates: pub/sub =====

  /**
   * Publishes `payload` to every subscriber of `topic` through the configured
   * PubSubAdapter. Usable outside components, e.g. from an HTTP route.
   */
  async broadcast(topic: string, payload: unknown): Promise<void> {
    await this.pubsub.publish(topic, payload);
  }

  /** Subscribes outside a component (e.g. for logging); returns the unsubscribe function. */
  subscribe(topic: string, handler: PubSubHandler): Unsubscribe | Promise<Unsubscribe> {
    return this.pubsub.subscribe(topic, handler);
  }

  /** The PubSubAdapter this server uses (the in-memory default unless `pubsub` was given). */
  getPubSub(): PubSubAdapter {
    return this.pubsub;
  }

  /**
   * Gets server statistics
   */
  getStats() {
    return {
      activeComponents: this.activeComponents.size,
      registeredRoutes: this.components.size,
      wsConnections: this.rustBroker?.connectionCount ?? 0,
      ...this.getResourceStats()
    };
  }

  /** Managed timers and pub/sub subscriptions held by live components. */
  private getResourceStats(): { timers: number; subscriptions: number } {
    let timers = 0;
    let subscriptions = 0;
    for (const component of this.activeComponents.values()) {
      const counts = component._resourceCounts();
      timers += counts.timers;
      subscriptions += counts.subscriptions;
    }
    return { timers, subscriptions };
  }

  // ===== Private Methods =====

  // ----- HTML cache (single source of truth: Rust ComponentCache if present, else a Map) -----

  private getCachedHtml(componentId: string): string | undefined {
    if (this.rustEngine) {
      return this.rustEngine.getCachedHtml(componentId) ?? undefined;
    }
    return this.componentHtmlCache.get(componentId);
  }

  private setCachedHtml(componentId: string, html: string): void {
    if (this.rustEngine) {
      this.rustEngine.cacheComponentHtml(componentId, html);
    } else {
      this.componentHtmlCache.set(componentId, html);
    }
  }

  private deleteCachedHtml(componentId: string): void {
    if (this.rustEngine) {
      this.rustEngine.removeComponentCache(componentId);
    } else {
      this.componentHtmlCache.delete(componentId);
    }
  }

  private setupMiddleware(): void {
    // LiveTS connector script - serve the built client
    this.app.get('/livets/connector.js', c => {
      c.header('Content-Type', 'application/javascript');
      try {
        return c.text(this.generateConnectorScript());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return c.text(`console.error(${JSON.stringify(message)});`, 500 as any);
      }
    });
  }

  private setupWebSocketServer(): void {
    // If Rust broker is available, start it on a dedicated WebSocket port
    if (!this.rustBroker) {
      throw new Error('Rust broker is not available');
    }
    // Dedicated WebSocket port; throws (instead of crashing Node) if it is in use
    const boundPort = this.rustBroker.listen(this.host, this.wsPort, {
      path: LiveTSServer.WS_PATH,
      allowedOrigins: this.getBrokerAllowedOrigins()
    });
    this.wsPort = boundPort;
    console.log(
      `🦀 Rust WebSocket broker listening on ws://${this.host}:${boundPort}${LiveTSServer.WS_PATH}`
    );
  }

  private static readonly WS_PATH = '/livets-ws';

  /**
   * Origins the broker accepts. `undefined` lets the broker fall back to a
   * same-host check (Origin hostname must equal the Host header's hostname).
   */
  private getBrokerAllowedOrigins(): string[] | undefined {
    if (this.allowedOrigins) return this.allowedOrigins;
    const wildcardHosts = ['0.0.0.0', '::', '[::]', ''];
    if (this.wsPublicUrl || wildcardHosts.includes(this.host)) return undefined;
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'];
    const hosts = loopback.includes(this.host) ? ['localhost', '127.0.0.1', '[::1]'] : [this.host];
    return hosts.flatMap(h => {
      const hostPart = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
      return [`http://${hostPart}:${this.port}`, `https://${hostPart}:${this.port}`];
    });
  }

  private async handleBrokerEvent(evtJson: string): Promise<void> {
    try {
      // Handle empty or null JSON strings
      if (!evtJson || evtJson.trim() === '' || evtJson === 'null') {
        console.warn('⚠️  Received empty or null event JSON:', evtJson);
        return;
      }

      const evt = JSON.parse(evtJson);

      // Additional null check after parsing
      if (!evt || typeof evt !== 'object') {
        console.warn('⚠️  Parsed event is null or not an object:', evt);
        return;
      }

      if (!evt.type) {
        console.warn('⚠️  Event missing type property:', evt);
        return;
      }

      switch (evt.type) {
        case 'Connected':
          // Optionally handle new connections
          break;
        case 'Message':
          await this.handleClientFrame(evt.connection_id as string, evt.data as string);
          break;
        case 'Closed':
          // Unbind (and later reap) components joined on this connection
          this.handleConnectionClosed(evt.connection_id as string);
          break;
      }
    } catch (e) {
      console.error('Error in broker event handler:', e);
    }
  }

  /**
   * Single entry point for every client→server frame (wire protocol v2).
   */
  private async handleClientFrame(connectionId: string, raw: string): Promise<void> {
    let frame: ClientFrame;
    try {
      frame = this.parseFrame(raw);
    } catch (e) {
      console.warn('Dropping malformed client frame:', e instanceof Error ? e.message : e);
      return;
    }

    switch (frame.kind) {
      case 'p':
        return;
      case 'j':
        await this.handleJoin(connectionId, frame.componentId, frame.token);
        return;
      case 'e':
        await this.handleClientEvent(connectionId, frame.componentId, frame.eventName, {
          type: frame.eventName,
          target: {
            tagName: frame.tagName.toLowerCase(),
            value: frame.value,
            checked: frame.checked,
            dataset: {}
          }
        });
        return;
      case 'h':
        await this.handleHookEvent(connectionId, frame.componentId, frame.eventName, frame.payload);
        return;
      case 'l':
        await this.handleLeave(connectionId, frame.componentId);
        return;
    }
  }

  /** Decodes a frame in Rust when available, else in TS; both return the same shape. */
  private parseFrame(raw: string): ClientFrame {
    if (this.rustEngine) {
      return JSON.parse(this.rustEngine.parseClientFrame(raw)) as ClientFrame;
    }
    return parseClientFrame(raw);
  }

  /** Runs one queued event: handler → render → diff → send. */
  private async runClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload
  ): Promise<void> {
    // Re-check: the component may have been destroyed/unbound while queued
    if (this.componentConnection.get(componentId) !== connectionId) {
      return;
    }
    const component = this.activeComponents.get(componentId);
    if (!component) return;

    const oldHtml = this.getCachedHtml(componentId) ?? component._render();

    let newHtml: string;
    // setState inside the handler is covered by this render; no extra push
    this.componentsInEvent.add(componentId);
    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
      newHtml = component._render();
    } catch (e) {
      console.error(`Error handling event '${eventName}' for component ${componentId}:`, e);
      component._takeNavigation(); // a failed handler does not navigate
      return;
    } finally {
      this.componentsInEvent.delete(componentId);
    }

    this.setCachedHtml(componentId, newHtml);

    const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
    if (message) {
      this.send(connectionId, message);
    }
    this.flushNavigation(connectionId, component);
  }

  // ----- Navigation -----

  /** Request header the client sets when it fetches a page for live navigation. */
  private static readonly NAV_HEADER = 'X-LiveTS-Nav';

  /**
   * Live-navigation payload: just the rendered component(s) and what the client
   * needs to swap them in, instead of the full layout. The client falls back
   * to a full page load unless it gets this exact shape (`livets: 1`).
   */
  private navResponse(c: Context, html: string, options?: RenderOptions): Response {
    c.header('Cache-Control', 'no-store');
    return c.json({
      livets: 1,
      title: options?.title ?? 'LiveTS App',
      html,
      styles: options?.styles ?? [],
      scripts: options?.scripts ?? []
    });
  }

  /** Sends a navigation the component requested (navigate/redirect), after its patches. */
  private flushNavigation(connectionId: string, component: LiveView): void {
    const nav = component._takeNavigation();
    if (nav) this.send(connectionId, encodeNavigateFrame(nav));
  }

  // ===== Server-initiated updates: rendering outside client events =====

  /**
   * Called by LiveView#setState. Outside a client event, on a joined
   * component, schedules one render (batched per microtask and coalesced
   * until it starts) on the component's queue.
   */
  private requestRender(componentId: string): void {
    if (this.componentsInEvent.has(componentId)) return;
    if (!this.activeComponents.has(componentId)) return;
    // Not joined (yet, or during the reconnect grace period): the join syncs it
    if (!this.componentConnection.has(componentId)) return;
    if (this.pendingRenders.has(componentId)) return;
    this.pendingRenders.add(componentId);
    queueMicrotask(() => {
      void this.enqueueComponentTask(componentId, 'server render', () =>
        this.runServerRender(componentId)
      );
    });
  }

  /** Renders a component and pushes the diff to its connection, if any. */
  private async runServerRender(componentId: string): Promise<void> {
    this.pendingRenders.delete(componentId);
    const connectionId = this.componentConnection.get(componentId);
    const component = this.activeComponents.get(componentId);
    // Disconnected or destroyed meanwhile: skip; a rejoin re-syncs the client
    if (connectionId === undefined || !component || !component.isMounted()) return;
    this.renderAndPush(connectionId, componentId, component);
    // navigate()/redirect() from a timer or pub/sub handler
    this.flushNavigation(connectionId, component);
  }

  /**
   * Runs (queued) after a successful join. A first join diffs against the
   * server-rendered HTML the page was loaded with. A rejoin after a
   * disconnect replaces the whole component root: patches sent just before
   * the socket dropped may never have arrived, so the client's DOM is unknown.
   */
  private async syncJoinedClient(
    connectionId: string,
    componentId: string,
    reconnect: boolean
  ): Promise<void> {
    if (this.componentConnection.get(componentId) !== connectionId) return;
    const component = this.activeComponents.get(componentId);
    if (!component || !component.isMounted()) return;
    if (!reconnect) {
      this.renderAndPush(connectionId, componentId, component);
      return;
    }
    const html = component._render();
    this.setCachedHtml(componentId, html);
    this.send(connectionId, encodePatchFrame(componentId, [['e', '', html]]));
  }

  private renderAndPush(connectionId: string, componentId: string, component: LiveView): void {
    const oldHtml = this.getCachedHtml(componentId) ?? component._render();
    const newHtml = component._render();
    this.setCachedHtml(componentId, newHtml);
    const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
    if (message) {
      this.send(connectionId, message);
    }
  }

  private scheduleReap(componentId: string, delayMs: number): void {
    this.clearReap(componentId);
    const timer = setTimeout(() => {
      this.reapTimers.delete(componentId);
      if (!this.componentConnection.has(componentId)) {
        void this.destroyComponent(componentId);
      }
    }, delayMs);
    timer.unref?.();
    this.reapTimers.set(componentId, timer);
  }

  private clearReap(componentId: string): void {
    const timer = this.reapTimers.get(componentId);
    if (timer) {
      clearTimeout(timer);
      this.reapTimers.delete(componentId);
    }
  }

  /** Unmounts a component and drops every reference the server holds to it. */
  private async destroyComponent(componentId: string): Promise<void> {
    this.clearReap(componentId);
    const component = this.activeComponents.get(componentId);
    this.activeComponents.delete(componentId);
    this.eventQueues.delete(componentId);
    this.hookPushBuffers.delete(componentId);
    this.pendingRenders.delete(componentId);
    this.componentsInEvent.delete(componentId);
    this.everJoined.delete(componentId);
    try {
      this.deleteCachedHtml(componentId);
    } catch {
      // best effort: the broker/cache may already have dropped it
    }

    const connectionId = this.componentConnection.get(componentId);
    if (connectionId !== undefined) {
      this.componentConnection.delete(componentId);
      this.connectionComponents.get(connectionId)?.delete(componentId);
    }

    if (component) {
      try {
        await component._unmount();
      } catch (e) {
        console.error(`Error unmounting component ${componentId}:`, e);
      } finally {
        // Belt and braces: _unmount already does this, even when it throws
        component._disposeResources();
      }
    }
  }

  /**
   * Unbinds all components of a closed connection. They are destroyed after
   * reconnectGraceMs unless a reconnecting client joins them again.
   */
  private handleConnectionClosed(connectionId: string): void {
    const set = this.connectionComponents.get(connectionId);
    this.connectionComponents.delete(connectionId);
    if (!set) return;
    for (const componentId of set) {
      if (this.componentConnection.get(componentId) !== connectionId) continue;
      this.componentConnection.delete(componentId);
      if (this.reconnectGraceMs > 0) {
        this.scheduleReap(componentId, this.reconnectGraceMs);
      } else {
        void this.destroyComponent(componentId);
      }
    }
  }

  /** Builds a v2 patch frame, or null if nothing changed. */
  private buildPatchMessage(componentId: string, oldHtml: string, newHtml: string): string | null {
    if (this.rustEngine) {
      try {
        return this.rustEngine.renderComponentMessage(componentId, oldHtml, newHtml);
      } catch (e) {
        console.warn('Rust diff failed, falling back to full replace:', e);
      }
    }
    if (oldHtml === newHtml) return null;
    // Full replace of the component root ("" target); newHtml includes the root element.
    return encodePatchFrame(componentId, [['e', '', newHtml]]);
  }

  private send(connectionId: string, message: string): void {
    try {
      this.rustBroker?.sendToConnection(connectionId, message);
    } catch (e) {
      console.error('Failed sending message via broker:', e);
    }
  }

  private generateConnectorScript(): string {
    try {
      const clientPath = require.resolve('@magnusbag/livets-client/dist/connector.js');
      return readFileSync(clientPath, 'utf-8');
    } catch (error) {
      const message =
        'LiveTS: could not load @magnusbag/livets-client/dist/connector.js. ' +
        'Install @magnusbag/livets-client and build it (npm run build:client).';
      console.error(message, error);
      throw new Error(message);
    }
  }

  // Injects page layout with optional WS URL override when using Rust broker
  private wrapInLayout(html: string, options?: RenderOptions): string {
    // If broker is active, inject a global override for the client to use
    const wsOverrideScript = this.rustBroker
      ? `<script>window.LIVETS_WS_URL = ${this.getBrokerWsUrl()};</script>`
      : '';
    return renderLayout(html, options, wsOverrideScript);
  }

  /**
   * Returns a JavaScript expression (for the inline layout script) that
   * evaluates to the broker URL. Without `wsPublicUrl` the browser derives
   * protocol and hostname from its own location, so TLS and non-local hosts work.
   */
  private getBrokerWsUrl(): string {
    if (this.wsPublicUrl) {
      // Escape '<' so the value cannot terminate the inline <script>.
      return JSON.stringify(this.wsPublicUrl).replace(/</g, '\\u003c');
    }
    const path = JSON.stringify(LiveTSServer.WS_PATH);
    return `(location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.hostname + ':' + ${Number(this.wsPort)} + ${path}`;
  }

  // Extract props from Hono context (query params only for now)
  private extractPropsFromContext(c: any): ComponentProps {
    try {
      const query = c?.req?.query?.() ?? {};
      return { ...query };
    } catch {
      return {};
    }
  }
}
