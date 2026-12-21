/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono, type Context } from 'hono';
import { readFileSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { LiveView, type LiveViewHost } from './live-view';
import { InMemoryPubSub, type PubSubAdapter, type PubSubHandler, type Unsubscribe } from './pubsub';
import { renderLayout } from './renderer';
import {
  createJoinToken,
  decodeJoinToken,
  generateServerSecret,
  verifyJoinToken,
  type MountDescriptor
} from './join-token';
import type { StateStore } from './state-store';
import { DevFileStateStore, defaultDevStateFile, stateShapeMismatch } from './dev-state';
import { DevController, type DevSwapResult } from './dev';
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
  encodeHookFrame,
  encodeNavigateFrame,
  encodeDrainFrame,
  encodeAckFrame,
  encodeDevFrame,
  type DevFrame,
  withPatchRef,
  isEventRef,
  RELOAD_FRAME,
  type ClientFrame
} from './protocol';
import { receiveUpload, isValidUploadName, UploadError, type UploadedFile } from './uploads';

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 10_000;
const DEFAULT_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DRAIN_RECONNECT_WINDOW_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const STATE_KEY_PREFIX = 'livets:state:';
// Dev restarts: clients retry at this fixed interval instead of backing off
const DEV_RECONNECT_RETRY_MS = 200;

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
  // componentId -> hook pushes made while one of its events is running (sent after its patch)
  private hookPushBuffers: Map<string, string[]> = new Map();
  // componentId -> temp dirs of uploads not yet handed to (or finished by) the component
  private uploadDirs: Map<string, Set<string>> = new Map();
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
  // ----- Development (see docs/design/dev-reload.md) -----
  private readonly dev: boolean;
  private readonly devController?: DevController;

  constructor(options: ServerOptions) {
    this.port = options.port ?? 3000;
    this.host = options.host ?? 'localhost';
    this.app = options.app;
    this.wsPort = options.wsPort ?? this.port + 1;
    this.wsPublicUrl = options.wsPublicUrl;
    this.allowedOrigins = options.allowedOrigins;
    this.secret = LiveTSServer.resolveSecret(options.secret);
    const devOption = options.dev ?? process.env.LIVETS_DEV === '1';
    this.dev = devOption !== false;
    this.stateStore =
      options.stateStore ??
      (this.dev
        ? new DevFileStateStore(
            (typeof devOption === 'object' && devOption.stateFile) || defaultDevStateFile(this.port)
          )
        : undefined);
    this.stateTtlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
    this.recoveryMaxAgeMs = options.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS;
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
    if (options.healthPath) {
      this.setupHealthCheck(options.healthPath);
    }
    if (this.dev) {
      if (process.env.NODE_ENV === 'production') {
        console.warn(
          '⚠️  LiveTS: dev mode is on with NODE_ENV=production. It saves every component to a ' +
            'local file and exposes /livets/dev/status; unset LIVETS_DEV or pass `dev: false`.'
        );
      }
      this.devController = new DevController(
        {
          isKnownComponentClass: cls => this.isKnownComponentClass(cls),
          swapClasses: pairs => this.swapComponentClasses(pairs),
          broadcastDev: frame => this.broadcastDev(frame),
          shutdown: () => this.close({ drain: { reconnectWindowMs: 50, timeoutMs: 2000 } })
        },
        this.app,
        { port: this.port, host: this.host }
      );
    }
  }

  /** True in development mode (`dev` option or `LIVETS_DEV=1`). */
  isDev(): boolean {
    return this.dev;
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
        // Looked up per request: a dev hot swap re-points the route to a new class
        const Current = this.components.get(path) ?? ComponentClass;
        const component = new Current(props);
        const componentId = component.getComponentId();
        // The token carries a signed mount descriptor so any node can recover it
        component._setJoinToken(createJoinToken(this.secret, componentId, { route: path, props }));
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
        void this.persistState(component);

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

  /**
   * Stops the server: unmounts every component and stops the WebSocket broker.
   * With `{ drain: true }` it first drains (see drain()), so connected clients
   * reconnect to another node / the restarted process without a page reload.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    if (options.drain) {
      await this.drain(options.drain === true ? {} : options.drain);
    } else if (this.dev) {
      await this.saveDevState();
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
    this.hookPushBuffers.clear();
    this.pendingRenders.clear();
    this.componentsInEvent.clear();
    this.everJoined.clear();
    this.uploadDirs.clear();
    if (this.stateStore instanceof DevFileStateStore) {
      this.stateStore.close();
    }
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
      this.send(connectionId, this.drainFrame());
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
   *
   * `ref` (optional, from the 7th element of the event frame) is always
   * acknowledged once the event is done, whatever the outcome: as the 4th
   * element of the patch frame, or with an `["a", componentId, ref]` frame.
   */
  handleClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload,
    ref?: number
  ): Promise<void> {
    const pending = typeof componentId === 'string' ? this.recovering.get(componentId) : undefined;
    if (pending) {
      // An event raced the join that is re-mounting this component
      return pending.then(
        () => this.handleClientEvent(connectionId, componentId, eventName, payload, ref),
        () => undefined
      );
    }
    const eventRef = isEventRef(ref) ? ref : undefined;
    if (typeof componentId === 'string' && !this.activeComponents.has(componentId)) {
      this.send(connectionId, RELOAD_FRAME);
      this.sendAck(connectionId, componentId, eventRef);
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
      if (typeof componentId === 'string') this.sendAck(connectionId, componentId, eventRef);
      return Promise.resolve();
    }

    let acked = false;
    return this.enqueueComponentTask(componentId, `event '${eventName}'`, async () => {
      try {
        await this.withHookPushBuffer(componentId, async () => {
          acked = await this.runClientEvent(
            connectionId,
            componentId,
            eventName,
            payload ?? {},
            eventRef
          );
        });
      } finally {
        // Every event ref is acknowledged exactly once (patch frame or "a")
        if (!acked) this.sendAck(connectionId, componentId, eventRef);
      }
    });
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

  /** Acknowledges an event ref that was not carried by a patch frame. */
  private sendAck(connectionId: string, componentId: string, ref: number | undefined): void {
    if (ref !== undefined) {
      this.send(connectionId, encodeAckFrame(componentId, ref));
    }
  }

  /**
   * Queue helper for uploads: runs `task` on the component's queue, reporting
   * failures to `onError` and calling `onSettled` before the next task starts.
   */
  private enqueue(
    componentId: string,
    task: () => Promise<void>,
    onError: (e: unknown) => void,
    onSettled?: () => void
  ): Promise<void> {
    return this.enqueueComponentTask(componentId, 'upload', async () => {
      try {
        await task();
      } catch (e) {
        onError(e);
      } finally {
        onSettled?.();
      }
    });
  }

  /**
   * Gets server statistics
   */
  getStats() {
    return {
      activeComponents: this.activeComponents.size,
      registeredRoutes: this.components.size,
      wsConnections: this.rustBroker?.connectionCount ?? 0,
      draining: this.draining,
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
      if (this.dev) {
        // Dev restart: save every component (not just persist = true ones)
        await this.saveDevState();
      }

      const frame = this.drainFrame();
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

  /** Drain frame; in dev, clients also retry at a fixed short interval. */
  private drainFrame(): string {
    return encodeDrainFrame(
      this.drainReconnectWindowMs,
      this.dev ? DEV_RECONNECT_RETRY_MS : undefined
    );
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
      this.send(connectionId, this.draining ? this.drainFrame() : RELOAD_FRAME);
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
    // Fresh issue time, so a long-lived tab keeps a recoverable token
    const token = createJoinToken(this.secret, componentId, { route, props });

    let component = await this.instantiate(ComponentClass, componentId, props, token);
    let html: string;
    let devNote: string | undefined;
    try {
      devNote = await this.restoreState(component, ComponentClass);
      html = component._render();
    } catch (e) {
      await component._unmount().catch(() => {});
      if (!this.dev) throw e;
      // Dev: the saved state broke the new code; start from a fresh mount
      component = await this.instantiate(ComponentClass, componentId, props, token);
      html = await this.renderOrUnmount(component);
      devNote = `${LiveTSServer.className(ComponentClass)} state no longer fits (render failed: ${LiveTSServer.errorMessage(e)}), mounted fresh`;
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
    // A later join of this id (after a disconnect) is a reconnect: root replace
    this.everJoined.add(componentId);

    // Full replace of the root: the client's DOM may hold any older render
    this.send(connectionId, encodePatchFrame(componentId, [['e', '', html]]));
    if (devNote) this.sendDevNote(connectionId, devNote);
    await this.persistState(component);
    return true;
  }

  /** Creates a component with a given id, props and token, wired to this server, and mounts it. */
  private async instantiate(
    ComponentClass: ComponentClass,
    componentId: string,
    props: ComponentProps,
    token: string | undefined
  ): Promise<LiveView> {
    const component = new ComponentClass(props);
    component._adoptComponentId(componentId);
    if (token !== undefined) component._setJoinToken(token);
    this.attachHookPushSink(component);
    component._attachHost(this.liveViewHost);
    await component._mount();
    return component;
  }

  /** Renders a freshly mounted component; unmounts it if rendering throws. */
  private async renderOrUnmount(component: LiveView): Promise<string> {
    try {
      return component._render();
    } catch (e) {
      await component._unmount().catch(() => {});
      throw e;
    }
  }

  private shouldPersist(ComponentClass: ComponentClass): boolean {
    return this.stateStore !== undefined && (ComponentClass.persist === true || this.dev);
  }

  /**
   * Restores persisted state into a freshly mounted component. In dev mode,
   * saved state whose shape no longer matches the component's fresh state is
   * discarded; the returned note says why.
   */
  private async restoreState(
    component: LiveView,
    ComponentClass: ComponentClass
  ): Promise<string | undefined> {
    if (!this.stateStore || !this.shouldPersist(ComponentClass)) return undefined;
    const key = STATE_KEY_PREFIX + component.getComponentId();
    let saved: string | undefined;
    try {
      saved = await this.stateStore.get(key);
    } catch (e) {
      console.error(`StateStore.get failed for ${key}:`, e);
      return undefined;
    }
    if (saved === undefined) return undefined;
    try {
      const mismatch = this.dev ? LiveTSServer.devStateMismatch(saved, component) : null;
      if (mismatch) {
        await this.stateStore.delete(key).catch(() => {});
        return `${LiveTSServer.className(ComponentClass)} state no longer fits (${mismatch}), mounted fresh`;
      }
      component._restoreState(saved);
    } catch (e) {
      console.warn(`Discarding unreadable persisted state for ${key}:`, e);
      await this.stateStore.delete(key).catch(() => {});
    }
    return undefined;
  }

  /** Shape mismatch between saved JSON state and a mounted component's own snapshot. */
  private static devStateMismatch(saved: string, component: LiveView): string | null {
    return stateShapeMismatch(JSON.parse(saved), JSON.parse(component._snapshotState()));
  }

  private static className(cls: unknown): string {
    return (typeof cls === 'function' && cls.name) || 'component';
  }

  private static errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  /** Saves an opt-in component's state; writes per component stay in order. */
  private persistState(component: LiveView): Promise<void> {
    const store = this.stateStore;
    const ComponentClass = component.constructor as ComponentClass;
    if (!store || !this.shouldPersist(ComponentClass)) return Promise.resolve();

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

  // ===== Development: state across restarts, hot swap, CSS reload =====

  /** Saves every live component's state and flushes the dev state store. */
  private async saveDevState(): Promise<void> {
    await Promise.allSettled([...this.activeComponents.values()].map(c => this.persistState(c)));
    await Promise.allSettled([...this.persistQueues.values()]);
    if (this.stateStore instanceof DevFileStateStore) {
      await this.stateStore.flush();
    }
  }

  private isKnownComponentClass(cls: unknown): boolean {
    for (const registered of this.components.values()) {
      if (registered === cls) return true;
    }
    for (const component of this.activeComponents.values()) {
      if (component.constructor === cls) return true;
    }
    return false;
  }

  private broadcastDev(frame: DevFrame): void {
    const message = encodeDevFrame(frame);
    for (const connectionId of this.connectionComponents.keys()) {
      this.send(connectionId, message);
    }
  }

  private sendDevNote(connectionId: string | undefined, note: string): void {
    const message = `[livets] dev: ${note}`;
    console.warn(message);
    if (connectionId !== undefined) {
      this.send(connectionId, encodeDevFrame({ type: 'note', message }));
    }
  }

  /**
   * Hot swap: re-points routes from each old class to its new class, then
   * replaces every live instance of an old class with a new instance (same
   * id, props and token, state carried over if it still fits) and sends the
   * client a diff. Runs on each component's queue.
   */
  private async swapComponentClasses(pairs: Map<unknown, ComponentClass>): Promise<DevSwapResult> {
    for (const [route, cls] of this.components) {
      const next = pairs.get(cls);
      if (next) this.components.set(route, next);
    }
    const result: DevSwapResult = { components: 0, fresh: [], errors: [] };
    const targets = [...this.activeComponents].filter(([, c]) => pairs.has(c.constructor));
    await Promise.all(
      targets.map(([componentId, component]) =>
        this.enqueueComponentTask(componentId, 'hot swap', async () => {
          try {
            const note = await this.hotSwapComponent(
              componentId,
              component,
              pairs.get(component.constructor)!
            );
            if (note !== null) result.components++;
            if (note) result.fresh.push(note);
          } catch (e) {
            result.errors.push(e);
          }
        })
      )
    );
    return result;
  }

  /**
   * Replaces one live component with an instance of `NextClass`. Returns a
   * note if the state was dropped, '' if it was kept, null if the component
   * was gone. Throws (leaving the old instance in place) if the new class
   * cannot mount or render even with fresh state.
   */
  private async hotSwapComponent(
    componentId: string,
    old: LiveView,
    NextClass: ComponentClass
  ): Promise<string | null> {
    if (this.activeComponents.get(componentId) !== old || !old.isMounted()) return null;
    const props = { ...old.getProps() };
    const token = old._getJoinToken();
    let saved: string | undefined;
    try {
      saved = old._snapshotState();
    } catch {
      saved = undefined;
    }

    let next = await this.instantiate(NextClass, componentId, props, token);
    let html: string | undefined;
    let note = '';
    const mismatch = saved !== undefined ? LiveTSServer.devStateMismatch(saved, next) : null;
    if (mismatch) {
      note = `${LiveTSServer.className(NextClass)} state no longer fits (${mismatch}), mounted fresh`;
    } else if (saved !== undefined) {
      try {
        next._restoreState(saved);
        html = next._render();
      } catch (e) {
        await next._unmount().catch(() => {});
        note = `${LiveTSServer.className(NextClass)} state no longer fits (render failed: ${LiveTSServer.errorMessage(e)}), mounted fresh`;
        next = await this.instantiate(NextClass, componentId, props, token);
      }
    }
    if (html === undefined) html = await this.renderOrUnmount(next);

    // Destroyed or replaced while the new instance was mounting
    if (this.activeComponents.get(componentId) !== old) {
      await next._unmount().catch(() => {});
      return null;
    }
    this.activeComponents.set(componentId, next);
    try {
      await old._unmount();
    } catch (e) {
      console.error(`Error unmounting replaced component ${componentId}:`, e);
    } finally {
      old._disposeResources();
    }

    const connectionId = this.componentConnection.get(componentId);
    const oldHtml = this.getCachedHtml(componentId);
    this.setCachedHtml(componentId, html);
    if (connectionId !== undefined) {
      const message =
        oldHtml !== undefined
          ? this.buildPatchMessage(componentId, oldHtml, html)
          : encodePatchFrame(componentId, [['e', '', html]]);
      if (message) this.send(connectionId, message);
    }
    if (note) this.sendDevNote(connectionId, note);
    void this.persistState(next);
    return note;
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
    this.app.post(LiveTSServer.UPLOAD_PATH + '/:componentId/:name', c =>
      this.handleUploadRequest(
        c.req.raw,
        c.req.param('componentId') ?? '',
        c.req.param('name') ?? ''
      )
    );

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
        await this.handleClientEvent(
          connectionId,
          frame.componentId,
          frame.eventName,
          {
            type: frame.eventName,
            target: {
              tagName: frame.tagName.toLowerCase(),
              value: frame.value,
              checked: frame.checked,
              dataset: {}
            }
          },
          frame.ref
        );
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

  /**
   * Runs one queued event: handler → render → diff → send.
   * Returns true if `ref` was acknowledged by the patch frame it sent.
   */
  private async runClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload,
    ref?: number
  ): Promise<boolean> {
    // Re-check: the component may have been destroyed/unbound while queued
    if (this.componentConnection.get(componentId) !== connectionId) {
      return false;
    }
    const component = this.activeComponents.get(componentId);
    if (!component) return false;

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
      return false;
    } finally {
      this.componentsInEvent.delete(componentId);
    }

    this.setCachedHtml(componentId, newHtml);

    const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
    let acked = false;
    if (message) {
      this.send(connectionId, ref === undefined ? message : withPatchRef(message, ref));
      acked = ref !== undefined;
    }
    await this.persistState(component);
    // Ack before a navigation, so the client clears its loading state first
    if (!acked && ref !== undefined) {
      this.sendAck(connectionId, componentId, ref);
      acked = true;
    }
    this.flushNavigation(connectionId, component);
    return acked;
  }

  // ----- File uploads (see uploads.ts) -----

  static readonly UPLOAD_PATH = '/livets/upload';
  /** Per component; bounds temp disk use to this many × the upload's max body. */
  private static readonly MAX_CONCURRENT_UPLOADS = 4;

  /**
   * POST /livets/upload/:componentId/:name (multipart/form-data).
   *
   * Auth: the component's join token in the `X-LiveTS-Token` header, and the
   * component must currently be joined by a live WebSocket. Never a cookie,
   * so a cross-site form cannot forge it (CSRF), and a custom header forces a
   * CORS preflight that this server does not grant. Files are streamed to a
   * fresh temp dir with limits enforced while streaming, then the component's
   * `handleUpload(name, files)` runs on its event queue; the re-render is
   * pushed as a patch frame (no ref) to the joined connection.
   */
  async handleUploadRequest(
    request: Request,
    componentId: string,
    name: string
  ): Promise<Response> {
    const token = request.headers.get('x-livets-token');
    const component = this.activeComponents.get(componentId);
    if (
      !component ||
      !this.isValidComponentToken(componentId, token) ||
      !this.componentConnection.has(componentId)
    ) {
      return uploadResponse(403, { error: 'Forbidden' });
    }
    if (!isValidUploadName(name)) {
      return uploadResponse(400, { error: 'Unknown upload' });
    }
    const config = component._getUploadConfig(name);
    if (!config || typeof component.handleUpload !== 'function') {
      return uploadResponse(400, { error: 'Unknown upload' });
    }

    if ((this.uploadDirs.get(componentId)?.size ?? 0) >= LiveTSServer.MAX_CONCURRENT_UPLOADS) {
      return uploadResponse(429, { error: 'Too many uploads in progress' });
    }
    const dir = await mkdtemp(join(tmpdir(), 'livets-upload-'));
    this.trackUploadDir(componentId, dir);
    let files: UploadedFile[];
    try {
      files = await receiveUpload(request, config, dir);
    } catch (e) {
      await this.releaseUploadDir(componentId, dir);
      if (e instanceof UploadError) {
        return uploadResponse(e.status, { error: e.message });
      }
      console.error(`Upload '${name}' for component ${componentId} failed:`, e);
      return uploadResponse(500, { error: 'Upload failed' });
    }

    let status = 200;
    let body: Record<string, unknown> = {
      ok: true,
      files: files.map(f => ({ name: f.name, size: f.size, type: f.type }))
    };
    await this.enqueue(
      componentId,
      async () => {
        const live = this.activeComponents.get(componentId);
        const connectionId = this.componentConnection.get(componentId);
        if (live !== component || connectionId === undefined) {
          status = 403;
          body = { error: 'Forbidden' };
          return;
        }
        // Same steps as a client event: no extra push for setState inside the
        // handler, hook pushes after the patch, persisted state, navigation.
        await this.withHookPushBuffer(componentId, async () => {
          const oldHtml = this.getCachedHtml(componentId) ?? component._render();
          let newHtml: string;
          this.componentsInEvent.add(componentId);
          try {
            await Promise.resolve(component.handleUpload!(name, files));
            newHtml = component._render();
          } catch (e) {
            component._takeNavigation(); // a failed handler does not navigate
            throw e;
          } finally {
            this.componentsInEvent.delete(componentId);
          }
          this.setCachedHtml(componentId, newHtml);
          const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
          if (message) this.send(connectionId, message);
          await this.persistState(component);
          this.flushNavigation(connectionId, component);
        });
      },
      e => {
        console.error(`Error handling upload '${name}' for component ${componentId}:`, e);
        status = 500;
        body = { error: 'Upload handler failed' };
      }
    );
    await this.releaseUploadDir(componentId, dir);
    return uploadResponse(status, body);
  }

  /** Join-token check shared by everything that authenticates a component. */
  private isValidComponentToken(componentId: string, token: unknown): boolean {
    return verifyJoinToken(this.secret, componentId, token);
  }

  private trackUploadDir(componentId: string, dir: string): void {
    let dirs = this.uploadDirs.get(componentId);
    if (!dirs) {
      dirs = new Set();
      this.uploadDirs.set(componentId, dirs);
    }
    dirs.add(dir);
  }

  private async releaseUploadDir(componentId: string, dir: string): Promise<void> {
    const dirs = this.uploadDirs.get(componentId);
    dirs?.delete(dir);
    if (dirs?.size === 0) this.uploadDirs.delete(componentId);
    await rm(dir, { recursive: true, force: true }).catch(e =>
      console.error(`Failed to remove upload temp dir ${dir}:`, e)
    );
  }

  private removeUploadDirs(componentId: string): void {
    const dirs = this.uploadDirs.get(componentId);
    if (!dirs) return;
    this.uploadDirs.delete(componentId);
    for (const dir of dirs) {
      void rm(dir, { recursive: true, force: true }).catch(() => {});
    }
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
    // Server-initiated renders (timers, pub/sub) change state too
    void this.persistState(component);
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
    this.removeUploadDirs(componentId);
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

function uploadResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}
