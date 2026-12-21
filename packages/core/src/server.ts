/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { LiveView } from './live-view';
import type { ServerOptions, ComponentProps, RenderOptions, EventPayload } from './types';
import { parseClientFrame, encodePatchFrame, RELOAD_FRAME, type ClientFrame } from './protocol';

// Import the Rust core engine types
import type { LiveTsEngine, LiveTsWebSocketBroker } from '@magnusbag/livets-rust-core';

// Import the Rust core engine
let LiveTSEngine: typeof LiveTsEngine | null;
let LiveTSWebSocketBroker: typeof LiveTsWebSocketBroker | null;
try {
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
  // Rust WS broker and mapping of connection->components
  private rustBroker?: LiveTsWebSocketBroker;
  private brokerConnComponents: Map<string, Set<string>> = new Map();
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

        // Mount the component
        await component._mount();

        // Store active component
        this.activeComponents.set(component.getComponentId(), component);

        // Render the component
        const html = component._render();

        // Cache the initial HTML for diffing
        this.setCachedHtml(component.getComponentId(), html);

        const fullHtml = this.wrapInLayout(html, options);

        return c.html(fullHtml);
      } catch (error) {
        console.error(`Error rendering component for ${path}:`, error);
        return c.text('Internal Server Error', 500 as any);
      }
    });
  }

  async close(): Promise<void> {
    if (this.rustBroker) {
      try {
        await this.rustBroker.stop();
      } catch (e) {
        console.error('Failed to stop Rust broker:', e);
      }
    }

    // Clean up active components
    for (const [componentId, component] of this.activeComponents) {
      await component._unmount();
      this.deleteCachedHtml(componentId);
    }
    this.activeComponents.clear();
    this.componentHtmlCache.clear();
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
    // CORS middleware
    this.app.use('*', async (c, next) => {
      c.header('Access-Control-Allow-Origin', '*');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (c.req.method === 'OPTIONS') {
        return c.text('', 204 as any);
      }

      await next();
      return;
    });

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
    console.log(`🦀 Rust WebSocket broker listening on ws://${this.host}:${boundPort}${LiveTSServer.WS_PATH}`);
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
        case 'Closed': {
          // Cleanup component registrations for this connection
          const connection_id = evt.connection_id as string;
          const set = this.brokerConnComponents.get(connection_id);
          if (set && this.rustBroker) {
            for (const componentId of set) {
              try {
                this.rustBroker.unregisterComponent(componentId, connection_id);
              } catch {}
            }
          }
          this.brokerConnComponents.delete(connection_id);
          break;
        }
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

  /**
   * Associates a connection with a component. Returns false (and tells the
   * client to reload) if the component is unknown, e.g. after a server restart.
   */
  private async handleJoin(
    connectionId: string,
    componentId: string,
    _token: string
  ): Promise<boolean> {
    if (!this.activeComponents.has(componentId)) {
      this.send(connectionId, RELOAD_FRAME);
      return false;
    }

    let set = this.brokerConnComponents.get(connectionId);
    if (!set) {
      set = new Set();
      this.brokerConnComponents.set(connectionId, set);
    }
    if (!set.has(componentId)) {
      try {
        this.rustBroker?.registerComponent(componentId, connectionId);
      } catch {}
      set.add(componentId);
    }
    return true;
  }

  /** Runs an event handler, re-renders, diffs and sends the patches. */
  private async handleClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload
  ): Promise<void> {
    const component = this.activeComponents.get(componentId);
    if (!component) {
      this.send(connectionId, RELOAD_FRAME);
      return;
    }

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
    const title = options?.title ?? 'LiveTS App';
    const meta = options?.meta ?? {};
    const scripts = options?.scripts ?? [];
    const styles = options?.styles ?? [];

    const metaTags = Object.entries(meta)
      .map(([key, value]) => `<meta name="${key}" content="${value}">`)
      .join('\n    ');

    const styleTags = styles.map(href => `<link rel="stylesheet" href="${href}">`).join('\n    ');

    const scriptTags = scripts.map(src => `<script src="${src}"></script>`).join('\n    ');

    // If broker is active, inject a global override for the client to use
    const wsOverrideScript = this.rustBroker
      ? `<script>window.LIVETS_WS_URL = ${this.getBrokerWsUrl()};</script>`
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title}</title>
    ${metaTags}
    ${styleTags}
</head>
<body>
    <div data-livets-root>
        ${html}
    </div>

    ${wsOverrideScript}
    <script src="/livets/connector.js"></script>
    ${scriptTags}
</body>
</html>`;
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
