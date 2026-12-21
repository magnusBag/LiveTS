/**
 * Type definitions for the LiveTS framework
 */

import type { Hono } from 'hono';
import type { PubSubAdapter } from './pubsub';

export interface LiveViewState {
  [key: string]: any;
}

export interface EventPayload {
  [key: string]: any;
}

export interface ComponentProps {
  [key: string]: any;
}

export type ComponentId = string;

export interface ServerOptions {
  port?: number;
  host?: string;
  app: Hono;
  /** Port for the Rust WebSocket broker (default: port + 1). */
  wsPort?: number;
  /**
   * Public WebSocket URL clients should connect to, including the path
   * (e.g. `wss://example.com/livets-ws` behind a TLS proxy). When unset the
   * browser derives it from its own location and `wsPort`.
   */
  wsPublicUrl?: string;
  /**
   * Origins allowed to open WebSocket connections (e.g. `https://example.com`;
   * `'*'` allows any). Default: the HTTP server's own origin(s); when `host` is
   * a wildcard address or `wsPublicUrl` is set, any origin whose hostname
   * matches the request's Host header.
   */
  allowedOrigins?: string[];
  /**
   * Secret used to sign component join tokens (HMAC-SHA256). Defaults to a
   * random value generated at startup; set it explicitly when running several
   * server processes behind a load balancer without sticky sessions.
   */
  secret?: string | Buffer;
  /** Unmount components that no WebSocket joined within this time. Default 30000 ms. */
  joinTimeoutMs?: number;
  /**
   * When a connection closes, its components stay alive this long so a
   * reconnecting client can re-join them. 0 = unmount immediately. Default 10000 ms.
   */
  reconnectGraceMs?: number;
  /**
   * Pub/sub transport for `LiveView#subscribe` / `#broadcast` and
   * `server.broadcast`. Default: an in-memory adapter (one process). Pass a
   * Redis- or NATS-backed adapter to deliver messages across several nodes.
   */
  pubsub?: PubSubAdapter;
}

export interface RenderOptions {
  title?: string;
  meta?: Record<string, string>;
  scripts?: string[];
  styles?: string[];
}

export type EventHandler = (event: string, payload: EventPayload) => void | Promise<void>;

export interface LiveViewMetadata {
  componentId: string;
  mounted: boolean;
}
