/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { LiveView } from './live-view';
import { renderLayout } from './renderer';
import { createJoinToken, generateServerSecret, verifyJoinToken } from './join-token';
import type { ServerOptions, ComponentProps, RenderOptions, EventPayload } from './types';
import {
  parseClientFrame,
  encodePatchFrame,
  encodeAckFrame,
  withPatchRef,
  isEventRef,
  RELOAD_FRAME,
  type ClientFrame
} from './protocol';
import { receiveUpload, isValidUploadName, UploadError, type UploadedFile } from './uploads';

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
    this.uploadDirs.clear();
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
    return this.enqueue(
      componentId,
      async () => {
        acked = await this.runClientEvent(
          connectionId,
          componentId,
          eventName,
          payload ?? {},
          eventRef
        );
      },
      e => console.error(`Error processing event '${eventName}' for component ${componentId}:`, e),
      () => {
        if (!acked) this.sendAck(connectionId, componentId, eventRef);
      }
    );
  }

  /**
   * Appends a task to the component's event queue (tasks run strictly one at
   * a time). `onError` sees task failures; `onSettled` runs after the task,
   * before the next queued task starts. Resolves when both have run.
   */
  private enqueue(
    componentId: string,
    task: () => Promise<void>,
    onError: (e: unknown) => void,
    onSettled?: () => void
  ): Promise<void> {
    const previous = this.eventQueues.get(componentId) ?? Promise.resolve();
    const tail = previous
      .then(task)
      .catch(onError)
      .finally(() => onSettled?.())
      .catch(e => console.error('LiveTS: queue settle callback failed:', e));
    this.eventQueues.set(componentId, tail);
    void tail.then(() => {
      if (this.eventQueues.get(componentId) === tail) {
        this.eventQueues.delete(componentId);
      }
    });
    return tail;
  }

  /** Acknowledges an event ref that was not carried by a patch frame. */
  private sendAck(connectionId: string, componentId: string, ref: number | undefined): void {
    if (ref !== undefined) {
      this.send(connectionId, encodeAckFrame(componentId, ref));
    }
  }

  /**
   * Gets server statistics
   */
  getStats() {
    return {
      activeComponents: this.activeComponents.size,
      registeredRoutes: this.components.size,
      wsConnections: this.rustBroker?.connectionCount ?? 0
    };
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
    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
      newHtml = component._render();
    } catch (e) {
      console.error(`Error handling event '${eventName}' for component ${componentId}:`, e);
      return false;
    }

    this.setCachedHtml(componentId, newHtml);

    const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
    if (message) {
      this.send(connectionId, ref === undefined ? message : withPatchRef(message, ref));
      return ref !== undefined;
    }
    return false;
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
        const oldHtml = this.getCachedHtml(componentId) ?? component._render();
        await Promise.resolve(component.handleUpload!(name, files));
        const newHtml = component._render();
        this.setCachedHtml(componentId, newHtml);
        const message = this.buildPatchMessage(componentId, oldHtml, newHtml);
        if (message) this.send(connectionId, message);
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
