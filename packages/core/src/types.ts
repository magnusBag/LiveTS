/**
 * Type definitions for the LiveTS framework
 */

import type { Hono } from 'hono';
import type { PubSubAdapter } from './pubsub';
import type { StateStore } from './state-store';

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
   * Secret used to sign component join tokens and mount descriptors
   * (HMAC-SHA256). Falls back to the `LIVETS_SECRET` environment variable, then
   * to a random per-process value. Every node (and every restart) must share
   * the same secret for components to be recovered instead of reloaded.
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

  // ----- Scaling / deploy -----

  /**
   * Where opt-in components (`static persist = true`) save their state after
   * every render, so a re-mount on another node or after a restart restores it.
   * Default: none (recovered components start from `mount()`).
   */
  stateStore?: StateStore;
  /** TTL for persisted state entries. Default 86400000 ms (24 h). */
  stateTtlMs?: number;
  /**
   * Max age of a join token's mount descriptor for recovery (re-mount of an
   * unknown component id). 0 disables the limit. Default 86400000 ms (24 h).
   */
  recoveryMaxAgeMs?: number;
  /**
   * If set, GET on this path answers 200 `{"status":"ok"}`, or 503
   * `{"status":"draining"}` once `drain()` has started, for load-balancer checks.
   */
  healthPath?: string;
  /**
   * Dev-server lock: write `.livets/dev.json` (pid, port, URL, log file) in the
   * project root (nearest package.json from the working directory), and refuse
   * to start a second server on the same port in the same project, printing
   * where the first one runs. Default: on, except with NODE_ENV=production or
   * test, under `node --test`, or with LIVETS_DEV_LOCK=0. Pass `{ root }` to
   * pick the directory.
   */
  devLock?: boolean | { root?: string };

  // ----- Development -----

  /**
   * Development mode. When true, handler and render errors are also sent to
   * the browser (component, event, message and server stack) and shown in a
   * dismissible overlay, and a failed initial page render answers with the
   * error instead of a bare 500. Never enable it in production: it exposes
   * error messages and stack traces to every client.
   * Default: `process.env.NODE_ENV !== 'production'`.
   */
  dev?: boolean;
  /**
   * Development only: also append every coded error and warning as one JSON
   * object per line to this file, so tools and coding agents can read them
   * without a browser. Relative paths resolve against the working directory.
   * `false` turns it off. Ignored when `dev` is false.
   * Default: `.livets/errors.jsonl`.
   */
  errorLog?: string | false;
}

export interface DrainOptions {
  /**
   * Clients spread their reconnects over this window (random jitter) to avoid
   * a thundering herd on the remaining/new nodes. Default 1000 ms.
   */
  reconnectWindowMs?: number;
  /** Max time to wait for in-flight events to finish. Default 5000 ms. */
  timeoutMs?: number;
}

export interface CloseOptions {
  /** Drain first (see `LiveTSServer.drain`) so clients reconnect without a reload. */
  drain?: boolean | DrainOptions;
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
