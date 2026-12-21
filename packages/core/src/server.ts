/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { LiveView } from './live-view';
import { escapeHtml } from './utils';
import { createJoinToken, generateServerSecret, verifyJoinToken } from './join-token';
import type { ServerOptions, ComponentProps, RenderOptions, EventPayload } from './types';

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 10_000;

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
  private componentHtmlCache: Map<string, string> = new Map(); // Cache for HTML diffing
  private rustEngine?: LiveTsEngine;
  // Rust WS broker and mapping of connection->components
  private rustBroker?: LiveTsWebSocketBroker;
  private brokerConnComponents: Map<string, Set<string>> = new Map();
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

  constructor(options: ServerOptions) {
    this.port = options.port ?? 3000;
    this.host = options.host ?? 'localhost';
    this.app = options.app;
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

        // Cache component HTML in Rust for Phase 2 optimization
        if (this.rustEngine && typeof this.rustEngine.cacheComponentHtml === 'function') {
          try {
            this.rustEngine.cacheComponentHtml(component.getComponentId(), html);
          } catch (e) {
            console.warn(`Failed to cache HTML for component ${component.getComponentId()}:`, e);
          }
        }

        // Cache the initial HTML for diffing
        this.componentHtmlCache.set(component.getComponentId(), html);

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
        this.rustBroker.stop();
      } catch {}
    }

    // Clean up active components
    for (const componentId of [...this.activeComponents.keys()]) {
      await this.destroyComponent(componentId);
    }
    this.activeComponents.clear();
    this.componentHtmlCache.clear();
    this.componentConnection.clear();
    this.brokerConnComponents.clear();
    this.eventQueues.clear();
  }

  /**
   * Binds a rendered component to a WebSocket connection.
   * Called for join frames: ["j", componentId, joinToken].
   * Returns true if the token is valid for the component and it was bound.
   */
  async handleJoin(connectionId: string, componentId: string, token: string): Promise<boolean> {
    if (typeof connectionId !== 'string' || typeof componentId !== 'string') {
      return false;
    }
    if (!verifyJoinToken(this.secret, componentId, token)) {
      console.warn(`Rejected join for component ${componentId.slice(0, 64)}: invalid token`);
      return false;
    }
    if (!this.activeComponents.has(componentId)) {
      return false;
    }
    const boundTo = this.componentConnection.get(componentId);
    if (boundTo !== undefined && boundTo !== connectionId) {
      // Already driven by another live connection
      console.warn(`Rejected join for component ${componentId}: already joined by another connection`);
      return false;
    }

    this.clearReap(componentId);
    this.componentConnection.set(componentId, connectionId);
    let set = this.brokerConnComponents.get(connectionId);
    if (!set) {
      set = new Set();
      this.brokerConnComponents.set(connectionId, set);
    }
    if (!set.has(componentId)) {
      set.add(componentId);
      try {
        this.rustBroker?.registerComponent(componentId, connectionId);
      } catch {}
    }
    return true;
  }

  /**
   * Handles a client event for a component. The component must have been joined
   * on this connection (see handleJoin); otherwise the event is dropped.
   * Events for the same component are processed strictly one at a time.
   * The resulting patch message is sent to the connection via the broker.
   */
  handleClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload
  ): Promise<void> {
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
      wsConnections: 0 // TODO: Add connection count method to Rust broker
    };
  }

  // ===== Private Methods =====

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
    const message = await this.processEventAndGenerateMessage(componentId, eventName, payload);
    if (!message) return;
    try {
      this.rustBroker?.sendToConnection(connectionId, message);
    } catch (e) {
      console.error('Failed sending patches via broker:', e);
    }
  }

  /**
   * Resolves a (possibly 8-char short) component id sent by a legacy client,
   * considering only components joined on this connection.
   */
  private resolveComponentIdForConnection(connectionId: string, id: string): string | null {
    if (typeof id !== 'string' || id.length === 0) return null;
    if (this.componentConnection.get(id) === connectionId) return id;
    const joined = this.brokerConnComponents.get(connectionId);
    if (!joined) return null;
    for (const fullId of joined) {
      if (fullId.substring(0, 8) === id) {
        return fullId;
      }
    }
    return null;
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

  /**
   * Unmounts a component and drops every reference the server holds to it.
   */
  private async destroyComponent(componentId: string): Promise<void> {
    this.clearReap(componentId);
    const component = this.activeComponents.get(componentId);
    this.activeComponents.delete(componentId);
    this.componentHtmlCache.delete(componentId);
    this.eventQueues.delete(componentId);
    try {
      this.rustEngine?.removeComponentCache?.(componentId);
    } catch {}

    const connectionId = this.componentConnection.get(componentId);
    if (connectionId !== undefined) {
      this.componentConnection.delete(componentId);
      this.brokerConnComponents.get(connectionId)?.delete(componentId);
      try {
        this.rustBroker?.unregisterComponent(componentId, connectionId);
      } catch {}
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
    const set = this.brokerConnComponents.get(connectionId);
    this.brokerConnComponents.delete(connectionId);
    if (!set) return;
    for (const componentId of set) {
      try {
        this.rustBroker?.unregisterComponent(componentId, connectionId);
      } catch {}
      if (this.componentConnection.get(componentId) !== connectionId) continue;
      this.componentConnection.delete(componentId);
      if (this.reconnectGraceMs > 0) {
        this.scheduleReap(componentId, this.reconnectGraceMs);
      } else {
        void this.destroyComponent(componentId);
      }
    }
  }

  private setupMiddleware(): void {
    // LiveTS connector script - serve the built client
    this.app.get('/livets/connector.js', c => {
      const connectorScript = this.generateConnectorScript();
      c.header('Content-Type', 'application/javascript');
      return c.text(connectorScript);
    });
  }

  private setupWebSocketServer(): void {
    // If Rust broker is available, start it on a dedicated WebSocket port
    if (!this.rustBroker) {
      throw new Error('Rust broker is not available');
    }
    // Use dedicated WebSocket port for optimal performance
    const wsPort = this.port + 1;
    this.rustBroker.listen(this.host, wsPort);
    console.log(`🦀 Rust WebSocket broker listening on ws://${this.host}:${wsPort}/livets-ws`);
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
        case 'Message': {
          const { connection_id, data } = evt;

          // Join frame: ["j", componentId, joinToken]
          if (typeof data === 'string' && data.startsWith('["j"')) {
            const frame = JSON.parse(data);
            if (Array.isArray(frame) && frame[0] === 'j') {
              await this.handleJoin(connection_id, frame[1], frame[2]);
            }
            return;
          }

          // Rust-side parsing; all events go through handleClientEvent (auth + serialization)
          if (this.rustEngine && typeof this.rustEngine.parseEventAndGetCache === 'function') {
            // Fast ping check in Rust
            if (this.rustEngine.isPingMessage(data)) {
              return; // Skip ping processing
            }

            try {
              const eventData = JSON.parse(this.rustEngine.parseEventAndGetCache(data));
              const componentId = this.resolveComponentIdForConnection(
                connection_id,
                eventData.component_id
              );
              if (!componentId) {
                console.warn(`Rejected event: component not joined on connection ${connection_id}`);
                return;
              }
              await this.handleClientEvent(
                connection_id,
                componentId,
                eventData.event_name,
                this.payloadFromRustEventData(eventData.event_data)
              );
              return;
            } catch (e) {
              console.warn('Rust event parsing failed, falling back:', e);
            }
          }

          // Fallback to original parsing logic for compatibility
          if (data === '"p"') {
            return;
          } else if (data.startsWith('"e|')) {
            await this.handleCompactEvent(connection_id, data);
          } else if (data.startsWith('{"type":"event"')) {
            await this.handleEventMessageDirect(connection_id, data);
          } else {
            const message = JSON.parse(data);
            await this.handleBrokerMessage(connection_id, message);
          }
          break;
        }
        case 'Closed': {
          // Unbind (and later reap) components joined on this connection
          this.handleConnectionClosed(evt.connection_id as string);
          break;
        }
      }
    } catch (e) {
      console.error('Error in broker event handler:', e);
    }
  }

  private async handleCompactEvent(connection_id: string, data: string): Promise<void> {
    try {
      // Parse compact format: "e|shortId|eventName|value|checked|tagName"
      // Remove quotes and split by pipes
      const content = data.slice(1, -1); // Remove surrounding quotes
      const parts = content.split('|');

      if (parts.length < 3 || parts[0] !== 'e') {
        console.warn('Invalid compact event format:', data);
        return;
      }

      const shortId = parts[1] || '';
      const eventName = parts[2] || '';
      const value = parts[3] || '';
      const checked = parts[4] === '1';
      const tagName = parts[5] || '';

      // Resolve short ID among components joined on this connection only
      const componentId = this.resolveComponentIdForConnection(connection_id, shortId);
      if (!componentId) {
        console.warn(`Component not joined on this connection for short ID: ${shortId}`);
        return;
      }

      // Reconstruct payload in expected format
      const payload = {
        type: 'input', // Default event type
        target: {
          tagName: tagName.toLowerCase(),
          value: value || '',
          checked: checked,
          dataset: {}
        }
      };

      await this.handleClientEvent(connection_id, componentId, eventName, payload);
    } catch (e) {
      console.error('Failed parsing compact event:', e, 'data:', data);
    }
  }

  private async handleEventMessageDirect(connection_id: string, data: string): Promise<void> {
    try {
      // Fast parsing for: {"type":"event","componentId":"xxx","eventName":"yyy","payload":{...}}
      const componentIdMatch = data.match(/"componentId":"([^"]+)"/);
      const eventNameMatch = data.match(/"eventName":"([^"]+)"/);
      const payloadMatch = data.match(/"payload":({.*})}/);

      if (!componentIdMatch || !eventNameMatch) {
        // Fall back to JSON parsing if fast parsing fails
        const message = JSON.parse(data);
        await this.handleClientEventFromBroker(connection_id, message);
        return;
      }

      const componentId = componentIdMatch[1]!;
      const eventName = eventNameMatch[1]!;
      const payload = payloadMatch ? JSON.parse(payloadMatch[1]!) : {};

      await this.handleClientEvent(connection_id, componentId, eventName, payload);
    } catch (e) {
      console.error('Failed direct event parsing, falling back to JSON:', e);
      // Fallback to full JSON parsing
      const message = JSON.parse(data);
      await this.handleClientEventFromBroker(connection_id, message);
    }
  }

  private async handleBrokerMessage(connection_id: string, message: any): Promise<void> {
    switch (message.type) {
      case 'event':
        await this.handleClientEventFromBroker(connection_id, message);
        break;
      case 'ping':
        // The broker responds to ping internally; no-op here
        break;
      default:
        console.warn(`Unknown broker message type: ${message.type}`);
    }
  }

  private async handleRustParsedEvent(connection_id: string, parsedEvent: any): Promise<void> {
    const { component_id, event_name, event_data } = parsedEvent;
    const componentId = this.resolveComponentIdForConnection(connection_id, component_id);
    if (!componentId) return;
    await this.handleClientEvent(
      connection_id,
      componentId,
      event_name,
      this.payloadFromRustEventData(event_data)
    );
  }

  // Convert Rust-parsed event data to our internal payload format
  private payloadFromRustEventData(event_data: any): EventPayload {
    return {
      type: event_data?.event_type,
      target: {
        tagName: event_data?.target?.tag_name,
        value: event_data?.target?.value,
        checked: event_data?.target?.checked,
        dataset: event_data?.target?.attributes || {}
      }
    };
  }

  private async handleClientEventFromBroker(connection_id: string, message: any): Promise<void> {
    const { componentId, eventName, payload } = message;
    await this.handleClientEvent(connection_id, componentId, eventName, payload);
  }

  private async processEventAndGenerateMessage(
    componentId: string,
    eventName: string,
    payload: any
  ): Promise<string | null> {
    const component = this.activeComponents.get(componentId);
    if (!component) {
      console.warn(`Component not found for id: ${componentId}`);
      return null;
    }

    const oldHtml = this.componentHtmlCache.get(componentId) ?? component._render();

    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
    } catch (e) {
      console.error(`Error handling event '${eventName}' for component ${componentId}:`, e);
      return null;
    }

    let newHtml: string;
    try {
      newHtml = component._render();
    } catch (e) {
      console.error(`Error rendering component after event for ${componentId}:`, e);
      return null;
    }

    // Update cache with latest HTML
    this.componentHtmlCache.set(componentId, newHtml);

    // Generate complete message using Rust (zero JSON operations)
    try {
      if (this.rustEngine && typeof this.rustEngine.renderComponentMessage === 'function') {
        return this.rustEngine.renderComponentMessage(componentId, oldHtml, newHtml);
      }
    } catch (e) {
      console.warn('Rust engine message generation failed, falling back:', e);
    }

    // Fallback: manual string building for full replace
    const shortId = componentId.substring(0, 8);
    return `{"t":"p","c":"${shortId}","d":["h|[data-livets-id=\\"${componentId}\\"]|${newHtml.replace(/"/g, '\\"')}"]}`;
  }

  private async processEventAndDiff(
    componentId: string,
    eventName: string,
    payload: any
  ): Promise<any[] | null> {
    const component = this.activeComponents.get(componentId);
    if (!component) {
      console.warn(`Component not found for id: ${componentId}`);
      return null;
    }

    const oldHtml = this.componentHtmlCache.get(componentId) ?? component._render();

    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
    } catch (e) {
      console.error(`Error handling event '${eventName}' for component ${componentId}:`, e);
      return null;
    }

    let newHtml: string;
    try {
      newHtml = component._render();
    } catch (e) {
      console.error(`Error rendering component after event for ${componentId}:`, e);
      return null;
    }

    // Update cache with latest HTML
    this.componentHtmlCache.set(componentId, newHtml);

    // Compute patches
    try {
      if (this.rustEngine && typeof this.rustEngine.renderComponentCompact === 'function') {
        const result = this.rustEngine.renderComponentCompact(componentId, oldHtml, newHtml);

        // The Rust engine now returns a JSON string
        if (typeof result === 'string') {
          try {
            return JSON.parse(result);
          } catch (parseError) {
            console.warn('Failed to parse Rust engine result as JSON:', parseError);
          }
        }

        // Already an object/array (for backwards compatibility)
        if (Array.isArray(result)) return result;
      }
    } catch (e) {
      console.warn('Rust engine diff failed, falling back to full replace:', e);
    }

    // Fallback: replace the entire component inner HTML
    console.log('Falling back to full replace for component:', componentId);
    return [
      {
        type: 'ReplaceInnerHtml',
        selector: `[data-livets-id="${componentId}"]`,
        html: newHtml
      }
    ];
  }

  private generateConnectorScript(): string {
    try {
      // Try to load the built client connector
      const clientPath = require.resolve('@magnusbag/livets-client/dist/connector.js');
      return readFileSync(clientPath, 'utf-8');
    } catch (error) {
      console.warn('Could not load built client connector, falling back to inline version');
      // Fallback to a minimal inline connector if package is not available
      return this.getFallbackConnectorScript();
    }
  }

  // Injects page layout with optional WS URL override when using Rust broker
  private wrapInLayout(html: string, options?: RenderOptions): string {
    const title = options?.title ?? 'LiveTS App';
    const meta = options?.meta ?? {};
    const scripts = options?.scripts ?? [];
    const styles = options?.styles ?? [];

    const metaTags = Object.entries(meta)
      .map(([key, value]) => `<meta name="${escapeHtml(key)}" content="${escapeHtml(String(value))}">`)
      .join('\n    ');

    const styleTags = styles
      .map(href => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
      .join('\n    ');

    const scriptTags = scripts
      .map(src => `<script src="${escapeHtml(src)}"></script>`)
      .join('\n    ');

    // If broker is active, inject a global override for the client to use
    const wsOverrideScript = this.rustBroker
      ? `<script>window.LIVETS_WS_URL = ${JSON.stringify(this.getBrokerWsUrl()).replace(/</g, '\\u003c')};</script>`
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)}</title>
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

  private getBrokerWsUrl(): string {
    const wsPort = this.port + 1;
    // We default to ws:// for dev server; users can front with TLS if needed
    const protocol = 'ws://';
    const host = this.host;
    return `${protocol}${host}:${wsPort}`;
  }

  private getFallbackConnectorScript(): string {
    // Construct a small connector that resolves WS URL at runtime
    return `
console.log('Using fallback connector - please install @magnusbag/livets-client for full functionality');

// Minimal fallback connector
class FallbackConnector {
  constructor() {
    this.ws = new WebSocket(this.getWsUrl());
    this.setupEventListeners();
  }

  getWsUrl() {
    if (window.LIVETS_WS_URL) return window.LIVETS_WS_URL;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    return protocol + '//' + host + '/livets-ws';
  }

  setupEventListeners() {
    this.ws.onopen = () => {
      console.log('LiveTS WebSocket connected');
      document.querySelectorAll('[data-livets-id][data-livets-token]').forEach(el => {
        this.ws.send(JSON.stringify(['j', el.dataset.livetsId, el.dataset.livetsToken]));
      });
    };
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'patches') this.applyPatches(message.patches);
    };
    this.ws.onclose = () => console.log('LiveTS WebSocket disconnected');
    this.ws.onerror = (error) => console.error('LiveTS WebSocket error:', error);

    document.addEventListener('click', this.handleDomEvent.bind(this));
    document.addEventListener('input', this.handleDomEvent.bind(this));
    document.addEventListener('submit', this.handleDomEvent.bind(this));
    document.addEventListener('change', this.handleDomEvent.bind(this));
  }

  handleDomEvent(event) {
    const element = event.target.closest('[ts-on\\\\:' + event.type + ']');
    if (!element) return;

    const handler = element.getAttribute('ts-on:' + event.type);
    const componentElement = element.closest('[data-livets-id]');

    if (!handler || !componentElement) return;

    event.preventDefault();

    if (this.ws.readyState === WebSocket.OPEN) {
      // Use compact event format for fallback connector too
      const componentId = componentElement.dataset.livetsId;
      const shortId = componentId.substring(0, 8);
      const value = element.value || '';
      const checked = element.checked ? '1' : '0';
      const tagName = element.tagName.toLowerCase();
      
      this.ws.send('"e|' + shortId + '|' + handler + '|' + value + '|' + checked + '|' + tagName + '"');
    }
  }

  applyPatches(patches) {
    patches.forEach(patch => {
      try {
        switch (patch.type) {
          case 'ReplaceText':
          case 'UpdateText':
            const textEl = document.querySelector(patch.selector);
            if (textEl) textEl.textContent = patch.content || patch.text;
            break;
          case 'SetAttribute':
            const attrEl = document.querySelector(patch.selector);
            if (attrEl) attrEl.setAttribute(patch.attr, patch.value);
            break;
          case 'RemoveAttribute':
            const removeAttrEl = document.querySelector(patch.selector);
            if (removeAttrEl) removeAttrEl.removeAttribute(patch.attr);
            break;
          case 'ReplaceInnerHtml':
            const replaceEl = document.querySelector(patch.selector);
            if (replaceEl) replaceEl.innerHTML = patch.html;
            break;
        }
      } catch (error) {
        console.error('Error applying patch:', patch, error);
      }
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => new FallbackConnector());
} else {
  new FallbackConnector();
}
`;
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
