/**
 * LiveTS Server - HTTP and WebSocket server for LiveTS applications
 */

import { Hono, type Context } from 'hono';
import { readFileSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { LiveView, LiveComponent, type LiveViewHost } from './live-view';

// Any component, whatever its State/Props type parameters
type AnyLiveView = LiveView<any, any>;
import { InMemoryPubSub, type PubSubAdapter, type PubSubHandler, type Unsubscribe } from './pubsub';
import { Presence } from './presence';
import { renderLayout } from './renderer';
import {
  createJoinToken,
  decodeJoinToken,
  generateServerSecret,
  verifyJoinToken,
  type MountDescriptor
} from './join-token';
import type { StateStore } from './state-store';
import {
  DevFileStateStore,
  defaultDevStateFile,
  devRunnerPid,
  resolveDevReload,
  storeValueMismatch
} from './dev-state';
import { DevController, type DevSwapResult } from './dev';
import { logStartup } from './startup-log';
import type {
  ServerOptions,
  ComponentProps,
  RenderOptions,
  EventPayload,
  DrainOptions,
  CloseOptions,
  DevtoolsOptions
} from './types';
import { DevIntrospector } from './devtools/introspector';
import { DevtoolsApi } from './devtools/api';
import { registerDevtoolsRoutes, devtoolsLoaderScript, MCP_PATH } from './devtools/routes';
import {
  parseClientFrame,
  encodePatchFrame,
  encodeHookFrame,
  encodeNavigateFrame,
  encodeDrainFrame,
  encodeAckFrame,
  encodeDevFrame,
  type DevFrame,
  encodeRateLimitFrame,
  withPatchRef,
  isEventRef,
  RELOAD_FRAME,
  encodeDevErrorFrame,
  type ClientFrame,
  type DevErrorKind,
  type RateLimitNotice
} from './protocol';
import { getCookie, setCookie } from 'hono/cookie';
import {
  StoreHub,
  DEFAULT_STORE_IDLE_MS,
  deriveScopeKey,
  isSessionId,
  newSessionId,
  type StoreDefinition,
  type StoreHandle,
  type StoreScopeKeys
} from './store';
import { ComponentTaskQueue } from './component-queue';
import { EffectRuntime } from './effects';
import { RustBroker, createRustEngine, buildPatchFrame } from './native';
import {
  acquireDevLock,
  DEV_LOCKED_EXIT_CODE,
  devLockEnabledByDefault,
  DevServerRunningError,
  findProjectRoot,
  type DevLockHandle
} from './dev-lock';
import { receiveUpload, isValidUploadName, UploadError, type UploadedFile } from './uploads';
import {
  DEFAULT_CLOSE_AFTER,
  DEFAULT_CONNECTION_RATE_LIMIT,
  DEFAULT_JOIN_RATE_LIMIT,
  DEFAULT_UPLOAD_RATE_LIMIT,
  MemoryRateLimitStore,
  ViolationCounter,
  parseDuration,
  resolveRateLimit,
  type ConnectionRateLimit,
  type RateLimitDecision,
  type RateLimitStore,
  type ResolvedRateLimit
} from './rate-limit';
import {
  toMetricsHook,
  UNKNOWN_EVENT,
  type EventOutcome,
  type JoinOutcome,
  type MetricsErrorCode,
  type MetricsEvent,
  type RateLimitScope,
  type RenderTrigger
} from './metrics';
import {
  TraceRecorder,
  isProduction,
  resolveRecordOptions,
  type ComponentTrace,
  type MountRecord
} from './trace';
import { installNondeterminismGuard, runInComponentScope } from './event-context';
import {
  createErrorReporter,
  didYouMean,
  isReported,
  LiveTSError,
  DEFAULT_ERROR_LOG,
  type ErrorCode,
  type ErrorRecord,
  type ErrorReport,
  type ErrorReporter
} from './errors';
import { checkTemplate } from './template-check';

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 10_000;
const DEFAULT_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DRAIN_RECONNECT_WINDOW_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const STATE_KEY_PREFIX = 'livets:state:';
// Dev restarts: clients retry at this fixed interval instead of backing off
const DEV_RECONNECT_RETRY_MS = 200;
/**
 * Components whose HTML (the larger of old and new render) is at least this
 * many characters are diffed on a libuv worker thread instead of the JS
 * thread. Chosen from bench/async-diff.mjs (see bench/RESULTS.md).
 */
export const DEFAULT_ASYNC_DIFF_THRESHOLD = 4096;
/** Close code and reason for connections closed for flooding. */
const POLICY_VIOLATION = 1008;
const RATE_LIMIT_CLOSE_REASON = 'rate limit exceeded';
const ALLOW: RateLimitDecision = { allowed: true, retryAfterMs: 0 };

/** Per-event timing, only allocated when metrics are on. */
interface EventTiming {
  component: string;
  /** performance.now() when the frame arrived, and when the event was done. */
  start: number;
  end: number;
  /** performance.now() when its queue task started. */
  taskStart: number;
  queueMs: number;
  handlerMs: number;
  renderMs: number;
  diffMs: number;
  patchBytes: number;
  outcome: EventOutcome;
}

const now = () => performance.now();
const SESSION_COOKIE = 'livets_sid';

/** What a re-created component takes over from the one it replaces. */
interface ComponentIdentity {
  componentId: string;
  props: ComponentProps;
  token: string | undefined;
  keys: StoreScopeKeys;
}

interface MountedComponent {
  component: AnyLiveView;
  html: string;
  /** Dev reload: what state was dropped, for the log and the browser console. */
  notes: string[];
}

/** Dev reload: a component cannot use its saved state (the message says why). */
class RestoredStateError extends Error {}

type ComponentClass = (new (props?: ComponentProps) => AnyLiveView) & { persist?: boolean };

type RustEngineInstance = NonNullable<ReturnType<typeof createRustEngine>>;
type RustBrokerInstance = InstanceType<NonNullable<typeof RustBroker>>;

export class LiveTSServer {
  private components: Map<string, ComponentClass> = new Map();
  private activeComponents: Map<string, AnyLiveView> = new Map();
  // HTML snapshots for diffing; only used when the Rust engine (and its cache) is absent
  private componentHtmlCache: Map<string, string> = new Map();
  private rustEngine?: RustEngineInstance;
  // Rust WS broker
  private rustBroker?: RustBrokerInstance;
  private connectionComponents: Map<string, Set<string>> = new Map();
  // componentId -> connectionId that joined it (with a valid join token)
  private componentConnection: Map<string, string> = new Map();
  // componentId -> timer that reaps it if it isn't (re)joined in time
  private reapTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  // componentId -> tail of the per-component event queue (serializes events)
  private eventQueues = new ComponentTaskQueue();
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
  private readonly presence: Presence;
  private readonly presenceHandoffMs?: number;
  private readonly stores: StoreHub;
  private readonly resolveUser?: ServerOptions['resolveUser'];
  // componentIds whose server-initiated render is scheduled but not started yet
  private pendingRenders: Set<string> = new Set();
  // componentId -> hook pushes made while a server render was pending (sent after it)
  private pendingRenderPushes: Map<string, Array<{ connectionId: string; frame: string }>> =
    new Map();
  // 0: coalesce server-initiated renders within one event-loop turn; > 0: within this window
  private readonly renderBatchMs: number;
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
  private readonly asyncDiffThreshold: number;
  // ----- Rate limiting / metrics -----
  private readonly metrics?: (event: MetricsEvent) => void;
  private readonly rateLimitStore: RateLimitStore;
  private readonly connectionLimit?: Required<ConnectionRateLimit>;
  private readonly joinLimit?: ResolvedRateLimit;
  private readonly uploadLimit?: ResolvedRateLimit;
  private readonly eventLimit?: ResolvedRateLimit;
  private readonly violations?: ViolationCounter;
  private readonly trustProxy: boolean;
  private readonly notifyClient: boolean;
  // connectionId -> client IP (from the broker's Connected event)
  private connectionIps: Map<string, string> = new Map();
  // connectionId -> performance.now() at open (metrics only)
  private connectionOpenedAt: Map<string, number> = new Map();
  // componentId -> tasks queued or running (metrics only)
  private queueDepths: Map<string, number> = new Map();
  // ----- Dev tools (undefined in production: nothing is recorded) -----
  private readonly introspector?: DevIntrospector;
  private readonly devApi?: DevtoolsApi;
  private readonly devPanel: boolean = false;
  // ----- Session recording (see docs/design/session-replay.md) -----
  private readonly recorder?: TraceRecorder;
  private devLock?: DevLockHandle;
  private releaseDevLockOnExit?: () => void;
  /** Development mode: errors are sent to the browser overlay (see ServerOptions.dev). */
  readonly dev: boolean;
  /** Coded error log: console, plus the JSONL file in dev (see ServerOptions.errorLog). */
  readonly reporter: ErrorReporter;
  /** Dev: template findings already reported, per component class (once each). */
  private reportedTemplateFindings: WeakMap<object, Set<string>> = new WeakMap();
  // ----- Dev reload (see docs/design/dev-reload.md) -----
  private readonly devReload: boolean;
  private readonly devController?: DevController;
  private readonly childStateNotes: string[] = [];

  constructor(options: ServerOptions) {
    this.port = options.port ?? 3000;
    this.host = options.host ?? 'localhost';
    this.app = options.app;
    this.wsPort = options.wsPort ?? this.port + 1;
    this.wsPublicUrl = options.wsPublicUrl;
    this.allowedOrigins = options.allowedOrigins;
    this.dev = options.dev ?? process.env.NODE_ENV !== 'production';
    const errorLog = options.errorLog ?? DEFAULT_ERROR_LOG;
    this.reporter = createErrorReporter({
      jsonlPath: this.dev && errorLog !== false ? errorLog : undefined
    });
    this.secret = this.resolveSecret(options.secret);
    const devReload = resolveDevReload(options.devReload);
    this.devReload = devReload !== undefined;
    this.stateStore =
      options.stateStore ??
      (devReload
        ? new DevFileStateStore(devReload.stateFile ?? defaultDevStateFile(this.port))
        : undefined);
    this.stateTtlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
    this.recoveryMaxAgeMs = options.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS;
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
    this.reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.asyncDiffThreshold = options.asyncDiffThreshold ?? DEFAULT_ASYNC_DIFF_THRESHOLD;
    if (!(this.asyncDiffThreshold >= 0)) {
      throw new Error('asyncDiffThreshold must be a number >= 0 (or Infinity)');
    }
    this.pubsub =
      options.pubsub ??
      new InMemoryPubSub({
        onHandlerError: (topic, error) =>
          this.reporter.report({
            code: 'LTS0010',
            message: `Error in pub/sub handler for topic '${topic}': ${errorMessage(error)}`,
            error
          })
      });
    const record = resolveRecordOptions(options.record);
    if (record) this.recorder = new TraceRecorder(record);
    // Warn about Date.now()/new Date()/Math.random() in component code
    if (!isProduction()) installNondeterminismGuard();
    this.presence = new Presence(this.pubsub, options.presence);
    this.presenceHandoffMs = options.presence?.handoffMs;
    this.resolveUser = options.resolveUser;
    this.stores = new StoreHub({
      pubsub: this.pubsub,
      stateStore: this.stateStore,
      stateTtlMs: this.stateTtlMs,
      idleMs: options.storeIdleMs ?? DEFAULT_STORE_IDLE_MS,
      savedValueMismatch: this.devReload ? storeValueMismatch : undefined
    });
    const devtools = LiveTSServer.resolveDevtools(options.devtools);
    if (devtools) {
      const dev = new DevIntrospector({
        perComponentLimit: devtools.activityLimit,
        errorLimit: devtools.errorLimit,
        maxComponents: devtools.maxComponents
      });
      this.introspector = dev;
      this.devPanel = devtools.panel !== false;
      this.devApi = new DevtoolsApi(dev, {
        activeComponents: () => this.activeComponents,
        connections: () => this.connectionComponents,
        connectionOf: id => this.componentConnection.get(id),
        cachedHtml: id => this.getCachedHtml(id),
        dispatch: (id, name, payload) => this.devDispatch(id, name, payload)
      });
    }
    this.renderBatchMs = nonNegativeMs(options.renderBatchMs);
    this.liveViewHost = {
      requestRender: componentId => this.requestRender(componentId),
      pubsub: this.pubsub,
      stores: this.stores,
      presence: this.presence,
      effects:
        options.effects instanceof EffectRuntime
          ? options.effects
          : new EffectRuntime(options.effects ?? {}),
      reporter: this.reporter,
      inspectRender: this.dev
        ? (component, html) => this.inspectRender(component, html)
        : undefined,
      savedStateMismatch: this.devReload
        ? (child, saved) => this.childStateMismatch(child, saved)
        : undefined,
      reportError: this.introspector
        ? (componentId, what, error) => this.introspector?.recordError(componentId, what, error)
        : undefined
    };

    // Before binding any port: a second dev server says where the first one is
    this.takeDevLock(options.devLock);

    this.metrics = toMetricsHook(options.metrics);
    const rl = options.rateLimit === false ? undefined : (options.rateLimit ?? {});
    this.rateLimitStore = rl?.store ?? new MemoryRateLimitStore();
    if (rl && rl.connection !== false) {
      this.connectionLimit = { ...DEFAULT_CONNECTION_RATE_LIMIT, ...(rl.connection ?? {}) };
    }
    if (rl && rl.join !== false) {
      this.joinLimit = resolveRateLimit(rl.join ?? DEFAULT_JOIN_RATE_LIMIT);
    }
    if (rl && rl.upload !== false) {
      this.uploadLimit = resolveRateLimit(rl.upload ?? DEFAULT_UPLOAD_RATE_LIMIT);
    }
    if (rl?.event) {
      this.eventLimit = resolveRateLimit(rl.event);
    }
    if (rl && rl.closeAfter !== false) {
      const c = rl.closeAfter ?? DEFAULT_CLOSE_AFTER;
      if (!(c.violations >= 1)) throw new Error('rateLimit.closeAfter.violations must be >= 1');
      this.violations = new ViolationCounter(c.violations, parseDuration(c.per));
    }
    this.trustProxy = rl?.trustProxy ?? false;
    this.notifyClient = rl?.notifyClient ?? true;

    // Initialize Rust engine/broker if available
    this.rustEngine = createRustEngine();
    if (!this.rustEngine) {
      logStartup('📝 Using JavaScript fallback for DOM manipulation');
    }

    // Initialize Rust broker if available
    if (RustBroker) {
      try {
        this.rustBroker = new RustBroker();
        this.rustBroker.setEventHandler((...args: any[]) => {
          // Handle broker events from Rust
          const evtJson = args[1];
          this.handleBrokerEvent(evtJson);
        });
        this.setupWebSocketServer();
      } catch (error) {
        this.reporter.report({
          code: 'LTS0302',
          message: `The Rust WebSocket broker failed to start on ${this.host}:${this.wsPort}: ${errorMessage(error)}`,
          error
        });
        this.rustBroker = undefined;
      }
    } else {
      logStartup('📝 Rust broker not available, will use Node.js WebSocket fallback');
    }

    this.setupMiddleware();
    if (this.devApi) {
      const mcp = devtools?.mcp !== false;
      registerDevtoolsRoutes(this.app, this.devApi, LiveTSServer.coreVersion(), { mcp });
      const parts = [
        mcp ? `MCP at http://localhost:${this.port}${MCP_PATH}` : '',
        this.devPanel ? 'panel: Alt+Shift+L' : ''
      ].filter(Boolean);
      logStartup(`🔎 LiveTS dev tools on${parts.length ? ': ' + parts.join(', ') : ''}`);
    }
    if (options.healthPath) {
      this.setupHealthCheck(options.healthPath);
    }
    if (this.devReload) {
      this.devController = new DevController(
        {
          classesInUse: () => this.componentClassesInUse(),
          swapClasses: pairs => this.swapComponentClasses(pairs),
          broadcastDev: frame => this.broadcastDev(frame),
          shutdown: () => this.close({ drain: { reconnectWindowMs: 50, timeoutMs: 2000 } })
        },
        this.app,
        { port: this.port, host: this.host, lockPath: this.devLock?.path }
      );
    }
  }

  /** Path of the dev lock file this server holds, if any. */
  get devLockPath(): string | undefined {
    return this.devLock?.path;
  }

  private takeDevLock(option: ServerOptions['devLock']): void {
    const enabled = option === undefined ? devLockEnabledByDefault() : option !== false;
    if (!enabled) return;
    const root =
      typeof option === 'object' && option.root ? option.root : findProjectRoot(process.cwd());
    const wildcard = ['0.0.0.0', '::', '[::]', ''].includes(this.host);
    let urlHost = wildcard ? 'localhost' : this.host;
    if (urlHost.includes(':') && !urlHost.startsWith('[')) urlHost = `[${urlHost}]`;
    try {
      const runner = this.devReload ? devRunnerPid() : undefined;
      const result = acquireDevLock({
        root,
        pid: runner,
        port: this.port,
        wsPort: this.wsPort,
        url: `http://${urlHost}:${this.port}`
      });
      if (result.status === 'other-port') {
        logStartup(
          `ℹ️  LiveTS: another dev server runs in this project at ${result.running.url} ` +
            `(pid ${result.running.pid}); this one is not recorded in .livets/dev.json`
        );
        return;
      }
      this.devLock = result.handle;
      // `livets dev` owns the lock across restarts and removes it when it stops
      if (runner !== undefined) return;
      this.releaseDevLockOnExit = () => this.devLock?.release();
      process.once('exit', this.releaseDevLockOnExit);
    } catch (e) {
      if (e instanceof DevServerRunningError) {
        console.error(e.message);
        process.exit(this.devReload && devRunnerPid() ? DEV_LOCKED_EXIT_CODE : 1);
      }
      // A read-only checkout must not stop the app from starting
      console.warn(`⚠️  LiveTS: could not write the dev lock: ${(e as Error).message}`);
    }
  }

  private releaseDevLock(): void {
    if (!this.releaseDevLockOnExit) return; // released, or held for `livets dev`
    this.devLock?.release();
    process.removeListener('exit', this.releaseDevLockOnExit);
    this.releaseDevLockOnExit = undefined;
  }

  /**
   * Registers a LiveView component with a simple path-based route
   */
  registerComponent<T extends AnyLiveView>(
    path: string,
    // Props are built from the query string, so the constructor's props type is not checked here
    ComponentClass: new (props: never) => T,
    options?: RenderOptions
  ): void {
    this.registerSimpleComponent(path, ComponentClass as unknown as ComponentClass, options);
  }

  private registerSimpleComponent<T extends AnyLiveView>(
    path: string,
    ComponentClass: new (props?: ComponentProps) => T,
    options?: RenderOptions
  ): void {
    if (ComponentClass.prototype instanceof LiveComponent) {
      throw new Error(
        `${ComponentClass.name} is a LiveComponent: render it from a LiveView with this.child(...), not as a route`
      );
    }
    this.components.set(path, ComponentClass);
    this.introspector?.routeRegistered(path, ComponentClass.name, options?.title);

    this.app.get(path, async c => {
      let componentId = '';
      // Looked up per request: a hot swap re-points the route to a new class
      const Current = this.components.get(path) ?? ComponentClass;
      try {
        const props = this.extractPropsFromContext(c);
        const { keys, newSessionId } = await this.resolveStoreScope(c);
        const component = new Current(props);
        componentId = component.getComponentId();
        // The token carries a signed mount descriptor so any node can recover it
        component._setJoinToken(
          createJoinToken(this.secret, componentId, {
            route: path,
            props,
            ...keys,
            reporter: this.reporter
          })
        );
        component._setStoreScope(keys);
        this.attachHookPushSink(component);
        component._attachHost(this.liveViewHost);
        const trace = this.startTrace(component, path);
        const seq = trace?.begin({ t: 'mount', props });

        let html: string;
        const t0 = this.introspector ? performance.now() : 0;
        try {
          // Mount the component
          await component._mount();
          if (newSessionId && component._usesSessionStore()) {
            this.setSessionCookie(c, newSessionId);
          }

          // Render the component
          try {
            html = component._render();
          } catch (e) {
            await component._unmount().catch(() => {});
            throw e;
          }
        } catch (e) {
          this.traceFailed(trace, seq, e);
          if (trace) void this.recorder!.finish(componentId);
          throw e;
        }
        trace?.end();
        trace?.check(seq!, html);

        // Store active component; reap it if no client joins it in time
        this.activeComponents.set(componentId, component);
        this.introspector?.componentMounted(
          componentId,
          Current.name,
          path,
          props,
          performance.now() - t0,
          'http'
        );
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
        const name = Current.name || 'component';
        // mount() failures were already reported (LTS0005) by the component
        if (!isReported(error)) {
          this.reporter.report({
            code: 'LTS0004',
            message: `Error rendering ${name} for ${path}: ${errorMessage(error)}`,
            component: name,
            route: path,
            error
          });
        }
        this.introspector?.recordError(componentId, `GET ${path} (mount/render)`, error);
        this.emitError('mount_error', Current.name, undefined, error);
        if (this.dev) {
          return c.html(renderDevErrorPage(Current.name, path, error), 500 as any);
        }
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
    this.releaseDevLock();
    if (options.drain) {
      await this.drain(options.drain === true ? {} : options.drain);
    } else if (this.devReload) {
      await this.saveDevState();
    }
    // After a drain peers hold this node's presence for the handoff; without
    // one they drop it now. Either way, unmounting below announces nothing.
    this.presence.close();
    for (const timer of this.reapTimers.values()) {
      clearTimeout(timer);
    }
    this.reapTimers.clear();

    if (this.rustBroker) {
      try {
        await this.rustBroker.stop();
      } catch (e) {
        this.reportBrokerStopFailure(e);
      }
    }

    // Clean up active components
    for (const componentId of [...this.activeComponents.keys()]) {
      await this.destroyComponent(componentId);
    }
    await this.stores.close();
    await this.recorder?.flushAll();
    this.activeComponents.clear();
    this.componentHtmlCache.clear();
    this.componentConnection.clear();
    this.connectionComponents.clear();
    this.eventQueues.clear();
    this.hookPushBuffers.clear();
    this.pendingRenders.clear();
    this.pendingRenderPushes.clear();
    this.componentsInEvent.clear();
    this.everJoined.clear();
    this.uploadDirs.clear();
    if (this.stateStore instanceof DevFileStateStore) {
      this.stateStore.close();
    }
    this.connectionIps.clear();
    this.connectionOpenedAt.clear();
    this.queueDepths.clear();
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
    const m = this.metrics;
    const t0 = m ? now() : 0;
    const outcome = await this.joinComponent(connectionId, componentId, token);
    if (m) {
      m({
        type: 'join',
        component: this.componentLabel(componentId),
        outcome,
        durationMs: now() - t0
      });
    }
    return outcome === 'ok' || outcome === 'reconnect' || outcome === 'recovered';
  }

  private async joinComponent(
    connectionId: string,
    componentId: string,
    token: string
  ): Promise<JoinOutcome> {
    if (this.draining) {
      // Shutting down: send the client elsewhere (it reconnects, no reload)
      this.send(connectionId, this.drainFrame());
      return 'draining';
    }
    if (this.joinLimit) {
      const ip = this.connectionIps.get(connectionId) ?? `conn:${connectionId}`;
      // Await only an async store: the recovery below must register synchronously
      // so an event racing this join waits for it.
      const checked = this.consumeLimit(`j:${ip}`, this.joinLimit);
      const decision = isPromise(checked) ? await checked : checked;
      if (!decision.allowed) {
        this.onLimited(connectionId, 'join', {
          scope: 'join',
          componentId,
          join: true,
          retryAfterMs: decision.retryAfterMs
        });
        return 'rate_limited';
      }
    }
    const pending = this.recovering.get(componentId);
    if (pending) {
      await pending.catch(() => false);
    }
    if (!this.activeComponents.has(componentId)) {
      return this.recoverOrReload(connectionId, componentId, token);
    }
    if (!verifyJoinToken(this.secret, componentId, token)) {
      this.reporter.report({
        code: 'LTS0201',
        message: `Rejected join for component ${componentId.slice(0, 64)}: invalid token.`,
        ...this.componentFields(componentId)
      });
      this.emitError('invalid_token', this.componentLabel(componentId));
      return 'rejected';
    }
    const boundTo = this.componentConnection.get(componentId);
    if (boundTo !== undefined && boundTo !== connectionId) {
      // Already driven by another live connection
      this.reporter.report({
        code: 'LTS0202',
        message: `Rejected join for component ${componentId}: already joined by another connection.`,
        ...this.componentFields(componentId)
      });
      return 'rejected';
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
      // Presence tracked in mount() takes effect now (and shows in the sync)
      this.activeComponents.get(componentId)?._markJoined();
      // Bring the client up to date with state changed while it was not joined
      const reconnect = this.everJoined.has(componentId);
      this.introspector?.record({
        componentId,
        kind: 'join',
        source: reconnect ? 'reconnect' : 'first join',
        message: `connection ${connectionId}`
      });
      this.everJoined.add(componentId);
      await this.enqueueComponentTask(componentId, 'join sync', () =>
        this.syncJoinedClient(connectionId, componentId, reconnect)
      );
      return reconnect ? 'reconnect' : 'ok';
    }
    return 'ok';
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
    this.introspector?.record({ componentId, kind: 'leave', source: 'navigated away' });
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
    return this.queueClientEvent(connectionId, componentId, eventName, payload, ref, 'client');
  }

  private queueClientEvent(
    connectionId: string,
    componentId: string,
    eventName: string,
    payload: EventPayload,
    ref: number | undefined,
    source: string
  ): Promise<void> {
    const pending = typeof componentId === 'string' ? this.recovering.get(componentId) : undefined;
    if (pending) {
      // An event raced the join that is re-mounting this component
      return pending.then(
        () => this.queueClientEvent(connectionId, componentId, eventName, payload, ref, source),
        () => undefined
      );
    }
    const m = this.metrics;
    const t0 = m ? now() : 0;
    // Metrics label the event's origin: a DOM event or a client hook
    const metricsSource = source === 'hook' ? 'hook' : 'dom';
    const eventRef = isEventRef(ref) ? ref : undefined;
    if (typeof componentId === 'string' && !this.activeComponents.has(componentId)) {
      this.send(connectionId, RELOAD_FRAME);
      this.sendAck(connectionId, componentId, eventRef);
      if (m) {
        this.emitEvent(this.newTiming(UNKNOWN_EVENT, t0, 'rejected'), UNKNOWN_EVENT, metricsSource);
      }
      return Promise.resolve();
    }
    if (
      typeof componentId !== 'string' ||
      typeof eventName !== 'string' ||
      this.componentConnection.get(componentId) !== connectionId
    ) {
      this.reporter.report({
        code: 'LTS0207',
        message: `Rejected event '${String(eventName).slice(0, 64)}' for component ${String(componentId).slice(0, 64)}: not joined on connection ${connectionId}.`,
        ...(typeof componentId === 'string' ? this.componentFields(componentId) : {}),
        event: typeof eventName === 'string' ? eventName.slice(0, 128) : undefined
      });
      if (this.introspector && typeof componentId === 'string') {
        this.introspector.record({
          componentId,
          kind: 'error',
          name: String(eventName).slice(0, 128),
          source,
          error: `Rejected event: component not joined on connection ${connectionId}`
        });
      }
      if (typeof componentId === 'string') this.sendAck(connectionId, componentId, eventRef);
      if (m) {
        const label = this.componentLabel(componentId);
        this.emitError('not_joined', label);
        this.emitEvent(
          this.newTiming(label, t0, 'rejected'),
          this.eventLabel(componentId, eventName),
          metricsSource
        );
      }
      return Promise.resolve();
    }

    let acked = false;
    return this.enqueueComponentTask(componentId, `event '${eventName}'`, async () => {
      const timing = m ? this.newTiming(this.componentLabel(componentId), t0, 'ok') : undefined;
      if (timing) {
        timing.taskStart = now();
        timing.queueMs = timing.taskStart - t0;
      }
      try {
        const check = this.checkEventLimit(connectionId, componentId, eventName, eventRef);
        if (check !== false && (await check)) {
          if (timing) timing.outcome = 'rate_limited';
          return;
        }
        await this.withHookPushBuffer(componentId, async () => {
          acked = await this.runClientEvent(
            connectionId,
            componentId,
            eventName,
            payload ?? {},
            eventRef,
            source,
            timing
          );
        });
      } finally {
        // Every event ref is acknowledged exactly once (patch frame or "a")
        if (!acked) this.sendAck(connectionId, componentId, eventRef);
        if (timing) {
          this.emitEvent(timing, this.eventLabel(componentId, eventName), metricsSource);
        }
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
    const m = this.metrics;
    if (m) {
      const depth = (this.queueDepths.get(componentId) ?? 0) + 1;
      this.queueDepths.set(componentId, depth);
      m({ type: 'queue', component: this.componentLabel(componentId), depth });
    }
    const tail = this.eventQueues.enqueue(componentId, label, task, e => {
      this.reporter.report({
        code: 'LTS0021',
        message: `Error processing ${label} for component ${componentId}: ${errorMessage(e)}`,
        ...this.componentFields(componentId),
        error: e
      });
      this.introspector?.recordError(componentId, label, e);
    });
    if (m) {
      // Registered before the caller can await `tail`, so it runs first
      void tail.then(() => {
        const left = (this.queueDepths.get(componentId) ?? 1) - 1;
        if (left > 0) this.queueDepths.set(componentId, left);
        else this.queueDepths.delete(componentId);
      });
    }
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
    return this.queueClientEvent(
      connectionId,
      componentId,
      eventName,
      payload as EventPayload,
      undefined,
      'hook'
    );
  }

  /** Wires `LiveView.pushEvent()` of a component to this server. */
  private attachHookPushSink(component: AnyLiveView): void {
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
      throw new LiveTSError({
        code: 'LTS0017',
        message: `pushEvent() needs a non-empty event name, got ${JSON.stringify(name)}.`,
        ...this.componentFields(componentId)
      });
    }
    const frame = encodeHookFrame(componentId, name, payload);
    this.introspector?.record({
      componentId,
      kind: 'push',
      name,
      payload,
      message: this.componentConnection.has(componentId) ? undefined : 'dropped: no browser joined'
    });
    const buffer = this.hookPushBuffers.get(componentId);
    if (buffer) {
      buffer.push(frame);
      return;
    }
    // Outside an event (timer, pub/sub handler): not joined now means dropped.
    // If a render requested by an earlier setState is still pending, the push
    // waits for it; otherwise it goes through the component's queue. Only send
    // to the connection joined at push time; a push must not reach a later
    // (re)joined connection.
    const connectionId = this.componentConnection.get(componentId);
    if (connectionId === undefined) return;
    if (this.pendingRenders.has(componentId)) {
      // A setState before this push scheduled a render that has not run yet:
      // send the push right after that render's patch.
      let pushes = this.pendingRenderPushes.get(componentId);
      if (!pushes) {
        pushes = [];
        this.pendingRenderPushes.set(componentId, pushes);
      }
      pushes.push({ connectionId, frame });
      return;
    }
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

  /**
   * This node's presence tracker: `list(topic)`, `watch(topic, fn)`, and
   * `track` / `untrack` for presence that no component owns.
   */
  getPresence(): Presence {
    return this.presence;
  }

  /** The PubSubAdapter this server uses (the in-memory default unless `pubsub` was given). */
  /**
   * A global store's handle for code outside components, e.g. an HTTP route
   * that flips a feature flag: `(await server.store(flags)).actions.enable('beta')`.
   * Session and user stores are only reachable from their components.
   */
  store<D extends StoreDefinition<any, any>>(store: D): Promise<StoreHandle<D>> {
    return this.stores.global(store);
  }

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
      stores: this.stores.size,
      ...this.getResourceStats()
    };
  }

  /** Managed timers and pub/sub subscriptions held by live components. */
  private getResourceStats(): { timers: number; subscriptions: number; presences: number } {
    let timers = 0;
    let subscriptions = 0;
    let presences = 0;
    for (const component of this.activeComponents.values()) {
      const counts = component._resourceCounts();
      timers += counts.timers;
      subscriptions += counts.subscriptions;
      presences += counts.presences;
    }
    return { timers, subscriptions, presences };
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
    // The next process (e.g. a watch-mode restart) may take the lock now
    this.releaseDevLock();
    this.drainReconnectWindowMs = options.reconnectWindowMs ?? DEFAULT_DRAIN_RECONNECT_WINDOW_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

    // Peers keep this node's presence while its clients reconnect elsewhere
    this.presence.shutdown(
      this.presenceHandoffMs ?? this.drainReconnectWindowMs + this.reconnectGraceMs
    );

    this.drainPromise = (async () => {
      const inFlight = [
        ...this.eventQueues.pending(),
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
      if (this.devReload) {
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
          this.reportBrokerStopFailure(e);
        }
      }
    })();
    return this.drainPromise;
  }

  /** Drain frame; with dev reload on, clients also retry at a fixed short interval. */
  private drainFrame(): string {
    return encodeDrainFrame(
      this.drainReconnectWindowMs,
      this.devReload ? DEV_RECONNECT_RETRY_MS : undefined
    );
  }

  /** Secret from options, else LIVETS_SECRET, else random (with a production warning). */
  private resolveSecret(secret: string | Buffer | undefined): string | Buffer {
    const value = secret ?? process.env.LIVETS_SECRET;
    if (value === undefined || value.length === 0) {
      if (process.env.NODE_ENV === 'production') {
        this.reporter.report({
          code: 'LTS0304',
          message:
            'No `secret` (or LIVETS_SECRET) is set in production. A random per-process secret is ' +
            'used, so after a restart, or with several nodes, clients cannot be recovered and ' +
            'fall back to a full page reload.'
        });
      }
      return generateServerSecret();
    }
    if (value.length < 32) {
      this.reporter.report({
        code: 'LTS0305',
        message: `The LiveTS \`secret\` is ${value.length} bytes long; use at least 32.`
      });
    }
    return value;
  }

  private reportBrokerStopFailure(error: unknown): void {
    this.reporter.report({
      code: 'LTS0303',
      message: `Stopping the Rust WebSocket broker failed: ${errorMessage(error)}`,
      error
    });
  }

  /** Component class and id fields for a report, when the component is known. */
  private componentFields(componentId: string): Pick<ErrorReport, 'component' | 'componentId'> {
    const component = this.activeComponents.get(componentId);
    return component
      ? { component: componentName(component), componentId }
      : { componentId: componentId.slice(0, 64) };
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
  ): Promise<JoinOutcome> {
    const descriptor = decodeJoinToken(this.secret, token);
    if (!descriptor || descriptor.componentId !== componentId || !this.canRecover(descriptor)) {
      this.reporter.report(this.unknownComponentReport(componentId, descriptor));
      if (!descriptor || descriptor.componentId !== componentId) {
        this.emitError('invalid_token', UNKNOWN_EVENT);
      }
      this.send(connectionId, RELOAD_FRAME);
      return 'reload';
    }

    const recovery = this.recoverComponent(connectionId, descriptor);
    this.recovering.set(componentId, recovery);
    let ok = false;
    try {
      ok = await recovery;
    } catch (e) {
      if (!isReported(e)) {
        const route = this.recoveringRoute(token);
        this.reporter.report({
          code: 'LTS0206',
          message: `Re-mounting component ${componentId.slice(0, 64)} from its join token failed: ${errorMessage(e)}`,
          componentId: componentId.slice(0, 64),
          component: route !== undefined ? this.components.get(route)?.name : undefined,
          route,
          error: e
        });
      }
      this.emitError('recovery_error', descriptor.route ?? UNKNOWN_EVENT, undefined, e);
    } finally {
      if (this.recovering.get(componentId) === recovery) {
        this.recovering.delete(componentId);
      }
    }
    if (!ok) {
      // Draining started meanwhile: send the client elsewhere instead of reloading
      this.send(connectionId, this.draining ? this.drainFrame() : RELOAD_FRAME);
      return this.draining ? 'draining' : 'reload';
    }
    return 'recovered';
  }

  /** Report for a join of a component this server cannot re-mount. */
  private unknownComponentReport(
    componentId: string,
    descriptor: MountDescriptor | null
  ): ErrorReport {
    const id = componentId.slice(0, 64);
    const prefix = `Unknown component ${id} on join; telling the client to reload.`;
    if (!descriptor || descriptor.componentId !== componentId) {
      return {
        code: 'LTS0203',
        componentId: id,
        message: `${prefix} Its join token is invalid or was signed with another secret.`
      };
    }
    if (descriptor.route === undefined || !this.components.has(descriptor.route)) {
      return {
        code: 'LTS0204',
        componentId: id,
        route: descriptor.route,
        message: `${prefix} No component is registered for route ${JSON.stringify(descriptor.route)} on this server.`,
        options: [...this.components.keys()],
        optionsLabel: 'Registered routes',
        didYouMean:
          descriptor.route !== undefined
            ? didYouMean(descriptor.route, this.components.keys())
            : undefined
      };
    }
    return {
      code: 'LTS0205',
      componentId: id,
      route: descriptor.route,
      message: `${prefix} Its join token is older than recoveryMaxAgeMs (${this.recoveryMaxAgeMs} ms).`
    };
  }

  /** The route in a (verified) join token, for error reports. */
  private recoveringRoute(token: string): string | undefined {
    return decodeJoinToken(this.secret, token)?.route;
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
    const keys: StoreScopeKeys = {};
    if (descriptor.session !== undefined) keys.session = descriptor.session;
    if (descriptor.user !== undefined) keys.user = descriptor.user;
    // Fresh issue time, so a long-lived tab keeps a recoverable token
    const token = createJoinToken(this.secret, componentId, {
      route,
      props,
      ...keys,
      reporter: this.reporter
    });

    const identity: ComponentIdentity = { componentId, props, token, keys };
    let mounted: MountedComponent;
    try {
      mounted = await this.mountRecovered(ComponentClass, route, identity, true);
    } catch (e) {
      if (!(e instanceof RestoredStateError)) throw e;
      // Dev reload: the saved state broke the new code; start from a fresh mount
      mounted = await this.mountRecovered(ComponentClass, route, identity, false);
      mounted.notes.push(stateDroppedNote(ComponentClass, e.message));
    }
    const { component, html } = mounted;

    // Defensive: a drain started (or the id appeared) while we were mounting
    if (this.activeComponents.has(componentId) || this.draining) {
      await component._unmount().catch(() => {});
      return false;
    }

    this.activeComponents.set(componentId, component);
    this.introspector?.componentMounted(
      componentId,
      ComponentClass.name,
      route,
      props,
      0,
      'recovery'
    );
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
    component._markJoined();

    // Full replace of the root: the client's DOM may hold any older render
    this.send(connectionId, encodePatchFrame(componentId, [['e', '', html]]));
    this.sendDevNotes(connectionId, mounted.notes);
    await this.persistState(component);
    return true;
  }

  /** Creates a component with a given identity, wired to this server but not mounted. */
  private createInstance(ComponentClass: ComponentClass, identity: ComponentIdentity): AnyLiveView {
    const component = new ComponentClass(identity.props);
    component._adoptComponentId(identity.componentId);
    if (identity.token !== undefined) component._setJoinToken(identity.token);
    component._setStoreScope(identity.keys);
    this.attachHookPushSink(component);
    component._attachHost(this.liveViewHost);
    return component;
  }

  /**
   * Mounts and renders a recovered component. With `restore`, persisted state
   * is applied before the first render; with dev reload on, a render that
   * then fails throws a RestoredStateError.
   */
  private async mountRecovered(
    ComponentClass: ComponentClass,
    route: string,
    identity: ComponentIdentity,
    restore: boolean
  ): Promise<MountedComponent> {
    const { componentId, props } = identity;
    const component = this.createInstance(ComponentClass, identity);
    const trace = this.startTrace(component, route);
    const mountRecord: Omit<MountRecord, 'seq' | 'ts'> = { t: 'mount', props };
    const seq = trace?.begin(mountRecord);

    let html: string;
    const notes: string[] = [];
    try {
      await component._mount();
      let restored: string | undefined;
      try {
        if (restore) {
          const result = await this.restoreState(component, ComponentClass);
          restored = result.restored;
          if (result.note) notes.push(result.note);
        }
        // Replay applies the same persisted state before the first render
        if (restored !== undefined) mountRecord.restore = restored;
        const t = this.metrics ? now() : 0;
        html = component._render();
        if (this.metrics) this.emitRender(ComponentClass.name, 'recover', now() - t, 0, 0);
        notes.push(...this.takeChildStateNotes());
      } catch (e) {
        await component._unmount().catch(() => {});
        this.takeChildStateNotes();
        if (this.devReload && restored !== undefined) {
          throw new RestoredStateError(`render failed: ${errorMessage(e)}`);
        }
        throw e;
      }
    } catch (e) {
      this.traceFailed(trace, seq, e);
      if (trace) void this.recorder!.finish(componentId);
      throw e;
    }
    trace?.end();
    trace?.check(seq!, html);
    return { component, html, notes };
  }

  /** Classes whose state is saved: opt-in ones, and with dev reload on all of them. */
  private shouldPersist(ComponentClass: ComponentClass): boolean {
    return ComponentClass.persist === true || this.devReload;
  }

  /**
   * Applies persisted state, if any; returns the JSON it applied. With dev
   * reload on, state whose shape no longer matches the component's fresh
   * state is discarded, and `note` says why.
   */
  private async restoreState(
    component: AnyLiveView,
    ComponentClass: ComponentClass
  ): Promise<{ restored?: string; note?: string }> {
    if (!this.stateStore || !this.shouldPersist(ComponentClass)) return {};
    const key = STATE_KEY_PREFIX + component.getComponentId();
    let saved: string | undefined;
    try {
      saved = await this.stateStore.get(key);
    } catch (e) {
      component._report({
        code: 'LTS0401',
        message: `StateStore.get('${key}') failed for ${componentName(component)}: ${errorMessage(e)}`,
        error: e
      });
      this.introspector?.recordError(component.getComponentId(), 'StateStore.get', e);
      return {};
    }
    if (saved === undefined) return {};
    try {
      const mismatch = this.devReload ? component._savedStateMismatch(JSON.parse(saved)) : null;
      if (mismatch) {
        await this.stateStore.delete(key).catch(() => {});
        return { note: stateDroppedNote(ComponentClass, mismatch) };
      }
      component._restoreState(saved);
      return { restored: saved };
    } catch (e) {
      component._report({
        code: 'LTS0402',
        message: `Discarding unreadable persisted state '${key}' of ${componentName(component)}: ${errorMessage(e)}`,
        error: e
      });
      await this.stateStore.delete(key).catch(() => {});
      return {};
    }
  }

  /** Saves an opt-in component's state; writes per component stay in order. */
  private persistState(component: AnyLiveView): Promise<void> {
    const store = this.stateStore;
    const ComponentClass = component.constructor as ComponentClass;
    if (!store || !this.shouldPersist(ComponentClass)) return Promise.resolve();

    const componentId = component.getComponentId();
    let json: string;
    try {
      json = component._snapshotState();
    } catch (e) {
      component._report({
        code: 'LTS0403',
        message: `Cannot serialize the state of ${componentName(component)}: ${errorMessage(e)}`,
        error: e
      });
      this.introspector?.recordError(componentId, 'serializeState (persist)', e);
      return Promise.resolve();
    }
    const key = STATE_KEY_PREFIX + componentId;
    const previous = this.persistQueues.get(componentId) ?? Promise.resolve();
    const tail = previous
      .then(() => store.set(key, json, this.stateTtlMs))
      .catch(e => {
        component._report({
          code: 'LTS0404',
          message: `StateStore.set('${key}') failed for ${componentName(component)}: ${errorMessage(e)}`,
          error: e
        });
        this.introspector?.recordError(componentId, 'StateStore.set', e);
        this.emitError('store_error', componentName(component), undefined, e);
      });
    this.persistQueues.set(componentId, tail);
    void tail.then(() => {
      if (this.persistQueues.get(componentId) === tail) {
        this.persistQueues.delete(componentId);
      }
    });
    return tail;
  }

  // ===== Dev reload: state across restarts, hot swap, CSS reload =====

  /** True when dev reload is on (`devReload`, or the process runs under `livets dev`). */
  isDevReload(): boolean {
    return this.devReload;
  }

  /** Saves every live component's state and flushes the dev state store. */
  private async saveDevState(): Promise<void> {
    await Promise.allSettled([...this.activeComponents.values()].map(c => this.persistState(c)));
    await Promise.allSettled([...this.persistQueues.values()]);
    if (this.stateStore instanceof DevFileStateStore) {
      await this.stateStore.flush();
    }
  }

  /** Classes registered on a route or used by a live component. */
  private *componentClassesInUse(): Iterable<ComponentClass> {
    yield* this.components.values();
    for (const component of this.activeComponents.values()) {
      yield component.constructor as ComponentClass;
    }
  }

  private broadcastDev(frame: DevFrame): void {
    const message = encodeDevFrame(frame);
    for (const connectionId of this.connectionComponents.keys()) {
      this.send(connectionId, message);
    }
  }

  private sendDevNotes(connectionId: string | undefined, notes: string[]): void {
    for (const note of notes) {
      const message = `[livets] dev: ${note}`;
      console.warn(message);
      if (connectionId !== undefined) {
        this.send(connectionId, encodeDevFrame({ type: 'note', message }));
      }
    }
  }

  /**
   * A child about to get saved state back during its root's first render: null
   * if it fits, else why not (the child then keeps its fresh state).
   */
  private childStateMismatch(child: AnyLiveView, saved: unknown): string | null {
    const mismatch = child._savedStateMismatch(saved);
    if (mismatch) this.childStateNotes.push(stateDroppedNote(child.constructor, mismatch));
    return mismatch;
  }

  /** Notes collected by the render that just ran (renders are synchronous). */
  private takeChildStateNotes(): string[] {
    return this.childStateNotes.splice(0);
  }

  /**
   * Hot swap: re-points routes from each old class to its new class, then
   * replaces every live instance of an old class with a new instance (same
   * id, props, token and store scope; state carried over if it still fits)
   * and sends the client a diff. Runs on each component's queue.
   */
  private async swapComponentClasses(pairs: Map<unknown, ComponentClass>): Promise<DevSwapResult> {
    for (const [route, cls] of this.components) {
      const next = pairs.get(cls);
      if (!next) continue;
      this.components.set(route, next);
      this.introspector?.routeRegistered(
        route,
        next.name,
        this.introspector.listRoutes().find(r => r.path === route)?.title
      );
    }
    const result: DevSwapResult = { components: 0, fresh: [], errors: [] };
    const targets = [...this.activeComponents].filter(([, c]) => pairs.has(c.constructor));
    await Promise.all(
      targets.map(([componentId, component]) =>
        this.enqueueComponentTask(componentId, 'hot swap', async () => {
          try {
            const notes = await this.hotSwapComponent(
              componentId,
              component,
              pairs.get(component.constructor)!
            );
            if (!notes) return;
            result.components++;
            result.fresh.push(...notes);
          } catch (e) {
            result.errors.push(e);
          }
        })
      )
    );
    return result;
  }

  /**
   * Replaces one live component with an instance of `NextClass`. Returns notes
   * about dropped state (none if all of it was kept), or null if the component
   * was gone. Throws, leaving the old instance in place, if the new class
   * cannot mount or render even with fresh state.
   */
  private async hotSwapComponent(
    componentId: string,
    old: AnyLiveView,
    NextClass: ComponentClass
  ): Promise<string[] | null> {
    if (this.activeComponents.get(componentId) !== old || !old.isMounted()) return null;
    const token = old._getJoinToken();
    const identity: ComponentIdentity = {
      componentId,
      props: { ...old.getProps() },
      token,
      keys: old._getStoreScope()
    };
    const route = token === undefined ? undefined : this.recoveringRoute(token);
    const oldTrace = this.recorder?.get(componentId);

    let mounted: MountedComponent;
    try {
      mounted = await this.mountSwapped(NextClass, route, identity, old);
    } catch (e) {
      try {
        if (!(e instanceof RestoredStateError)) throw e;
        mounted = await this.mountSwapped(NextClass, route, identity, undefined);
        mounted.notes.push(stateDroppedNote(NextClass, e.message));
      } catch (failure) {
        this.recorder?.resume(componentId, oldTrace); // the old instance stays
        throw failure;
      }
    }
    const { component: next, html, notes } = mounted;

    // Destroyed while the new instance was mounting
    if (this.activeComponents.get(componentId) !== old) {
      await next._unmount().catch(() => {});
      await this.recorder?.finish(componentId);
      return null;
    }
    oldTrace?.mark('replaced by a hot swap');
    void oldTrace?.flush();

    const connectionId = this.componentConnection.get(componentId);
    const oldHtml = this.getCachedHtml(componentId);
    this.activeComponents.set(componentId, next);
    this.setCachedHtml(componentId, html);
    this.introspector?.componentMounted(
      componentId,
      NextClass.name,
      route,
      identity.props,
      0,
      'hot swap'
    );
    // Before the old instance lets go, so a presence key never goes offline
    if (old._isJoined()) next._markJoined();
    // No browser joined right now: its page shows the old code's HTML, so its
    // next join must replace the root instead of diffing against the new HTML
    if (connectionId === undefined) this.everJoined.add(componentId);

    const message =
      oldHtml === undefined
        ? encodePatchFrame(componentId, [['e', '', html]])
        : await this.buildPatchMessage(componentId, oldHtml, html);
    this.introspector?.record(
      { componentId, kind: 'render', source: 'hot swap' },
      { frame: message }
    );
    if (message && connectionId !== undefined) this.send(connectionId, message);
    this.sendDevNotes(connectionId, notes);
    void this.persistState(next);

    try {
      await old._unmount();
    } catch (e) {
      // Already reported (LTS0007) by the component
      this.introspector?.recordError(componentId, 'unmount() of the replaced instance', e);
    } finally {
      old._disposeResources();
    }
    return notes;
  }

  /**
   * Mounts and renders the new instance of a hot swap, always with a real
   * render. State comes from `old`; if it does not fit, throws a
   * RestoredStateError. Without `old`, the instance keeps its fresh state.
   */
  private async mountSwapped(
    NextClass: ComponentClass,
    route: string | undefined,
    identity: ComponentIdentity,
    old: AnyLiveView | undefined
  ): Promise<MountedComponent> {
    const snapshot = (): string | undefined => {
      try {
        return old?._snapshotState();
      } catch {
        return undefined; // not serializable: fresh state
      }
    };
    const saved = snapshot();
    const next = this.createInstance(NextClass, identity);
    const trace = this.startTrace(next, route);
    const seq = trace?.begin({
      t: 'mount',
      props: identity.props,
      ...(saved === undefined ? {} : { restore: saved })
    });
    try {
      await next._mount();
      // Again: timers and messages may have changed the old state meanwhile
      const state = snapshot();
      if (state !== undefined) {
        const mismatch = next._savedStateMismatch(JSON.parse(state));
        if (mismatch) throw new RestoredStateError(mismatch);
      }
      let html: string;
      try {
        if (state !== undefined) next._restoreState(state);
        html = next._render();
      } catch (e) {
        if (state === undefined) throw e;
        throw new RestoredStateError(`render failed: ${errorMessage(e)}`);
      }
      trace?.end();
      trace?.check(seq!, html);
      return { component: next, html, notes: this.takeChildStateNotes() };
    } catch (e) {
      this.takeChildStateNotes();
      await next._unmount().catch(() => {});
      trace?.end();
      trace?.error(seq!, e);
      if (trace) await this.recorder!.finish(identity.componentId);
      throw e;
    }
  }

  // ===== Dev tools =====

  /**
   * The dev introspection API (what the MCP endpoint and the DevTools panel
   * read), or undefined when dev tools are off (always in production).
   */
  getDevtools(): DevtoolsApi | undefined {
    return this.devApi;
  }

  /** `devtools` option + NODE_ENV + LIVETS_DEVTOOLS -> resolved options, or undefined (off). */
  private static resolveDevtools(
    option: boolean | DevtoolsOptions | undefined
  ): DevtoolsOptions | undefined {
    const production = process.env.NODE_ENV === 'production';
    if (production) {
      if (option) {
        console.warn('⚠️  LiveTS: `devtools` is ignored when NODE_ENV=production.');
      }
      return undefined;
    }
    if (option === false) return undefined;
    if (option === undefined) {
      const env = process.env.LIVETS_DEVTOOLS;
      if (env === '0' || env === 'false') return undefined;
      return {};
    }
    return option === true ? {} : option;
  }

  private static coreVersion(): string {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return String(require('../package.json').version);
    } catch {
      return '0.0.0';
    }
  }

  /**
   * dispatch_event: runs an event like a browser event. If a browser joined
   * the component it gets the patches; otherwise the next join replaces the
   * whole root, since the page's server-rendered HTML is now stale.
   */
  private devDispatch(
    componentId: string,
    eventName: string,
    payload: EventPayload
  ): Promise<void> {
    const connectionId = this.componentConnection.get(componentId);
    if (connectionId !== undefined) {
      return this.queueClientEvent(
        connectionId,
        componentId,
        eventName,
        payload,
        undefined,
        'devtools'
      );
    }
    this.everJoined.add(componentId);
    return this.enqueueComponentTask(componentId, `event '${eventName}'`, () =>
      this.withHookPushBuffer(componentId, async () => {
        await this.runClientEvent(
          undefined,
          componentId,
          eventName,
          payload,
          undefined,
          'devtools'
        );
      })
    );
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
        c.req.param('name') ?? '',
        this.clientIpOf(c)
      )
    );

    // Session traces (dev): GET /livets/trace/:componentId with the join token
    if (this.recorder?.options.http) {
      this.app.get(LiveTSServer.TRACE_PATH + '/:componentId', async c => {
        const componentId = c.req.param('componentId') ?? '';
        const token = c.req.header('x-livets-token') ?? c.req.query('token');
        if (!this.isValidComponentToken(componentId, token)) {
          return c.json({ error: 'Forbidden' }, 403);
        }
        const text = await this.exportTrace(componentId);
        if (text === undefined) return c.json({ error: 'No trace for this component' }, 404);
        c.header('Cache-Control', 'no-store');
        c.header('Content-Disposition', `attachment; filename="${componentId}.jsonl"`);
        return c.body(text, 200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      });
    }

    // LiveTS connector script - serve the built client
    this.app.get('/livets/connector.js', c => {
      c.header('Content-Type', 'application/javascript');
      try {
        return c.text(this.generateConnectorScript());
      } catch (error) {
        // Shown in the browser console of the page that loads the script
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
    const limit = this.connectionLimit;
    const boundPort = this.rustBroker.listen(this.host, this.wsPort, {
      path: LiveTSServer.WS_PATH,
      allowedOrigins: this.getBrokerAllowedOrigins(),
      rateLimit: limit
        ? {
            perSecond: limit.perSecond,
            burst: limit.burst,
            closeAfter: limit.closeAfter,
            floodWindowMs: limit.floodWindowMs
          }
        : undefined
    });
    this.wsPort = boundPort;
    logStartup(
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
      const evt = evtJson && evtJson.trim() !== '' ? JSON.parse(evtJson) : null;
      if (!evt || typeof evt !== 'object' || !evt.type) {
        this.reporter.report({
          code: 'LTS0209',
          message: `Ignoring a broker event without a type: ${String(evtJson).slice(0, 200)}`
        });
        return;
      }

      switch (evt.type) {
        case 'Connected':
          this.handleConnectionOpened(
            evt.connection_id as string,
            evt.remote_addr as string | undefined,
            evt.forwarded_for as string | undefined
          );
          break;
        case 'Message':
          await this.handleClientFrame(evt.connection_id as string, evt.data as string);
          break;
        case 'RateLimited':
          // Frames the broker dropped (reported at most once a second per connection)
          if (this.metrics) {
            if (evt.dropped > 0) {
              this.metrics({
                type: 'rate_limit',
                scope: 'connection',
                action: 'dropped',
                count: Number(evt.dropped)
              });
            }
            if (evt.closed) {
              this.metrics({ type: 'rate_limit', scope: 'connection', action: 'closed', count: 1 });
            }
          }
          break;
        case 'Closed':
          // Unbind (and later reap) components joined on this connection
          this.handleConnectionClosed(evt.connection_id as string);
          break;
      }
    } catch (e) {
      this.reporter.report({
        code: 'LTS0210',
        message: `Error in the WebSocket event handler: ${errorMessage(e)}`,
        error: e
      });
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
      this.reporter.report({
        code: 'LTS0208',
        message: `Dropping a malformed client frame from connection ${connectionId}: ${errorMessage(e)} (frame: ${String(raw).slice(0, 200)})`
      });
      this.emitError('invalid_frame');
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
            },
            // Keyboard events: key and modifier state, as on a DOM KeyboardEvent
            ...frame.meta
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
    connectionId: string | undefined,
    componentId: string,
    eventName: string,
    payload: EventPayload,
    ref: number | undefined,
    source = 'client',
    timing?: EventTiming
  ): Promise<boolean> {
    // Re-check: the component may have been destroyed/unbound while queued
    if (this.componentConnection.get(componentId) !== connectionId) {
      if (timing) timing.outcome = 'rejected';
      return false;
    }
    const component = this.activeComponents.get(componentId);
    if (!component) {
      if (timing) timing.outcome = 'rejected';
      return false;
    }

    const dev = this.introspector;
    if (isUnhandledEvent(component, eventName)) {
      this.reportNotAllowedEvent(connectionId, component, eventName);
      dev?.record({
        componentId,
        kind: 'error',
        name: String(eventName).slice(0, 128),
        source,
        payload,
        error: `Rejected event '${String(eventName).slice(0, 128)}': ${component.constructor.name} has no such event handler`,
        message: `Valid handlers: ${component._listEventHandlers().join(', ') || '(none)'}. Declare one with @Event(), a static \`events\` list or this.on().`
      });
      return false;
    }

    const oldHtml = this.getCachedHtml(componentId);

    // Only events that reach a handler are inputs worth replaying
    const trace = this.recorder?.get(componentId);
    const seq =
      trace && component.canHandleEvent(eventName)
        ? trace.begin({ t: 'event', name: eventName, payload })
        : undefined;

    let newHtml: string | undefined;
    const t0 = dev ? performance.now() : 0;
    let t1 = 0;
    // Metrics: one clock read per phase (on hosts without a TSC clock source
    // each read costs over a microsecond)
    let mt = timing ? timing.taskStart : 0;
    // setState inside the handler is covered by this render; no extra push
    this.componentsInEvent.add(componentId);
    let phase: DevErrorKind = 'handler';
    try {
      await Promise.resolve(component.handleEvent(eventName, payload));
      if (dev) t1 = performance.now();
      if (timing) {
        const n = now();
        timing.handlerMs = n - mt;
        mt = n;
      }
      phase = 'render';
      // Nothing changed since the last render: skip render, diff and persist
      if (oldHtml === undefined || component._needsRender()) {
        newHtml = component._render();
      }
      if (timing) {
        const n = now();
        timing.renderMs = n - mt;
        mt = n;
      }
    } catch (e) {
      this.traceFailed(seq === undefined ? undefined : trace, seq, e);
      component._takeNavigation(); // a failed handler does not navigate
      this.reportComponentError(connectionId, component, phase, e, eventName);
      if (timing) {
        timing.outcome = 'error';
        this.emitError(
          phase === 'handler' ? 'handler_error' : 'render_error',
          timing.component,
          this.eventLabel(componentId, eventName),
          e
        );
      }
      dev?.recordError(
        componentId,
        t1 ? `render() after '${eventName}'` : `event '${eventName}'`,
        e,
        {
          source,
          payload: dev.safe(payload),
          handlerMs: t1 ? t1 - t0 : performance.now() - t0
        }
      );
      return false;
    } finally {
      this.componentsInEvent.delete(componentId);
    }
    const rendered = newHtml !== undefined;
    if (seq !== undefined) {
      trace!.end();
      trace!.check(seq, (newHtml ?? oldHtml)!);
    }

    const t2 = dev ? performance.now() : 0;
    let message: string | null = null;
    if (newHtml !== undefined) {
      this.setCachedHtml(componentId, newHtml);
      message =
        oldHtml === undefined
          ? encodePatchFrame(componentId, [['e', '', newHtml]])
          : await this.buildPatchMessage(componentId, oldHtml, newHtml);
    }
    if (timing) {
      timing.end = now();
      timing.diffMs = timing.end - mt;
      timing.patchBytes = message ? Buffer.byteLength(message) : 0;
      // A skipped render (nothing changed) emits no render metric
      if (rendered) {
        this.emitRender(
          timing.component,
          'event',
          timing.renderMs,
          timing.diffMs,
          timing.patchBytes
        );
      }
    }
    if (dev) {
      dev.record(
        {
          componentId,
          kind: 'event',
          name: eventName,
          source,
          handlerMs: t1 - t0,
          renderMs: t2 - t1,
          diffMs: performance.now() - t2
        },
        { payload, frame: message }
      );
      // Rejected (undeclared) event names change nothing, so only check then
      if (message === null && !component.canHandleEvent(eventName)) {
        dev.record({
          componentId,
          kind: 'error',
          name: String(eventName).slice(0, 128),
          source,
          payload,
          error: `Rejected event '${String(eventName).slice(0, 128)}': ${component.constructor.name} has no such event handler`,
          message: `Valid handlers: ${component._listEventHandlers().join(', ') || '(none)'}. Declare one with @Event(), a static \`events\` list or this.on().`
        });
      }
    }
    let acked = false;
    if (message && connectionId !== undefined) {
      this.send(connectionId, ref === undefined ? message : withPatchRef(message, ref));
      acked = ref !== undefined;
    }
    if (rendered) await this.persistState(component);
    // Ack before a navigation, so the client clears its loading state first
    if (!acked && ref !== undefined && connectionId !== undefined) {
      this.sendAck(connectionId, componentId, ref);
      acked = true;
    }
    this.flushNavigation(connectionId, component);
    return acked;
  }

  // ----- File uploads (see uploads.ts) -----

  static readonly UPLOAD_PATH = '/livets/upload';
  static readonly TRACE_PATH = '/livets/trace';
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
    name: string,
    clientIp?: string
  ): Promise<Response> {
    const m = this.metrics;
    if (!m) return this.receiveUploadRequest(request, componentId, name, clientIp);
    const t0 = now();
    const stats = { bytes: 0 };
    const response = await this.receiveUploadRequest(request, componentId, name, clientIp, stats);
    m({
      type: 'upload',
      component: this.componentLabel(componentId),
      status: response.status,
      durationMs: now() - t0,
      bytes: stats.bytes
    });
    return response;
  }

  private async receiveUploadRequest(
    request: Request,
    componentId: string,
    name: string,
    clientIp: string | undefined,
    stats?: { bytes: number }
  ): Promise<Response> {
    if (this.uploadLimit && clientIp) {
      const decision = await this.consumeLimit(`u:${clientIp}`, this.uploadLimit);
      if (!decision.allowed) {
        this.emitRateLimit('upload', 'dropped');
        return uploadResponse(
          429,
          { error: 'Too many uploads, try again later', retryAfterMs: decision.retryAfterMs },
          { 'Retry-After': String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))) }
        );
      }
    }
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
      component._report({
        code: 'LTS0405',
        message: `Receiving upload '${name}' for ${componentName(component)} failed: ${errorMessage(e)}`,
        event: name,
        error: e
      });
      this.emitError('upload_error', this.componentLabel(componentId), undefined, e);
      return uploadResponse(500, { error: 'Upload failed' });
    }
    if (stats) stats.bytes = files.reduce((sum, f) => sum + f.size, 0);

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
          const oldHtml = this.getCachedHtml(componentId);
          const trace = this.recorder?.get(componentId);
          const seq = trace?.begin({
            t: 'upload',
            name,
            files: files.map(f => ({ name: f.name, size: f.size, type: f.type }))
          });
          let newHtml: string | undefined;
          let renderMs = 0;
          const dev = this.introspector;
          const t0 = dev ? performance.now() : 0;
          let t1 = 0;
          this.componentsInEvent.add(componentId);
          try {
            await Promise.resolve(
              runInComponentScope(component, 'upload', name, () =>
                component._handleUpload(name, files)
              )
            );
            if (dev) t1 = performance.now();
            // Nothing changed since the last render: skip render, diff and persist
            if (oldHtml === undefined || component._needsRender()) {
              const t = this.metrics ? now() : 0;
              newHtml = component._render();
              if (this.metrics) renderMs = now() - t;
            }
          } catch (e) {
            this.traceFailed(trace, seq, e);
            component._takeNavigation(); // a failed handler does not navigate
            throw e;
          } finally {
            this.componentsInEvent.delete(componentId);
          }
          const rendered = newHtml !== undefined;
          trace?.end();
          trace?.check(seq!, (newHtml ?? oldHtml)!);
          const t2 = dev ? performance.now() : 0;
          let message: string | null = null;
          if (newHtml !== undefined) {
            this.setCachedHtml(componentId, newHtml);
            const t = this.metrics ? now() : 0;
            message =
              oldHtml === undefined
                ? encodePatchFrame(componentId, [['e', '', newHtml]])
                : await this.buildPatchMessage(componentId, oldHtml, newHtml);
            if (this.metrics) {
              this.emitRender(
                componentName(component),
                'upload',
                renderMs,
                now() - t,
                message ? Buffer.byteLength(message) : 0
              );
            }
          }
          dev?.record(
            {
              componentId,
              kind: 'upload',
              name,
              payload: files.map(f => ({ name: f.name, size: f.size, type: f.type })),
              handlerMs: t1 - t0,
              renderMs: t2 - t1,
              diffMs: performance.now() - t2
            },
            { frame: message }
          );
          if (message) this.send(connectionId, message);
          if (rendered) await this.persistState(component);
          this.flushNavigation(connectionId, component);
        });
      },
      e => {
        const connectionId = this.componentConnection.get(componentId);
        if (connectionId !== undefined && this.activeComponents.get(componentId) === component) {
          this.reportComponentError(connectionId, component, 'upload', e, name);
        } else {
          component._report({
            code: 'LTS0006',
            message: `Error in ${componentName(component)} upload handler for '${name}': ${errorMessage(e)}`,
            event: name,
            error: e
          });
        }
        this.introspector?.recordError(componentId, `upload '${name}'`, e);
        this.emitError('upload_error', componentName(component), undefined, e);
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
      this.reporter.report({
        code: 'LTS0406',
        message: `Failed to remove the upload temp dir ${dir}: ${errorMessage(e)}`,
        ...this.componentFields(componentId),
        error: e
      })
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

  // ----- Store scopes -----

  /**
   * Session and user scope keys for a page request. The session id comes
   * from the `livets_sid` cookie, or is minted (and set as a cookie only if
   * the component uses a session store). Keys are HMACs of the ids.
   */
  private async resolveStoreScope(
    c: Context
  ): Promise<{ keys: StoreScopeKeys; newSessionId?: string }> {
    const cookie = getCookie(c, SESSION_COOKIE);
    const sessionId = isSessionId(cookie) ? cookie : newSessionId();
    const keys: StoreScopeKeys = { session: deriveScopeKey(this.secret, 'session', sessionId) };
    if (this.resolveUser) {
      const user = await this.resolveUser(c);
      if (user !== undefined && user !== null && String(user) !== '') {
        keys.user = deriveScopeKey(this.secret, 'user', String(user));
      }
    }
    return { keys, newSessionId: sessionId === cookie ? undefined : sessionId };
  }

  private setSessionCookie(c: Context, sessionId: string): void {
    const forwarded = c.req.header('x-forwarded-proto');
    const https =
      (forwarded ?? '').split(',')[0]!.trim() === 'https' ||
      new URL(c.req.url).protocol === 'https:';
    setCookie(c, SESSION_COOKIE, sessionId, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: https
    });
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
  private flushNavigation(connectionId: string | undefined, component: AnyLiveView): void {
    const nav = component._takeNavigation();
    if (!nav) return;
    this.introspector?.record({
      componentId: component.getComponentId(),
      kind: 'navigate',
      name: nav.to,
      source: nav.kind,
      message: connectionId === undefined ? 'not sent: no browser joined' : undefined
    });
    if (connectionId !== undefined) this.send(connectionId, encodeNavigateFrame(nav));
  }

  // ===== Server-initiated updates: rendering outside client events =====

  /**
   * Called by LiveView#setState / forceRender / navigate. Outside a client
   * event, on a joined component, schedules one render on the component's
   * queue. Every request until that render starts is coalesced into it: by
   * default all requests made in the same event-loop turn (the render is
   * scheduled with setImmediate), or with `renderBatchMs` > 0 all requests
   * within that many milliseconds of the first.
   */
  private requestRender(componentId: string): void {
    if (this.componentsInEvent.has(componentId)) return;
    if (!this.activeComponents.has(componentId)) return;
    // Not joined (yet, or during the reconnect grace period): the join syncs it
    if (!this.componentConnection.has(componentId)) return;
    if (this.pendingRenders.has(componentId)) return;
    this.pendingRenders.add(componentId);
    const run = () => {
      void this.enqueueComponentTask(componentId, 'server render', () =>
        this.runServerRender(componentId)
      );
    };
    if (this.renderBatchMs > 0) {
      setTimeout(run, this.renderBatchMs);
    } else {
      setImmediate(run);
    }
  }

  /**
   * Renders a component and pushes the diff to its connection, if any. The
   * render is skipped if nothing changed since the last one (e.g. a client
   * event already rendered these changes while this render was pending).
   */
  private async runServerRender(componentId: string): Promise<void> {
    if (!this.pendingRenders.delete(componentId)) return; // destroyed meanwhile
    const pushes = this.pendingRenderPushes.get(componentId);
    this.pendingRenderPushes.delete(componentId);
    const connectionId = this.componentConnection.get(componentId);
    const component = this.activeComponents.get(componentId);
    // Disconnected or destroyed meanwhile: skip; a rejoin re-syncs the client
    if (connectionId === undefined || !component || !component.isMounted()) return;
    try {
      if (component._needsRender()) {
        await this.renderAndPush(
          connectionId,
          componentId,
          component,
          'server (setState outside an event)',
          'server'
        );
      }
    } catch (e) {
      component._takeNavigation();
      this.reportComponentError(connectionId, component, 'render', e);
      return;
    }
    // Hook pushes made while this render was pending go right after its patch
    if (pushes) {
      for (const push of pushes) {
        if (push.connectionId === connectionId) this.send(connectionId, push.frame);
      }
    }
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
    try {
      if (!reconnect) {
        await this.renderAndPush(connectionId, componentId, component, 'join sync', 'join');
        return;
      }
      const t0 = this.introspector || this.metrics ? performance.now() : 0;
      const html = component._render();
      if (this.metrics) {
        this.emitRender(componentName(component), 'reconnect', performance.now() - t0, 0, 0);
      }
      this.setCachedHtml(componentId, html);
      const frame = encodePatchFrame(componentId, [['e', '', html]]);
      this.introspector?.record(
        {
          componentId,
          kind: 'render',
          source: 'reconnect (root replace)',
          renderMs: performance.now() - t0
        },
        { frame }
      );
      this.send(connectionId, frame);
    } catch (e) {
      this.reportComponentError(connectionId, component, 'render', e);
    }
  }

  // ----- Error reporting (server log; browser overlay in dev) -----

  /**
   * Logs a handler/render/upload error (coded, with the component class), and
   * in dev mode also sends it to the browser. In production the client gets
   * nothing beyond the usual ack: no message, no stack.
   */
  private reportComponentError(
    connectionId: string | undefined,
    component: LiveView,
    kind: DevErrorKind,
    error: unknown,
    event?: string
  ): void {
    const name = componentName(component);
    const record = this.reportFor(component, {
      code: COMPONENT_ERROR_CODES[kind],
      message: `Error in ${name} ${describeFailure(kind, event)}: ${errorMessage(error)}`,
      event,
      error
    });
    this.sendDevError(connectionId, kind, record);
  }

  /** A `ts-on:` event that names no allowlisted handler (a common mistake). */
  private reportNotAllowedEvent(
    connectionId: string | undefined,
    component: LiveView,
    event: string
  ): void {
    const record = this.reportFor(component, component._unknownEventReport(event));
    this.sendDevError(connectionId, 'event-not-allowed', record);
  }

  /** Reports with the component's class and id. */
  private reportFor(component: LiveView, report: ErrorReport): ErrorRecord {
    return this.reporter.report({
      component: componentName(component),
      componentId: component.getComponentId(),
      ...report
    });
  }

  /** Dev only: sends a coded error to the browser overlay. */
  private sendDevError(
    connectionId: string | undefined,
    kind: DevErrorKind,
    record: ErrorRecord
  ): void {
    // No browser to show it to (e.g. an event dispatched by the dev tools)
    if (!this.dev || connectionId === undefined) return;
    this.send(
      connectionId,
      encodeDevErrorFrame({
        kind,
        componentId: record.componentId ?? '',
        component: record.component ?? 'LiveView',
        event: record.event,
        message: record.message,
        stack: record.stack,
        code: record.code,
        title: record.title,
        fix: record.fix,
        docs: record.docs,
        file: record.file,
        options: record.options,
        optionsLabel: record.optionsLabel,
        didYouMean: record.didYouMean
      })
    );
  }

  /**
   * Dev only, after every render: warns about attributes LiveTS ignores
   * (other frameworks' look-alikes, unknown ts-on: types and modifiers,
   * ts-on: handlers that are not allowlisted), once per class and attribute.
   */
  private inspectRender(component: LiveView, html: string): void {
    const overridden = component.handleEvent !== LiveView.prototype.handleEvent;
    let findings;
    try {
      findings = checkTemplate(html, {
        component: componentName(component),
        handlers: overridden ? undefined : component._allowedEventNames()
      });
    } catch {
      return; // a checker bug must never break rendering
    }
    if (findings.length === 0) return;
    const ComponentClass = component.constructor;
    let seen = this.reportedTemplateFindings.get(ComponentClass);
    if (!seen) {
      seen = new Set();
      this.reportedTemplateFindings.set(ComponentClass, seen);
    }
    for (const finding of findings) {
      if (seen.has(finding.key)) continue;
      seen.add(finding.key);
      this.reportFor(component, finding.report);
    }
  }

  private async renderAndPush(
    connectionId: string,
    componentId: string,
    component: AnyLiveView,
    source: string,
    trigger: RenderTrigger
  ): Promise<void> {
    const dev = this.introspector;
    const m = this.metrics;
    const t0 = dev || m ? performance.now() : 0;
    const newHtml = component._render();
    const oldHtml = this.getCachedHtml(componentId);
    this.setCachedHtml(componentId, newHtml);
    const t1 = dev || m ? performance.now() : 0;
    // No cached HTML (evicted): replace the whole root
    const message =
      oldHtml === undefined
        ? encodePatchFrame(componentId, [['e', '', newHtml]])
        : await this.buildPatchMessage(componentId, oldHtml, newHtml);
    if (m) {
      this.emitRender(
        componentName(component),
        trigger,
        t1 - t0,
        performance.now() - t1,
        message ? Buffer.byteLength(message) : 0
      );
    }
    // An unchanged join sync is noise; record it only if it patched something
    if (dev && (source !== 'join sync' || message !== null)) {
      dev.record(
        {
          componentId,
          kind: 'render',
          source,
          renderMs: t1 - t0,
          diffMs: performance.now() - t1
        },
        { frame: message }
      );
    }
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
    if (component) this.introspector?.componentUnmounted(componentId);
    this.activeComponents.delete(componentId);
    this.eventQueues.delete(componentId);
    this.hookPushBuffers.delete(componentId);
    this.pendingRenders.delete(componentId);
    this.pendingRenderPushes.delete(componentId);
    this.componentsInEvent.delete(componentId);
    this.everJoined.delete(componentId);
    this.queueDepths.delete(componentId);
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
      const trace = this.recorder?.get(componentId);
      const seq = component.isMounted() ? trace?.begin({ t: 'unmount' }) : undefined;
      try {
        await component._unmount();
      } catch (e) {
        // unmount() failures were already reported (LTS0007) by the component
        if (!isReported(e)) {
          component._report({
            code: 'LTS0007',
            message: `Error unmounting ${componentName(component)}: ${errorMessage(e)}`,
            error: e
          });
        }
        this.introspector?.recordError(componentId, 'unmount()', e);
        this.traceFailed(trace, seq, e);
      } finally {
        // Belt and braces: _unmount already does this, even when it throws
        component._disposeResources();
        if (seq !== undefined) trace!.end();
        await this.recorder?.finish(componentId);
      }
    }
  }

  // ===== Session recording =====

  /** Starts recording a component that is about to mount (unless sampled out). */
  private startTrace(
    component: AnyLiveView,
    route: string | undefined
  ): ComponentTrace | undefined {
    const trace = this.recorder?.start(component, {
      component: component.constructor.name || 'LiveView',
      route,
      separateFile: this.devReload
    });
    component._setInputTap(trace);
    return trace;
  }

  /** Records a failed step and tells the developer where the reproduction is. */
  private traceFailed(
    trace: ComponentTrace | undefined,
    seq: number | undefined,
    error: unknown
  ): void {
    if (!trace || seq === undefined) return;
    trace.end();
    trace.error(seq, error);
    console.error(
      `LiveTS: session trace of this component: ${trace.path} ` +
        `(replay it with replay() from @magnusbag/livets-testing)`
    );
  }

  /** Path of a component's session trace file, if it was recorded. */
  getTracePath(componentId: string): string | undefined {
    return this.recorder?.pathOf(componentId);
  }

  /**
   * The JSONL session trace of a component (flushed first), or undefined if
   * it was not recorded. Feed it to `replay()` from @magnusbag/livets-testing.
   */
  exportTrace(componentId: string): Promise<string | undefined> {
    return this.recorder ? this.recorder.export(componentId) : Promise.resolve(undefined);
  }

  /** Adds a note to a component's trace (e.g. "user reported the bug here"). */
  markTrace(componentId: string, note: string): boolean {
    const trace = this.recorder?.get(componentId);
    if (!trace) return false;
    trace.mark(String(note).slice(0, 1000));
    return true;
  }

  /** Writes every buffered trace record to disk. */
  async flushTraces(): Promise<void> {
    await this.recorder?.flushAll();
  }

  /**
   * Unbinds all components of a closed connection. They are destroyed after
   * reconnectGraceMs unless a reconnecting client joins them again.
   */
  private handleConnectionClosed(connectionId: string): void {
    this.connectionIps.delete(connectionId);
    this.violations?.forget(connectionId);
    const openedAt = this.connectionOpenedAt.get(connectionId);
    if (openedAt !== undefined) {
      this.connectionOpenedAt.delete(connectionId);
      this.metrics?.({ type: 'connection_close', connectionId, durationMs: now() - openedAt });
    }
    const set = this.connectionComponents.get(connectionId);
    this.connectionComponents.delete(connectionId);
    if (!set) return;
    for (const componentId of set) {
      if (this.componentConnection.get(componentId) !== connectionId) continue;
      this.componentConnection.delete(componentId);
      this.introspector?.record({ componentId, kind: 'leave', source: 'disconnect' });
      if (this.reconnectGraceMs > 0) {
        this.scheduleReap(componentId, this.reconnectGraceMs);
      } else {
        void this.destroyComponent(componentId);
      }
    }
  }

  /** Builds a v2 patch frame, or null if nothing changed. */
  /**
   * Builds a v2 patch frame, or null if nothing changed. Small components are
   * diffed synchronously; at or above `asyncDiffThreshold` characters the diff
   * runs on a libuv worker thread so it does not block the event loop.
   *
   * Ordering: every caller runs inside the component's queue
   * (`enqueueComponentTask`) and awaits this before sending, and the cache
   * already holds `newHtml`, so a component's diffs complete, and their frames
   * are sent, in render order even though different components' diffs run in
   * parallel. A failed diff (sync or async) falls back to a full replace.
   */
  private async buildPatchMessage(
    componentId: string,
    oldHtml: string,
    newHtml: string
  ): Promise<string | null> {
    const onDiffError = (e: unknown) =>
      this.reporter.report({
        code: 'LTS0307',
        message: `The Rust differ failed for component ${componentId}; sending a full replace instead: ${errorMessage(e)}`,
        ...this.componentFields(componentId),
        error: e
      });
    if (this.rustEngine && Math.max(oldHtml.length, newHtml.length) >= this.asyncDiffThreshold) {
      try {
        return await this.rustEngine.renderComponentMessageAsync(componentId, oldHtml, newHtml);
      } catch (e) {
        onDiffError(e);
        return buildPatchFrame(undefined, componentId, oldHtml, newHtml);
      }
    }
    return buildPatchFrame(this.rustEngine, componentId, oldHtml, newHtml, onDiffError);
  }

  private send(connectionId: string, message: string): void {
    try {
      this.rustBroker?.sendToConnection(connectionId, message);
    } catch (e) {
      this.reporter.report({
        code: 'LTS0211',
        message: `Sending a frame to connection ${connectionId} failed: ${errorMessage(e)}`,
        error: e
      });
      this.emitError('send_failed');
    }
  }

  /** Closes a WebSocket connection with a close code (e.g. 1008 for flooding). */
  private closeConnection(connectionId: string, code: number, reason: string): void {
    try {
      (this.rustBroker as any)?.closeConnection?.(connectionId, code, reason);
    } catch (e) {
      console.error('Failed closing connection via broker:', e);
    }
  }

  // ===== Rate limiting =====

  private handleConnectionOpened(
    connectionId: string,
    remoteAddr: string | undefined,
    forwardedFor: string | undefined
  ): void {
    const ip = this.pickClientIp(remoteAddr, forwardedFor);
    if (ip) this.connectionIps.set(connectionId, ip);
    if (this.metrics) {
      this.connectionOpenedAt.set(connectionId, now());
      this.metrics({ type: 'connection_open', connectionId, ip });
    }
  }

  private pickClientIp(
    remoteAddr: string | undefined,
    forwardedFor: string | null | undefined
  ): string | undefined {
    if (this.trustProxy && forwardedFor) {
      const first = forwardedFor.split(',')[0]?.trim();
      if (first) return normalizeIp(first);
    }
    return remoteAddr ? normalizeIp(remoteAddr) : undefined;
  }

  /** Client IP of an HTTP request (node-server's socket, or X-Forwarded-For with trustProxy). */
  private clientIpOf(c: Context): string | undefined {
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
    return this.pickClientIp(env?.incoming?.socket?.remoteAddress, c.req.header('x-forwarded-for'));
  }

  /** Asks the store; a store that throws or rejects lets the call through. */
  private consumeLimit(
    key: string,
    limit: ResolvedRateLimit
  ): RateLimitDecision | Promise<RateLimitDecision> {
    const failOpen = (e: unknown) => {
      console.error('Rate-limit store failed; allowing the request:', e);
      this.emitError('store_error', undefined, undefined, e);
      return ALLOW;
    };
    try {
      const d = this.rateLimitStore.consume(key, limit);
      return isPromise(d) ? d.catch(failOpen) : d;
    } catch (e) {
      return failOpen(e);
    }
  }

  /**
   * Per-handler limit. Returns false when no limit applies (no await needed),
   * else whether the call was refused (refusals are acked by the caller,
   * reported to the client and counted toward closing the connection).
   */
  private checkEventLimit(
    connectionId: string,
    componentId: string,
    eventName: string,
    ref: number | undefined
  ): false | Promise<boolean> {
    const component = this.activeComponents.get(componentId);
    if (!component) return false;
    const own = component._getEventOptions(eventName)?.resolvedRateLimit;
    let rule: ResolvedRateLimit | undefined;
    if (own) rule = own;
    else if (own === undefined && this.eventLimit && component.canHandleEvent(eventName)) {
      rule = this.eventLimit;
    }
    if (!rule) return false;

    const className = component.constructor.name;
    let key: string;
    switch (rule.key) {
      case 'connection':
        key = `e:c:${connectionId}:${componentId}:${eventName}`;
        break;
      case 'ip':
        key = `e:ip:${this.connectionIps.get(connectionId) ?? connectionId}:${className}:${eventName}`;
        break;
      case 'global':
        key = `e:g:${className}:${eventName}`;
        break;
      default:
        key = `e:${componentId}:${eventName}`;
    }
    return Promise.resolve(this.consumeLimit(key, rule)).then(decision => {
      if (decision.allowed) return false;
      this.onLimited(
        connectionId,
        'event',
        {
          scope: 'event',
          componentId,
          event: eventName,
          ref,
          retryAfterMs: decision.retryAfterMs
        },
        className,
        eventName
      );
      return true;
    });
  }

  /** A join or event was refused: tell the client, count it, close floods. */
  private onLimited(
    connectionId: string,
    scope: RateLimitScope,
    notice: RateLimitNotice,
    component?: string,
    event?: string
  ): void {
    if (this.notifyClient) this.send(connectionId, encodeRateLimitFrame(notice));
    this.emitRateLimit(scope, 'dropped', component, event);
    if (this.violations?.hit(connectionId)) {
      console.warn(`Closing connection ${connectionId}: ${RATE_LIMIT_CLOSE_REASON}`);
      this.closeConnection(connectionId, POLICY_VIOLATION, RATE_LIMIT_CLOSE_REASON);
      this.emitRateLimit(scope, 'closed', component, event);
    }
  }

  // ===== Metrics =====

  /** Class name of a live component (a bounded label), or UNKNOWN_EVENT. */
  private componentLabel(componentId: unknown): string {
    if (typeof componentId !== 'string') return UNKNOWN_EVENT;
    return this.activeComponents.get(componentId)?.constructor.name ?? UNKNOWN_EVENT;
  }

  /** The event name if it is a declared handler, else UNKNOWN_EVENT (keeps labels bounded). */
  private eventLabel(componentId: unknown, eventName: unknown): string {
    if (typeof componentId !== 'string' || typeof eventName !== 'string') return UNKNOWN_EVENT;
    const component = this.activeComponents.get(componentId);
    return component?.canHandleEvent(eventName) ? eventName : UNKNOWN_EVENT;
  }

  private newTiming(component: string, start: number, outcome: EventOutcome): EventTiming {
    return {
      component,
      start,
      end: 0,
      taskStart: start,
      queueMs: 0,
      handlerMs: 0,
      renderMs: 0,
      diffMs: 0,
      patchBytes: 0,
      outcome
    };
  }

  private emitEvent(timing: EventTiming, event: string, source: 'dom' | 'hook'): void {
    const m = this.metrics;
    if (!m) return;
    let outcome = timing.outcome;
    if (outcome === 'ok' && event === UNKNOWN_EVENT) {
      outcome = 'rejected';
      this.emitError('unknown_handler', timing.component);
    }
    m({
      type: 'event',
      component: timing.component,
      event,
      source,
      outcome,
      startTime: performance.timeOrigin + timing.start,
      durationMs: (timing.end || now()) - timing.start,
      queueMs: timing.queueMs,
      handlerMs: timing.handlerMs,
      renderMs: timing.renderMs,
      diffMs: timing.diffMs,
      patchBytes: timing.patchBytes
    });
  }

  private emitRender(
    component: string,
    trigger: RenderTrigger,
    renderMs: number,
    diffMs: number,
    patchBytes: number
  ): void {
    this.metrics?.({ type: 'render', component, trigger, renderMs, diffMs, patchBytes });
  }

  private emitError(
    code: MetricsErrorCode,
    component?: string,
    event?: string,
    error?: unknown
  ): void {
    this.metrics?.({ type: 'error', code, component, event, error });
  }

  private emitRateLimit(
    scope: RateLimitScope,
    action: 'dropped' | 'closed',
    component?: string,
    event?: string
  ): void {
    this.metrics?.({ type: 'rate_limit', scope, action, count: 1, component, event });
  }

  private generateConnectorScript(): string {
    try {
      const clientPath = require.resolve('@magnusbag/livets-client/dist/connector.js');
      return readFileSync(clientPath, 'utf-8');
    } catch (error) {
      const record = this.reporter.report({
        code: 'LTS0306',
        message: 'LiveTS could not load @magnusbag/livets-client/dist/connector.js.',
        error
      });
      throw new Error(`[${record.code}] ${record.message} Fix: ${record.fix} Docs: ${record.docs}`);
    }
  }

  // Injects page layout with optional WS URL override when using Rust broker
  private wrapInLayout(html: string, options?: RenderOptions): string {
    // If broker is active, inject a global override for the client to use
    const settings: string[] = [];
    if (this.rustBroker) settings.push(`window.LIVETS_WS_URL = ${this.getBrokerWsUrl()};`);
    // Lets the client show developer notices (e.g. rate limiting) outside production
    if (process.env.NODE_ENV !== 'production') settings.push('window.LIVETS_DEV = true;');
    const inlineScript = settings.length ? `<script>${settings.join(' ')}</script>` : '';
    const devScript = this.devPanel ? devtoolsLoaderScript() : '';
    return renderLayout(html, options, inlineScript + devScript);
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

/** A non-negative number of milliseconds; anything else is 0. */
function nonNegativeMs(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function uploadResponse(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }
  });
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof (value as Promise<T>).then === 'function';
}

/** `::ffff:1.2.3.4` → `1.2.3.4`, so IPv4 clients count the same on dual-stack sockets. */
function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip;
}

/** True if the default allowlist (not an overridden handleEvent) rejects `event`. */
function isUnhandledEvent(component: LiveView, event: string): boolean {
  return (
    component.handleEvent === LiveView.prototype.handleEvent && !component.canHandleEvent(event)
  );
}

const COMPONENT_ERROR_CODES: Record<DevErrorKind, ErrorCode> = {
  handler: 'LTS0002',
  render: 'LTS0003',
  upload: 'LTS0006',
  'event-not-allowed': 'LTS0001'
};

function stateDroppedNote(cls: unknown, why: string): string {
  const name = (typeof cls === 'function' && cls.name) || 'component';
  return `${name} state no longer fits (${why}), mounted fresh`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "handler for event 'x'" etc., for server log lines. */
function describeFailure(kind: DevErrorKind, event?: string): string {
  if (kind === 'handler') return `handler for event '${event}'`;
  if (kind === 'upload') return `upload handler for '${event}'`;
  return event !== undefined ? `render after event '${event}'` : 'render()';
}

function componentName(component: LiveView): string {
  return component.constructor?.name || 'LiveView';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Development-only 500 page for a component that failed its initial render. */
function renderDevErrorPage(component: string, path: string, error: unknown): string {
  const err = error instanceof Error ? error : undefined;
  const detail = err ? (err.stack ?? err.message) : String(error);
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>LiveTS error</title></head>' +
    '<body style="font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#1a1a1a">' +
    `<h1 style="font-size:1.25rem;color:#b00020">${escapeHtml(component || 'Component')} failed to render ${escapeHtml(path)}</h1>` +
    `<pre style="white-space:pre-wrap;background:#f6f6f6;padding:1rem;border-radius:6px">${escapeHtml(detail)}</pre>` +
    '<p style="color:#666">Shown because the LiveTS server runs with <code>dev: true</code>.</p>' +
    '</body></html>'
  );
}
