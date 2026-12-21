/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { LiveView } from './live-view';
import { renderLayout } from './renderer';
import {
  createJoinToken,
  decodeJoinToken,
  generateServerSecret,
  verifyJoinToken,
  type MountDescriptor
} from './join-token';
import type { StateStore } from './state-store';
import type {
  ServerOptions,
  ComponentProps,
  RenderOptions,
  EventPayload,
  DrainOptions,
  CloseOptions
} from './types';
import {
  parseClientFrame,
  encodePatchFrame,
  encodeDrainFrame,
  RELOAD_FRAME,
  type ClientFrame
} from './protocol';

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 10_000;
const DEFAULT_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DRAIN_RECONNECT_WINDOW_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const STATE_KEY_PREFIX = 'livets:state:';

type ComponentClass = (new (props?: ComponentProps) => LiveView) & { persist?: boolean };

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
  private components: Map<string, ComponentClass> = new Map();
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
  private readonly secret: string | Buffer;
  private readonly joinTimeoutMs: number;
  private readonly reconnectGraceMs: number;
  private port: number;
  private host: string;
  private app: Hono;
  private wsPort: number;
  private wsPublicUrl?: string;
  private allowedOrigins?: string[];
  // ----- Scaling / deploy -----
  private readonly stateStore?: StateStore;
  private readonly stateTtlMs: number;
  private readonly recoveryMaxAgeMs: number;
  // componentId -> in-flight recovery (re-mount from a signed mount descriptor)
  private recovering: Map<string, Promise<boolean>> = new Map();
  // componentId -> tail of its state-store writes (keeps them ordered)
  private persistQueues: Map<string, Promise<void>> = new Map();
  private draining = false;
  private drainReconnectWindowMs = DEFAULT_DRAIN_RECONNECT_WINDOW_MS;
  private drainPromise?: Promise<void>;

  constructor(options: ServerOptions) {
    this.port = options.port ?? 3000;
    this.host = options.host ?? 'localhost';
    this.app = options.app;
    this.wsPort = options.wsPort ?? this.port + 1;
    this.wsPublicUrl = options.wsPublicUrl;
    this.allowedOrigins = options.allowedOrigins;
    this.secret = LiveTSServer.resolveSecret(options.secret);
    this.stateStore = options.stateStore;
    this.stateTtlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
    this.recoveryMaxAgeMs = options.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS;
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
    this.reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;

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
    if (options.healthPath) {
      this.setupHealthCheck(options.healthPath);
    }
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
        // The token carries a signed mount descriptor so any node can recover it
        component._setJoinToken(createJoinToken(this.secret, componentId, { route: path, props }));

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
        void this.persistState(component);

        const fullHtml = this.wrapInLayout(html, options);

        return c.html(fullHtml);
      } catch (error) {
        console.error(`Error rendering component for ${path}:`, error);
        return c.text('Internal Server Error', 500 as any);
      }
    });
  }

  /**
   * Stops the server: unmounts every component and stops the WebSocket broker.
   * With `{ drain: true }` it first drains (see drain()), so connected clients
   * reconnect to another node / the restarted process without a page reload.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    if (options.drain) {
      await this.drain(options.drain === true ? {} : options.drain);
    }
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
  }

  /**
   * Binds a rendered component to a WebSocket connection.
   * Called for join frames: ["j", componentId, joinToken].
   * Returns true if the token is valid for the component and it was bound.
   * An unknown component (e.g. after a server restart, or a join that landed on
   * another node) is re-mounted from the token's signed mount descriptor; only
   * if that is impossible does the client get a reload frame.
   */
  async handleJoin(connectionId: string, componentId: string, token: string): Promise<boolean> {
    if (typeof connectionId !== 'string' || typeof componentId !== 'string') {
      return false;
    }
    if (this.draining) {
      // Shutting down: send the client elsewhere (it reconnects, no reload)
      this.send(connectionId, encodeDrainFrame(this.drainReconnectWindowMs));
      return false;
    }
    const pending = this.recovering.get(componentId);
    if (pending) {
      await pending.catch(() => false);
    }
    if (!this.activeComponents.has(componentId)) {
      return this.recoverOrReload(connectionId, componentId, token);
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

    this.clearReap(componentId);
    this.componentConnection.set(componentId, connectionId);
    let set = this.connectionComponents.get(connectionId);
    if (!set) {
      set = new Set();
      this.connectionComponents.set(connectionId, set);
    }
    set.add(componentId);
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
    const pending = typeof componentId === 'string' ? this.recovering.get(componentId) : undefined;
    if (pending) {
      // An event raced the join that is re-mounting this component
      return pending.then(
        () => this.handleClientEvent(connectionId, componentId, eventName, payload),
        () => undefined
      );
    }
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

    const previous = this.eventQueues.get(componentId) ?? Promise.resolve();
    const run = previous.then(() =>
      this.runClientEvent(connectionId, componentId, eventName, payload ?? {})
    );
    const tail = run.catch(e => {
      console.error(`Error processing event '${eventName}' for component ${componentId}:`, e);
    });
    this.eventQueues.set(componentId, tail);
    void tail.then(() => {
      if (this.eventQueues.get(componentId) === tail) {
        this.eventQueues.delete(componentId);
      }
    });
    return tail;
  }

  /**
   * Gets server statistics
   */
  getStats() {
    return {
      activeComponents: this.activeComponents.size,
      registeredRoutes: this.components.size,
      wsConnections: this.rustBroker?.connectionCount ?? 0,
      draining: this.draining
    };
  }

  // ===== Scaling / deploy: recovery, persistence, drain =====

  /** True once drain() (or close({ drain })) has started. */
  isDraining(): boolean {
    return this.draining;
  }

  /**
   * Gracefully drains this node, e.g. on SIGTERM before a deploy:
   *  1. stop accepting joins (joining clients get a ["d"] frame and go elsewhere),
   *     and fail the health check (if `healthPath` is set);
   *  2. wait (bounded by `timeoutMs`) for queued events and state writes;
   *  3. send ["d", reconnectWindowMs] to every joined connection, then stop the
   *     WebSocket broker, closing sockets with 1012 (service restart).
   * Clients reconnect with jitter and re-join; the next node re-mounts their
   * components from the signed join tokens (restoring persisted state).
   * Components stay mounted until close(). Idempotent.
   */
  drain(options: DrainOptions = {}): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.draining = true;
    this.drainReconnectWindowMs = options.reconnectWindowMs ?? DEFAULT_DRAIN_RECONNECT_WINDOW_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

    this.drainPromise = (async () => {
      const inFlight = [
        ...this.eventQueues.values(),
        ...this.recovering.values(),
        ...this.persistQueues.values()
      ];
      if (inFlight.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(inFlight),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          })
        ]);
        clearTimeout(timer);
      }

      const frame = encodeDrainFrame(this.drainReconnectWindowMs);
      for (const connectionId of this.connectionComponents.keys()) {
        this.send(connectionId, frame);
      }
      if (this.rustBroker) {
        try {
          // Flushes queued frames, then closes with 1012 (service restart)
          await this.rustBroker.stop(true);
        } catch (e) {
          console.error('Failed to stop Rust broker:', e);
        }
      }
    })();
    return this.drainPromise;
  }

  /** Secret from options, else LIVETS_SECRET, else random (with a production warning). */
  private static resolveSecret(secret: string | Buffer | undefined): string | Buffer {
    const value = secret ?? process.env.LIVETS_SECRET;
    if (value === undefined || value.length === 0) {
      if (process.env.NODE_ENV === 'production') {
        console.warn(
          '⚠️  LiveTS: no `secret` (or LIVETS_SECRET) set in production. A random per-process ' +
            'secret is used, so after a restart, or with several nodes, clients cannot be ' +
            'recovered and fall back to a full page reload. Set the same secret on every node.'
        );
      }
      return generateServerSecret();
    }
    if (value.length < 32) {
      console.warn('⚠️  LiveTS: `secret` is shorter than 32 bytes; use a long random value.');
    }
    return value;
  }

  private setupHealthCheck(path: string): void {
    this.app.get(path, c => {
      if (this.draining) {
        return c.json({ status: 'draining' }, 503);
      }
      return c.json({ status: 'ok' });
    });
  }

  /** Re-mounts an unknown component from its token, or tells the client to reload. */
  private async recoverOrReload(
    connectionId: string,
    componentId: string,
    token: string
  ): Promise<boolean> {
    const descriptor = decodeJoinToken(this.secret, token);
    if (!descriptor || descriptor.componentId !== componentId || !this.canRecover(descriptor)) {
      this.send(connectionId, RELOAD_FRAME);
      return false;
    }

    const recovery = this.recoverComponent(connectionId, descriptor);
    this.recovering.set(componentId, recovery);
    let ok = false;
    try {
      ok = await recovery;
    } catch (e) {
      console.error(`Failed to recover component ${componentId}:`, e);
    } finally {
      if (this.recovering.get(componentId) === recovery) {
        this.recovering.delete(componentId);
      }
    }
    if (!ok) {
      // Draining started meanwhile: send the client elsewhere instead of reloading
      this.send(
        connectionId,
        this.draining ? encodeDrainFrame(this.drainReconnectWindowMs) : RELOAD_FRAME
      );
    }
    return ok;
  }

  private canRecover(descriptor: MountDescriptor): boolean {
    if (descriptor.route === undefined || !this.components.has(descriptor.route)) {
      return false;
    }
    if (this.recoveryMaxAgeMs > 0 && Date.now() - descriptor.issuedAt > this.recoveryMaxAgeMs) {
      return false;
    }
    return true;
  }

  /**
   * Mounts a fresh instance with the descriptor's id and props, restores any
   * persisted state, binds it to the connection and sends a root replace so
   * the client's DOM matches the re-mounted HTML.
   */
  private async recoverComponent(
    connectionId: string,
    descriptor: MountDescriptor
  ): Promise<boolean> {
    const route = descriptor.route!;
    const ComponentClass = this.components.get(route)!;
    const componentId = descriptor.componentId;
    const props = { ...(descriptor.props ?? {}) };

    const component = new ComponentClass(props);
    component._adoptComponentId(componentId);
    // Fresh issue time, so a long-lived tab keeps a recoverable token
    component._setJoinToken(createJoinToken(this.secret, componentId, { route, props }));
    await component._mount();

    let html: string;
    try {
      await this.restoreState(component, ComponentClass);
      html = component._render();
    } catch (e) {
      await component._unmount().catch(() => {});
      throw e;
    }

    // Defensive: a drain started (or the id appeared) while we were mounting
    if (this.activeComponents.has(componentId) || this.draining) {
      await component._unmount().catch(() => {});
      return false;
    }

    this.activeComponents.set(componentId, component);
    this.setCachedHtml(componentId, html);
    this.componentConnection.set(componentId, connectionId);
    let set = this.connectionComponents.get(connectionId);
    if (!set) {
      set = new Set();
      this.connectionComponents.set(connectionId, set);
    }
    set.add(componentId);

    // Full replace of the root: the client's DOM may hold any older render
    this.send(connectionId, encodePatchFrame(componentId, [['e', '', html]]));
    await this.persistState(component);
    return true;
  }

  private async restoreState(component: LiveView, ComponentClass: ComponentClass): Promise<void> {
    if (!this.stateStore || ComponentClass.persist !== true) return;
    const key = STATE_KEY_PREFIX + component.getComponentId();
    let saved: string | undefined;
    try {
      saved = await this.stateStore.get(key);
    } catch (e) {
      console.error(`StateStore.get failed for ${key}:`, e);
      return;
    }
    if (saved === undefined) return;
    try {
      component._restoreState(saved);
    } catch (e) {
      console.warn(`Discarding unreadable persisted state for ${key}:`, e);
      await this.stateStore.delete(key).catch(() => {});
    }
  }

  /** Saves an opt-in component's state; writes per component stay in order. */
  private persistState(component: LiveView): Promise<void> {
    const store = this.stateStore;
    const ComponentClass = component.constructor as ComponentClass;
    if (!store || ComponentClass.persist !== true) return Promise.resolve();

    const componentId = component.getComponentId();
    let json: string;
    try {
      json = component._snapshotState();
    } catch (e) {
      console.error(`Cannot serialize state of component ${componentId}:`, e);
      return Promise.resolve();
    }
    const key = STATE_KEY_PREFIX + componentId;
    const previous = this.persistQueues.get(componentId) ?? Promise.resolve();
    const tail = previous
      .then(() => store.set(key, json, this.stateTtlMs))
      .catch(e => console.error(`StateStore.set failed for ${key}:`, e));
    this.persistQueues.set(componentId, tail);
    void tail.then(() => {
      if (this.persistQueues.get(componentId) === tail) {
        this.persistQueues.delete(componentId);
      }
    });
    return tail;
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
    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
      newHtml = component._render();
    } catch (e) {
      console.error(`Error handling event '${eventName}' for component ${componentId}:`, e);
      return;
    }

    this.setCachedHtml(componentId, newHtml);

    const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
    if (message) {
      this.send(connectionId, message);
    }
    await this.persistState(component);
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
