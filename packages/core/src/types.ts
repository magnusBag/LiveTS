/**
 * Type definitions for the LiveTS framework
 */

import type { Context, Hono } from 'hono';
import type { PubSubAdapter } from './pubsub';
import type { PresenceOptions } from './presence';
import type { StateStore } from './state-store';
import type { RateLimitOptions } from './rate-limit';
import type { MetricsSink } from './metrics';
import type { RecordOptions } from './trace';
import type { EffectsOptions, EffectRuntime } from './effects';

/**
 * State of a component that does not declare its own state type. Declare one
 * instead: `class Counter extends LiveView<{ count: number }>`.
 */
export interface LiveViewState {
  [key: string]: any;
}

/**
 * Untyped event payload. Annotate `ts-on:` handlers with `LiveEvent` instead,
 * and hook-event handlers (`pushEvent` from a client hook) with the shape the
 * hook sends.
 */
export interface EventPayload {
  [key: string]: any;
}

/**
 * Props of a component that does not declare its own props type. Props come
 * from the page's query string, so their values are strings (or missing).
 */
export interface ComponentProps {
  [key: string]: any;
}

/** The element a `ts-on:` event fired on, as sent by the browser. */
export interface LiveEventTarget {
  /** Lower-case tag name, e.g. `'button'`, `'input'`, `'form'`. */
  tagName: string;
  /** The element's `value` (`''` for elements without one). */
  value: string;
  /** The element's `checked` state (`false` for elements without one). */
  checked: boolean;
  /** Always empty for now (reserved). */
  dataset: Record<string, string>;
}

/**
 * Payload a handler bound with `ts-on:<event>` receives:
 *
 * ```ts
 * @Event() setStep(event: LiveEvent) {
 *   this.setState({ step: Number(event.target.value) });
 * }
 * ```
 *
 * New event details (e.g. keyboard keys) are added here as optional fields;
 * an app can add its own with declaration merging
 * (`declare module '@magnusbag/livets-core' { interface LiveEvent { ... } }`).
 */
export interface LiveEvent {
  /** The event (handler) name the client sent, e.g. `'increment'`. */
  type: string;
  target: LiveEventTarget;
  /** `keydown` / `keyup` only: `KeyboardEvent.key`, e.g. `'a'`, `'Enter'`. */
  key?: string;
  /** `keydown` / `keyup` only: modifier state when the key was pressed. */
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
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
   * Coalescing window for server-initiated renders (setState from timers,
   * pub/sub handlers, async callbacks). Every update to a component until its
   * render starts produces one render and one patch frame. 0 (default): the
   * updates made in the same event-loop turn. > 0: the updates made within
   * this many milliseconds of the first one, which bounds the frame rate of a
   * busy component (e.g. a chat or ticker receiving many messages per second)
   * at the cost of up to this much extra latency. Client events are never
   * delayed.
   */
  renderBatchMs?: number;
  /**
   * Pub/sub transport for `LiveView#subscribe` / `#broadcast` and
   * `server.broadcast`. Default: an in-memory adapter (one process). Pass a
   * Redis- or NATS-backed adapter to deliver messages across several nodes.
   */
  pubsub?: PubSubAdapter;
  /**
   * Presence (`this.track` / `this.presence`) tuning: heartbeat, TTL, batch
   * window, size limits, drain handoff. Presence runs over `pubsub`.
   */
  presence?: PresenceOptions;
  /**
   * Who the user of a page request is, for `scope: 'user'` stores: a stable
   * id (e.g. from your auth middleware), or undefined for an anonymous
   * request. Only a keyed hash of the id reaches the page and the StateStore.
   */
  resolveUser?: (c: Context) => string | undefined | null | Promise<string | undefined | null>;
  /**
   * A session or user store value no component on this node uses is dropped
   * from memory after this long (re-read from `stateStore` on next use).
   * Default 1800000 ms (30 min).
   */
  storeIdleMs?: number;

  /**
   * Declared effects (see docs/design/effects.md): the mode
   * ('enforce' | 'report' | 'off'), `strict`, and the adapters behind
   * `this.fx` (`db`, `resources`, `fetch`). Default: enforce, not strict.
   */
  effects?: EffectsOptions | EffectRuntime;
  /**
   * Diffs of components whose HTML is at least this many characters run on a
   * libuv worker thread (the Promise-returning Rust diff), so they do not block
   * the event loop; smaller ones stay synchronous because the thread hop costs
   * more than the diff. `0` makes every diff async, `Infinity` none. Default
   * `DEFAULT_ASYNC_DIFF_THRESHOLD`. Async diffs share libuv's thread pool
   * (`UV_THREADPOOL_SIZE`, default 4) with fs and dns.
   */
  asyncDiffThreshold?: number;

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

  /**
   * Dev reload (what `livets dev` uses): every component's state is saved (to
   * `stateStore`, or a file in the OS temp dir) and restored after a restart,
   * changed component modules are swapped in the running process, and
   * `GET /livets/dev/status` reports the last reload. Independent of `dev`.
   *
   * Default: off, except in the process `livets dev` runs. `true` (or
   * options) turns it on for another watcher, `false` keeps it off. Always
   * off when `NODE_ENV=production`.
   */
  devReload?: boolean | DevReloadOptions;

  // ----- Session recording (docs/design/session-replay.md) -----

  /**
   * Records every component's inputs (mount props, events, timer fires,
   * pub/sub messages, uploads, `this.ctx` values) to a JSONL trace per
   * component, which `replay()` from @magnusbag/livets-testing runs again.
   * Default: on outside production (`.livets/traces`), off in production.
   * `false` turns it off; `LIVETS_RECORD=0|1` changes the default.
   */
  record?: false | RecordOptions;

  // ----- Dev tools -----

  /**
   * Dev introspection: records recent activity per component and serves the
   * MCP endpoint for coding agents (`/_livets/mcp`) and the in-page DevTools
   * panel (badge + Alt+Shift+L). Local requests only. Default: on unless
   * `NODE_ENV=production`; `LIVETS_DEVTOOLS=0` / `=1` changes the default.
   * Always off when `NODE_ENV=production`: nothing is constructed or recorded.
   */
  devtools?: boolean | DevtoolsOptions;

  // ----- Production hardening -----

  /**
   * Rate limits. On by default: per connection (in the Rust broker), joins
   * and uploads per client IP. Per-handler limits come from
   * `@Event({ rateLimit })` or `rateLimit.event`. `false` disables all of them.
   */
  rateLimit?: RateLimitOptions | false;
  /**
   * Receives a MetricsEvent for connections, joins, events (with handler,
   * render and diff time and patch bytes), errors, rate-limit hits and queue
   * depth. See `prometheusMetrics()` and `openTelemetryMetrics()`. Unset: no
   * metrics work is done at all.
   */
  metrics?: MetricsSink | MetricsSink[];
}

export interface DevReloadOptions {
  /** File for the dev state store. Default: one per working directory and port in the OS temp dir. */
  stateFile?: string;
}

export interface DevtoolsOptions {
  /** Serve the MCP endpoint at `/_livets/mcp` (default true). */
  mcp?: boolean;
  /** Add the DevTools badge/panel loader to rendered pages (default true). */
  panel?: boolean;
  /** Activity entries kept per component (default 100). */
  activityLimit?: number;
  /** Errors kept server-wide (default 200). */
  errorLimit?: number;
  /** Components (live or recently unmounted) tracked at most (default 200). */
  maxComponents?: number;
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

/** Handler registered with the deprecated `LiveView#on`. */
export type EventHandler = (event: string, payload: EventPayload) => void | Promise<void>;

export interface LiveViewMetadata {
  componentId: string;
  mounted: boolean;
}
