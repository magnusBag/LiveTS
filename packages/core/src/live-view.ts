/**
 * LiveView base class - The foundation for all LiveTS components
 */

import { randomUUID } from 'crypto';
import { escapeHtml, html, raw, HandlerRef, type Html } from './utils';
import {
  getDecoratedEventMethod,
  getDecoratedEventName,
  getDecoratedEventMethods,
  getDecoratedEventNames,
  getDecoratedPayloadSchema,
  getDecoratedEventOptions,
  resolveEventOptions,
  type EventOptions,
  type ResolvedEventOptions
} from './decorators';
import {
  LiveTSCheckError,
  defaultChecksEnabled,
  describeFirstDifference,
  isStandardSchema,
  previewJson,
  stateSnapshot,
  toCheckIssues,
  type StandardSchemaV1
} from './checks';
import {
  defaultErrorReporter,
  didYouMean,
  LiveTSError,
  type ErrorReport,
  type ErrorReporter
} from './errors';
import { singleRootTagEnd } from './root-shape';
import { stateShapeMismatch } from './dev-state';
import type { PubSubAdapter, PubSubHandler, Unsubscribe } from './pubsub';
import type { Presence, PresenceDiff, PresenceEntry } from './presence';
import {
  createCapabilities,
  currentEffectScope,
  defaultEffectRuntime,
  getMethodEffects,
  getStaticEffects,
  runInEffectScope,
  runInSyncEffectScope,
  validateEffects,
  type EffectCapabilities,
  type EffectPhase,
  type EffectRuntime,
  type EffectScope
} from './effects';
import { installAmbientInterception } from './effects-ambient';
import {
  resolveUploadConfig,
  type UploadConfig,
  type ResolvedUploadConfig,
  type UploadedFile
} from './uploads';
import type {
  LiveViewState,
  EventPayload,
  ComponentProps,
  EventHandler,
  LiveViewMetadata,
  ComponentId
} from './types';
import type { NavigateFrame } from './protocol';
import type { StoreDefinition, StoreHandle, StoreHub, StoreLease, StoreScopeKeys } from './store';
import { EventContext, runInComponentScope, type InputTap } from './event-context';

/**
 * Names that can never be invoked as client events, regardless of how they are
 * declared. Anything defined on LiveView.prototype (and Object.prototype) is
 * rejected as well, see isAllowedEventName().
 */
const RESERVED_EVENT_NAMES = new Set([
  'constructor',
  'mount',
  'render',
  'updated',
  'unmount',
  'handleUpload',
  'onPresenceDiff'
]);

const MAX_EVENT_NAME_LENGTH = 128;
/** Upper bound for a child-scoped event name (`@path/to/child:event`). */
const MAX_SCOPED_EVENT_LENGTH = 1024;

/** Marks a persisted snapshot that also holds children's state. */
const TREE_MARKER = '$livetsTree';

/**
 * `ts-on:<type>[.modifiers]="value"` in rendered markup (either quote style).
 * Used to scope a child's event handlers to that child.
 */
const EVENT_ATTR_VALUE = /(\sts-on:[a-z]+(?:\.[a-z]+)*\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

/** The opening tag of a render's root element, after optional whitespace. */
const ROOT_TAG = /^(\s*)<(\w+)([^>]*)>/;

let slotNonceCounter = 0;

/** Identity of a stateful child among its parent's children (see LiveView#child). */
export interface ChildKey {
  /** Unique among the direct children of one parent; reused across renders. */
  id: string | number;
}

/**
 * What a slot can hold: an `html` fragment (inserted as-is) or a plain value
 * (escaped, like any `html` interpolation). `null`/`undefined`/`false` = empty.
 */
export type SlotContent = Html | string | number | null | undefined | false;

/** Slot contents passed to `this.child(...)`, keyed by slot name. */
export type Slots<S extends string = 'default'> = Partial<Record<S, SlotContent>>;

/** A LiveComponent subclass, as passed to `this.child(...)`. */
export type LiveComponentClass<P extends object, S extends string> = new (
  props: P & ChildKey
) => LiveComponent<P, S>;

interface ChildEntry {
  Component: LiveComponentClass<any, any>;
  instance: LiveComponent<any, any>;
}

/**
 * Attributes of the container that wraps a render which is not exactly one
 * element. `display:contents` keeps the wrapper out of layout.
 */
export const ROOT_WRAPPER_ATTRS = 'data-livets-root style="display:contents"';

/**
 * What a component needs from the server that renders it (internal; set by
 * LiveTSServer before mount). Lets state changes made outside a client event
 * (timers, pub/sub, async callbacks) re-render and push patches.
 */
export interface LiveViewHost {
  /** Schedules a re-render + patch push for a component (batched, queued). */
  requestRender(componentId: string): void;
  readonly pubsub: PubSubAdapter;
  /**
   * Clock behind LiveView#setTimeout / #setInterval. Defaults to the global
   * timers; @magnusbag/livets-testing passes a fake one.
   */
  readonly clock?: LiveViewClock;
  /** Declared-effects configuration (see effects.ts). Defaults to enforce mode. */
  readonly effects?: EffectRuntime;
  /** Where the component reports coded errors (server log, JSONL log in dev). */
  readonly reporter?: ErrorReporter;
  /** Dev-only: inspects each render (look-alike attribute warnings). */
  inspectRender?(component: LiveView, html: string): void;
  /** Dev tools only: errors caught in timers, pub/sub handlers and `updated()`. */
  reportError?(componentId: string, what: string, error: unknown): void;
  /**
   * Dev reload only: why a child's saved state does not fit its fresh state
   * any more (it is then not restored), or null if it does.
   */
  savedStateMismatch?(child: LiveView, saved: unknown): string | null;
  readonly stores: StoreHub;
  readonly presence: Presence;
}

/** Options for a managed timer or subscription callback. */
export interface EffectCallbackOptions {
  /** Effects the callback may use, on top of the component's `static effects`. */
  effects?: readonly string[];
}

interface PresenceTrack {
  key: string;
  meta: object;
  /** Set once applied to the tracker (from the first join on). */
  ref?: string;
}

/** Opaque handle returned by LiveView#setTimeout / LiveView#setInterval. */
export type TimerHandle = ReturnType<typeof setTimeout>;

/** Timer functions used by a component's managed timers (see LiveViewHost.clock). */
export interface LiveViewClock {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  setInterval(fn: () => void, ms: number): TimerHandle;
  /** Cancels a handle from either function. */
  clear(handle: TimerHandle): void;
}

const GLOBAL_CLOCK: LiveViewClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clear: handle => {
    clearTimeout(handle);
    clearInterval(handle);
  }
};

/** Public members of LiveView itself, which are never event handlers. */
export type LiveViewMember = keyof LiveView<any, any>;

/**
 * Base class of every LiveTS component.
 *
 * ```ts
 * interface State { count: number }
 *
 * class Counter extends LiveView<State> {
 *   mount() { this.setState({ count: 0 }); }
 *   render() {
 *     return html`<button ts-on:click=${this.handler('increment')}>${this.state.count}</button>`;
 *   }
 *   @Event() increment() { this.setState({ count: this.state.count + 1 }); }
 * }
 * ```
 *
 * @typeParam State shape of `this.state`; `setState` accepts a `Partial<State>`.
 * @typeParam Props shape of `this.props` (from the page's query string, so
 *   string values that may be missing).
 */
export abstract class LiveView<
  State extends object = LiveViewState,
  Props extends object = ComponentProps
> {
  /** Set it in `mount()` with `setState`, or initialise it in the class body. */
  protected state: State = {} as State;
  protected readonly componentId: ComponentId;
  protected props: Props;
  protected metadata: LiveViewMetadata;
  protected eventHandlers: Map<string, EventHandler> = new Map();
  private eventHandlerOptions: Map<string, ResolvedEventOptions> = new Map();
  private joinToken?: string;
  private hookPushSink?: (name: string, payload: unknown) => void;
  private pendingNavigation?: NavigateFrame;
  // ----- Server-initiated updates (timers, pub/sub) -----
  private _host?: LiveViewHost;
  private _timers: Set<TimerHandle> = new Set();
  private _subscriptions: Set<Promise<Unsubscribe | undefined>> = new Set();
  private _disposed = false;
  // ----- Presence -----
  private _presenceTracks: Map<string, PresenceTrack> = new Map();
  private _presenceWatches: Map<string, () => void> = new Map();
  private _joined = false;
  private uploadConfigs: Map<string, ResolvedUploadConfig> = new Map();
  // ----- Render skipping (see _needsRender) -----
  // Shallow copy of `state` as of the last render; undefined before the first.
  private _renderedState?: LiveViewState;
  // setState passed an object/array/function since the last render: it may
  // have been mutated in place, so it counts as a change even if it is the
  // same reference.
  private _touchedObject = false;
  // forceRender() was called since the last render.
  private _forceRender = false;

  /**
   * Set `static alwaysRender = true` on a component whose `render()` reads
   * something other than `this.state` and `this.props` (a module variable, the
   * clock, a cache) to turn off render skipping: every event, timer and
   * pub/sub update then re-renders and diffs, as before. For one-off cases
   * call `this.forceRender()` instead.
   */
  static alwaysRender?: boolean;
  // ----- Composition (stateful children, see child()) -----
  // encoded child id -> child, kept across renders
  private _children: Map<string, ChildEntry> = new Map();
  // ids rendered by the render() currently running; undefined outside render()
  private _seenChildren?: Set<string>;
  // ids rendered by the last completed render() call (checks render twice)
  private _lastSeenChildren?: Set<string>;
  // path of this component from the root ('' for a root LiveView)
  private _childPath = '';
  // children's snapshots restored with a persisted root, applied on creation
  private _pendingChildSnapshots?: Record<string, unknown>;
  // ----- Shared stores -----
  private _storeScope: StoreScopeKeys = {};
  private _stores: Map<StoreDefinition<any, any>, StoreLease> = new Map();
  private _usedSessionStore = false;
  // ----- Session recording / replay -----
  private _inputTap?: InputTap;
  private _ctx?: EventContext;
  /** Managed timers created so far (their index in traces). */
  private _timerCount = 0;
  private _fx?: EffectCapabilities;
  /** Effect scopes by phase/label/extra effects; immutable, so reused per event. */
  private _scopes?: Map<string, EffectScope>;
  // ----- Development checks (see checks.ts, docs/design/state-machines.md) -----
  private _checks = defaultChecksEnabled();
  private _rendering = false;
  /** State object last checked against stateSchema/invariants (setState makes a new one). */
  private _checkedState?: object;

  constructor(props: Props = {} as Props) {
    // Component IDs are always server-generated; never derived from props/query.
    this.componentId = randomUUID();
    this.props = props;
    this.metadata = {
      componentId: this.componentId,
      mounted: false
    };
  }

  // ===== Abstract Methods (must be implemented by subclasses) =====

  /**
   * Called when the component is first mounted
   * Use this to initialize state
   */
  abstract mount(): void | Promise<void>;

  /**
   * Renders the component to an HTML string
   * This method is called whenever the component needs to re-render
   */
  abstract render(): string;

  // ===== Optional Lifecycle Methods =====

  /**
   * Called after the component state has been updated
   * Use this for side effects after state changes
   */
  updated?(): void | Promise<void>;

  /**
   * Called when the component is being unmounted
   * Use this to clean up timers and other resources
   */
  unmount?(): void | Promise<void>;

  // ===== State Management =====

  /**
   * Updates the component state. During a client event the server re-renders
   * once the handler returns. Outside an event (timers, pub/sub, async
   * callbacks) on a joined component, the server re-renders and pushes the
   * patches; several calls in a row are batched into one render.
   *
   * If nothing changed since the last render (every value is `Object.is`
   * equal to the value rendered last), the render and diff are skipped.
   * Objects, arrays and functions passed to setState always count as a
   * change, even when it is the same reference, because they may have been
   * mutated in place. See `forceRender()` and `static alwaysRender`.
   */
  protected setState(updates: Partial<State>): void {
    if (this._rendering && this._checks) {
      throw this.checkError(
        'impure-render',
        'render()',
        [{ path: '', message: 'setState() was called while rendering' }],
        'render() must only read state; move the setState() call into mount() or an @Event() handler',
        `${this.componentName()}: render() called setState()`
      );
    }
    this.state = { ...this.state, ...updates };
    if (!this._touchedObject) {
      for (const key in updates) {
        const value = updates[key];
        if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
          this._touchedObject = true;
          break;
        }
      }
    }

    if (this.metadata.mounted && !this._disposed) {
      this._host?.requestRender(this.componentId);
    }

    // Call updated lifecycle hook if it exists (only once mounted)
    if (this.metadata.mounted && this.updated) {
      Promise.resolve(runInComponentScope(this, 'updated', undefined, () => this.updated!())).catch(
        error => {
          this._report({
            code: 'LTS0008',
            message: `${this._className()}.updated() threw: ${errorMessage(error)}`,
            error
          });
          this._host?.reportError?.(this.componentId, 'updated()', error);
        }
      );
    }
  }

  /**
   * Re-renders on the next opportunity even if `state` did not change: at the
   * end of the current event, or (outside an event: timer, pub/sub, async
   * callback) in a pushed update like `setState` would. Use it when
   * `render()` depends on something other than `this.state`, e.g. data you
   * mutated in place without calling `setState`, a module variable or the
   * time. Components that always need this can set `static alwaysRender = true`.
   */
  protected forceRender(): void {
    this._forceRender = true;
    if (this.metadata.mounted && !this._disposed) {
      this._host?.requestRender(this.componentId);
    }
  }

  /**
   * True if a render could produce different HTML than the last one: the
   * component was never rendered, `forceRender()` was called, the class sets
   * `static alwaysRender`, setState was given an object/array/function, or a
   * top-level state value differs (`Object.is`) from the last render.
   * Internal; the server skips the render and diff when this is false.
   */
  _needsRender(): boolean {
    const rendered = this._renderedState;
    if (rendered === undefined || this._forceRender || this._touchedObject) return true;
    if ((this.constructor as typeof LiveView).alwaysRender === true) return true;
    if (!shallowEqual(this.state, rendered)) return true;
    // A child's own state renders into this component's HTML
    for (const { instance } of this._children.values()) {
      if (instance._needsRender()) return true;
    }
    return false;
  }

  /**
   * Gets the current state (read-only)
   */
  protected getState(): Readonly<State> {
    return Object.freeze({ ...this.state });
  }

  // ===== Deterministic context =====

  /**
   * Time, randomness and ids for handlers and `render()`: `this.ctx.now()`,
   * `this.ctx.date()`, `this.ctx.random()`, `this.ctx.randomInt(min, max)`,
   * `this.ctx.id()`. Recorded in session traces and fed back on replay, so a
   * recorded bug reproduces exactly. Use them instead of `Date.now()`,
   * `new Date()` and `Math.random()` (in development LiveTS warns when
   * component code calls those directly).
   */
  protected get ctx(): EventContext {
    if (!this._ctx) this._ctx = new EventContext(this);
    return this._ctx;
  }

  /** Where `this.ctx` values come from (internal: recorder or replay). */
  _setInputTap(tap: InputTap | undefined): void {
    this._inputTap = tap;
  }

  /** @internal */
  _getInputTap(): InputTap | undefined {
    return this._inputTap;
  }

  /** The full state, for trace checksums (internal use). */
  _getStateForTrace(): unknown {
    return this.state;
  }

  // ===== Event Handling =====

  /**
   * References an event handler in a template, so a misspelled name is a
   * compile error:
   *
   * ```ts
   * html`<button ts-on:click=${this.handler('increment')}>+</button>`
   * ```
   *
   * renders `ts-on:click="increment"` (the `@Event('alias')` alias if the
   * method has one). `name` must be a public method of the component marked
   * with `@Event()`; if it is not, rendering throws an error that names the
   * fix and lists the component's handlers.
   */
  handler<K extends keyof this & string>(
    name: K,
    // LiveView's own members and `_` names are never handlers: demand an impossible 2nd argument
    ...notAnEventHandler: K extends LiveViewMember | `_${string}` ? [notAnEventHandler: never] : []
  ): HandlerRef {
    void notAnEventHandler;
    const eventName = this.eventNameForMethod(name);
    if (eventName === undefined) {
      throw new Error(this.describeMissingHandler(name));
    }
    return new HandlerRef(eventName);
  }

  /** Client-facing event name of an allowlisted handler method, if it is one. */
  private eventNameForMethod(methodName: string): string | undefined {
    if (!LiveView.isAllowedEventName(methodName)) return undefined;
    if (typeof (this as Record<string, unknown>)[methodName] !== 'function') return undefined;
    const decorated = getDecoratedEventName(this, methodName);
    if (decorated !== undefined) return decorated;
    // Deprecated forms: a static `events` entry or `this.on()` under the method's name
    const staticEvents = (this.constructor as { events?: unknown }).events;
    const listed = Array.isArray(staticEvents) && staticEvents.includes(methodName);
    return listed || this.eventHandlers.has(methodName) ? methodName : undefined;
  }

  private describeMissingHandler(name: string): string {
    const component = this.constructor.name || 'component';
    const handlers = this.eventHandlerMethods();
    const list = handlers.length > 0 ? handlers.join(', ') : '(none)';
    let problem: string;
    if (typeof (this as Record<string, unknown>)[name] !== 'function') {
      problem = `${component} has no method '${name}'`;
    } else if (!LiveView.isAllowedEventName(name)) {
      problem = `'${name}' cannot be an event handler (LiveView methods and names starting with '_' are reserved)`;
    } else {
      problem = `${component}.${name} is not an event handler; mark it with @Event()`;
    }
    return `this.handler('${name}'): ${problem}. Event handlers on ${component}: ${list}.`;
  }

  /** Method names that are allowlisted event handlers (for error messages). */
  private eventHandlerMethods(): string[] {
    const names = new Set(getDecoratedEventMethods(this));
    const staticEvents = (this.constructor as { events?: unknown }).events;
    if (Array.isArray(staticEvents)) {
      for (const name of staticEvents) if (typeof name === 'string') names.add(name);
    }
    for (const name of this.eventHandlers.keys()) names.add(name);
    return [...names].filter(LiveView.isAllowedEventName).sort();
  }

  /**
   * Handles events from the client.
   *
   * Only explicitly allowed handlers are invoked, in this order:
   *  1. handlers registered with `this.on(event, handler)` (deprecated)
   *  2. methods decorated with `@Event()` / `@Event('name')`
   *  3. methods listed in a static `events` array on the component class
   *     (`static events = ['increment', 'decrement']`, deprecated)
   *
   * Event names starting with '_', lifecycle names (mount, render, updated,
   * unmount, constructor) and any LiveView base-class / Object.prototype member
   * are always rejected. Override this method only if you validate event names
   * yourself.
   */
  handleEvent(event: string, payload: EventPayload): void | Promise<void> {
    const invoke = this.resolveEventHandler(event);
    if (!invoke) {
      this._report(this._unknownEventReport(event));
      return;
    }
    // The handler's result is passed through (callers and tests may use it)
    const run = (input: EventPayload): void | Promise<void> => {
      const result = invoke(input);
      if (result && typeof (result as Promise<void>).then === 'function') {
        return (result as Promise<void>).then(value => {
          this._checkState(`event '${event}'`, event);
          return value;
        });
      }
      this._checkState(`event '${event}'`, event);
      return result;
    };
    const schema = getDecoratedPayloadSchema(this, event);
    if (!schema) return run(payload);
    // The payload is the trust boundary: validated in every environment
    const result = schema['~standard'].validate(payload);
    if (result instanceof Promise) {
      return result.then(r => run(this.parsedPayload(event, payload, r)));
    }
    return run(this.parsedPayload(event, payload, result));
  }

  private parsedPayload(
    event: string,
    payload: unknown,
    result: StandardSchemaV1.Result<unknown>
  ): EventPayload {
    if (!result.issues) return result.value as EventPayload;
    const component = this.componentName();
    const method = getDecoratedEventMethod(this, event) ?? event;
    throw this.checkError(
      'payload',
      `event '${event}'`,
      toCheckIssues(result.issues),
      `send a payload that matches the @Event({ payload }) schema of ${component}.${method}, ` +
        'or change the schema',
      `${component}: payload of event '${event}' does not match its schema ` +
        `(payload: ${previewJson(payload, 200)})`,
      event
    );
  }

  // ===== Development checks: state schema, invariants, pure render =====

  /**
   * Turns the development checks (state schema, invariants, pure render) on
   * or off for this instance (internal; @magnusbag/livets-testing turns them
   * on). Payload validation is not affected.
   */
  _setChecks(enabled: boolean): void {
    this._checks = enabled;
    this._checkedState = undefined;
  }

  /** Whether development checks run for this instance (internal). */
  _checksEnabled(): boolean {
    return this._checks;
  }

  /**
   * Client-facing event names this component handles, with their payload
   * schemas (internal; used by the explorer in @magnusbag/livets-testing).
   */
  _describeEvents(): Array<{ name: string; payload?: StandardSchemaV1 }> {
    const names = new Set(getDecoratedEventNames(this));
    const staticEvents = (this.constructor as { events?: unknown }).events;
    if (Array.isArray(staticEvents)) {
      for (const name of staticEvents) if (typeof name === 'string') names.add(name);
    }
    for (const name of this.eventHandlers.keys()) names.add(name);
    return [...names]
      .filter(name => this.canHandleEvent(name))
      .sort()
      .map(name => {
        const payload = getDecoratedPayloadSchema(this, name);
        return payload ? { name, payload } : { name };
      });
  }

  /**
   * Checks the state against `static stateSchema` and `static invariants`
   * (development checks only). `trigger` says what ran before, for messages.
   * Each state object is checked once.
   */
  _checkState(trigger: string, event?: string): void {
    if (!this._checks || this._checkedState === this.state) return;
    const ctor = this.constructor as {
      stateSchema?: unknown;
      invariants?: Record<string, unknown>;
    };
    const component = this.componentName();
    const state = this.state;

    if (ctor.stateSchema !== undefined) {
      if (!isStandardSchema(ctor.stateSchema)) {
        throw new Error(
          `${component}.stateSchema must be a Standard Schema (zod, valibot, arktype, ...)`
        );
      }
      const result = ctor.stateSchema['~standard'].validate(state);
      if (result instanceof Promise) {
        throw new Error(
          `${component}.stateSchema validated asynchronously; state schemas must be synchronous ` +
            '(remove async refinements)'
        );
      }
      if (result.issues) {
        throw this.checkError(
          'state',
          trigger,
          toCheckIssues(result.issues),
          `make ${trigger} leave the state matching ${component}.stateSchema, or change the schema`,
          `${component}: state after ${trigger} does not match stateSchema ` +
            `(state: ${previewJson(state)})`,
          event
        );
      }
    }

    for (const [name, rule] of Object.entries(ctor.invariants ?? {})) {
      if (typeof rule !== 'function') {
        throw new Error(`${component}.invariants.${name} must be a function (state) => boolean`);
      }
      let holds: boolean;
      let thrown = '';
      try {
        holds = Boolean(rule(state));
      } catch (error) {
        holds = false;
        thrown = ` (it threw: ${error instanceof Error ? error.message : String(error)})`;
      }
      if (!holds) {
        throw this.checkError(
          'invariant',
          trigger,
          [{ path: '', message: `invariant '${name}' is false${thrown}` }],
          `change ${trigger} so '${name}' holds, or fix the invariant if the rule changed`,
          `${component}: invariant '${name}' failed after ${trigger} (state: ${previewJson(state)})`,
          event,
          name
        );
      }
    }
    this._checkedState = state;
  }

  private componentName(): string {
    return this.constructor.name || 'component';
  }

  private checkError(
    kind: LiveTSCheckError['kind'],
    trigger: string,
    issues: LiveTSCheckError['issues'],
    fix: string,
    headline: string,
    event?: string,
    invariant?: string
  ): LiveTSCheckError {
    return new LiveTSCheckError(
      { kind, component: this.componentName(), trigger, event, invariant, issues, fix },
      headline
    );
  }

  /**
   * Renders and, with development checks on, verifies that render() is pure:
   * the same state renders the same HTML twice and render() leaves the state
   * as it found it.
   */
  private renderChecked(): string {
    if (!this._checks) return this.renderTrackingChildren();
    this._checkState('an update outside an event (mount, restore, timer, pub/sub or callback)');
    const component = this.componentName();
    const before = stateSnapshot(this.state);
    let first: string;
    let second: string;
    this._rendering = true;
    try {
      first = this.renderTrackingChildren();
      second = this.renderTrackingChildren();
    } finally {
      this._rendering = false;
    }
    if (first !== second) {
      throw this.checkError(
        'impure-render',
        'render()',
        [{ path: '', message: describeFirstDifference(first, second) }],
        'render() must depend only on this.state and this.props: compute random values, ' +
          'times and counters in a handler or mount() and keep them in state',
        `${component}: render() returned different HTML for the same state`
      );
    }
    if (before !== undefined && stateSnapshot(this.state) !== before) {
      throw this.checkError(
        'impure-render',
        'render()',
        [{ path: '', message: `state before: ${before.slice(0, 200)}` }],
        'render() must not change this.state; copy before sorting or mutating ' +
          '(e.g. [...items].sort())',
        `${component}: render() mutated the state`
      );
    }
    return first;
  }

  /**
   * Returns true if `event` resolves to an allowed handler on this component.
   */
  canHandleEvent(event: string): boolean {
    return this.resolveEventHandler(event) !== undefined;
  }

  /**
   * Every event name this component would accept: `this.on()` handlers,
   * `@Event()` methods and `static events` (internal; for error messages).
   */
  _allowedEventNames(): string[] {
    const names = new Set<string>(this.eventHandlers.keys());
    for (const name of getDecoratedEventNames(this)) names.add(name);
    const staticEvents = (this.constructor as { events?: unknown }).events;
    if (Array.isArray(staticEvents)) {
      for (const name of staticEvents) if (typeof name === 'string') names.add(name);
    }
    return [...names].filter(name => this.canHandleEvent(name));
  }

  /** LTS0001 report for an event with no allowlisted handler (internal). */
  _unknownEventReport(event: string): ErrorReport {
    const name = this._className();
    const shown = String(event).slice(0, MAX_EVENT_NAME_LENGTH);
    const handlers = this._allowedEventNames();
    return {
      code: 'LTS0001',
      message: `${name} has no event handler '${shown}'; the event was ignored.`,
      event: shown,
      fix:
        `Declare it on ${name}: decorate the method with @Event(), add '${shown}' to ` +
        `static events, or register it with this.on('${shown}', handler) in mount(). ` +
        'If it is a typo, fix the ts-on: attribute in render().',
      options: handlers,
      optionsLabel: `Valid handlers on ${name}`,
      didYouMean: didYouMean(shown, handlers)
    };
  }

  /** Reports a coded error with this component's class and id (internal). */
  _report(report: ErrorReport): void {
    (this._host?.reporter ?? defaultErrorReporter).report({
      component: this._className(),
      componentId: this.componentId,
      ...report
    });
  }

  /** The component's class name, for messages (internal). */
  _className(): string {
    return this.constructor?.name || 'LiveView';
  }

  private resolveEventHandler(
    event: string
  ): ((payload: EventPayload) => void | Promise<void>) | undefined {
    if (typeof event === 'string' && event.startsWith('@')) {
      return this.resolveChildEventHandler(event);
    }
    if (!LiveView.isAllowedEventName(event)) {
      return undefined;
    }

    const handler = this.eventHandlers.get(event);
    if (handler) {
      return payload =>
        runInComponentScope(this, 'event', event, () =>
          this._runScoped('event', event, undefined, undefined, () => handler(event, payload))
        );
    }

    let methodName = getDecoratedEventMethod(this, event);
    if (methodName === undefined) {
      const staticEvents = (this.constructor as { events?: unknown }).events;
      if (Array.isArray(staticEvents) && staticEvents.includes(event)) {
        methodName = event;
      }
    }

    if (methodName === undefined || !LiveView.isAllowedEventName(methodName)) {
      return undefined;
    }

    const method = (this as any)[methodName];
    if (typeof method !== 'function') {
      return undefined;
    }
    const name = methodName;
    return payload =>
      runInComponentScope(this, 'event', event, () =>
        this._runScoped('event', name, name, undefined, () => method.call(this, payload))
      );
  }

  /**
   * Resolves `@<path>:<event>`, the name a child's `ts-on:` attributes are
   * rendered with: `<path>` is the child ids from this (root) component,
   * joined with '/'. The child's own allowlist applies to `<event>`.
   */
  private resolveChildEventHandler(
    event: string
  ): ((payload: EventPayload) => void | Promise<void>) | undefined {
    if (event.length > MAX_SCOPED_EVENT_LENGTH) return undefined;
    const colon = event.indexOf(':');
    if (colon < 2) return undefined;
    const name = event.slice(colon + 1);
    if (name.startsWith('@')) return undefined;
    let children = this._children;
    let target: LiveView | undefined;
    for (const segment of event.slice(1, colon).split('/')) {
      target = children.get(segment)?.instance;
      if (!target) return undefined;
      children = target._children;
    }
    return target?.resolveEventHandler(name);
  }

  private static isAllowedEventName(name: unknown): name is string {
    return (
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= MAX_EVENT_NAME_LENGTH &&
      !name.startsWith('_') &&
      !RESERVED_EVENT_NAMES.has(name) &&
      !(name in LiveView.prototype) &&
      !(name in LiveComponent.prototype)
    );
  }

  /**
   * Registers an event handler. `options` takes the same EventOptions as
   * `@Event` (e.g. `{ rateLimit: { max: 5, per: '1s' } }`).
   *
   * @deprecated Mark a method with `@Event()` instead and bind it with
   * `ts-on:click=${this.handler('name')}`. Still works.
   */
  protected on(event: string, handler: EventHandler, options?: EventOptions): void {
    const resolved = resolveEventOptions(options);
    this.eventHandlers.set(event, handler);
    if (resolved) this.eventHandlerOptions.set(event, resolved);
    else this.eventHandlerOptions.delete(event);
  }

  /**
   * Removes an event handler registered with `on`.
   *
   * @deprecated Use `@Event()` handlers; see `on`.
   */
  protected off(event: string): void {
    this.eventHandlers.delete(event);
    this.eventHandlerOptions.delete(event);
  }

  /**
   * Options of the handler `event` resolves to (same order as handleEvent:
   * `this.on()`, then `@Event`), or undefined. Internal use by the server.
   */
  _getEventOptions(event: string): ResolvedEventOptions | undefined {
    if (this.eventHandlers.has(event)) return this.eventHandlerOptions.get(event);
    return getDecoratedEventOptions(this, event);
  }

  // ===== Client hooks (JS interop) =====

  /**
   * Pushes an event to this component's client hooks: every hook instance in
   * the component that called `this.handleEvent(name, cb)` gets `cb(payload)`.
   * Sent as `["h", componentId, name, payload]`; `payload` must be
   * JSON-serializable. A push made while an event handler runs is delivered
   * after that event's patches. If the component is not currently joined by
   * a client (e.g. during `mount()` or while reconnecting) the push is
   * dropped.
   */
  protected pushEvent(name: string, payload?: unknown): void {
    this.hookPushSink?.(name, payload);
  }

  /** Sets where `pushEvent` sends to (internal use, set by the server). */
  _setHookPushSink(sink: (name: string, payload: unknown) => void): void {
    this.hookPushSink = sink;
  }

  // ===== Navigation =====

  /**
   * Navigates the browser to another LiveTS page without a full reload, e.g.
   * `this.navigate('/items')` after saving. `to` must be a same-origin path
   * starting with `/`. The navigation is sent after the current event has been
   * rendered and patched; the client then leaves this component (which unmounts
   * it) and joins the new page's component over the same WebSocket. If the
   * target is not a LiveTS page the client falls back to a normal page load.
   */
  protected navigate(to: string, options: { replace?: boolean } = {}): void {
    this.queueNavigation(to, 'live', options.replace);
  }

  /**
   * Sends the browser to `to` with a full page load. `to` is a path starting
   * with `/` or an absolute http(s) URL.
   */
  protected redirect(to: string, options: { replace?: boolean } = {}): void {
    this.queueNavigation(to, 'full', options.replace);
  }

  /** Returns and clears the navigation requested by the last handler (internal use). */
  _takeNavigation(): NavigateFrame | undefined {
    let nav = this.pendingNavigation;
    this.pendingNavigation = undefined;
    // navigate()/redirect() called by a child is sent by its root
    for (const { instance } of this._children.values()) {
      const childNav = instance._takeNavigation();
      nav ??= childNav;
    }
    return nav;
  }

  private queueNavigation(to: string, kind: NavigateFrame['kind'], replace?: boolean): void {
    if (!isNavigationTarget(to, kind === 'full')) {
      throw new LiveTSError({
        code: 'LTS0016',
        message: `${this._className()}.${kind === 'live' ? 'navigate' : 'redirect'}() got an invalid target ${JSON.stringify(String(to).slice(0, 200))}.`,
        component: this._className(),
        componentId: this.componentId
      });
    }
    this.pendingNavigation = replace ? { to, kind, replace: true } : { to, kind };
    // Outside an event handler (timer, pub/sub) nothing else would send it:
    // request a render, which flushes the navigation after its patches.
    // Inside a handler this is a no-op and the event sends it.
    this._host?.requestRender(this.componentId);
  }

  // ===== Server-initiated updates: managed timers and pub/sub =====

  /**
   * Like the global `setTimeout`, but owned by the component: cleared
   * automatically when it unmounts (including when the server reaps it after
   * a disconnect). Errors thrown by `fn` (sync or async) are logged, never
   * crash the server. Call `setState` in `fn` to push an update.
   */
  protected setTimeout(
    fn: () => void | Promise<void>,
    ms: number,
    options?: EffectCallbackOptions
  ): TimerHandle | undefined {
    if (!this.canAcquireResource('setTimeout')) return undefined;
    this._requireEffect('timer', 'this.setTimeout');
    const extra = LiveView.callbackEffects(options, 'setTimeout');
    const index = ++this._timerCount;
    const handle: TimerHandle = this.clock.setTimeout(() => {
      this._timers.delete(handle);
      this.runGuarded(
        'LTS0009',
        'setTimeout callback',
        this.tapTimer(index, () =>
          this._runScoped('timer', 'setTimeout callback', undefined, extra, fn)
        )
      );
    }, ms);
    handle.unref?.();
    this._timers.add(handle);
    return handle;
  }

  /**
   * Like the global `setInterval`, but owned by the component: cleared
   * automatically when it unmounts. Errors in `fn` are logged and the
   * interval keeps running.
   */
  protected setInterval(
    fn: () => void | Promise<void>,
    ms: number,
    options?: EffectCallbackOptions
  ): TimerHandle | undefined {
    if (!this.canAcquireResource('setInterval')) return undefined;
    this._requireEffect('timer', 'this.setInterval');
    const extra = LiveView.callbackEffects(options, 'setInterval');
    const index = ++this._timerCount;
    const handle: TimerHandle = this.clock.setInterval(() => {
      this.runGuarded(
        'LTS0009',
        'setInterval callback',
        this.tapTimer(index, () =>
          this._runScoped('timer', 'setInterval callback', undefined, extra, fn)
        )
      );
    }, ms);
    handle.unref?.();
    this._timers.add(handle);
    return handle;
  }

  /** Cancels a timer created with this.setTimeout / this.setInterval. */
  protected clearTimer(handle: TimerHandle | undefined): void {
    if (handle === undefined) return;
    this.clock.clear(handle);
    this._timers.delete(handle);
  }

  /**
   * Subscribes to a pub/sub topic for the lifetime of the component (it is
   * unsubscribed automatically on unmount). Messages are delivered whether
   * or not a client is currently connected; call `setState` in the handler
   * to push an update. Returns a function to unsubscribe early.
   */
  protected subscribe(
    topic: string,
    handler: PubSubHandler,
    options?: EffectCallbackOptions
  ): () => void {
    if (!this.canAcquireResource('subscribe')) return () => {};
    const pubsub = this.requireHost('subscribe').pubsub;
    this._requireEffect(`pubsub:${topic}.subscribe`, 'this.subscribe');
    const extra = LiveView.callbackEffects(options, 'subscribe');
    const guarded: PubSubHandler = (payload, t) => {
      if (this._disposed) return;
      const tap = this._inputTap;
      const run = (): void | Promise<void> =>
        this._runScoped('pubsub', `subscribe('${topic}') handler`, undefined, extra, () =>
          handler(payload, t)
        );
      this.runGuarded(
        'LTS0010',
        `pub/sub handler for '${t}'`,
        tap?.message ? () => tap.message!(t, payload, run) : run
      );
    };

    const subscription: Promise<Unsubscribe | undefined> = Promise.resolve()
      .then(() => pubsub.subscribe(topic, guarded))
      .then(
        unsubscribe => {
          // Unmounted (or unsubscribed) while the adapter was subscribing
          if (!this._subscriptions.has(subscription)) {
            void Promise.resolve()
              .then(() => unsubscribe())
              .catch(() => {});
            return undefined;
          }
          return unsubscribe;
        },
        error => {
          this._report({
            code: 'LTS0011',
            message: `${this._className()} could not subscribe to '${topic}': ${errorMessage(error)}`,
            error
          });
          this._subscriptions.delete(subscription);
          return undefined;
        }
      );
    this._subscriptions.add(subscription);
    return () => {
      if (this._subscriptions.delete(subscription)) {
        void this.releaseSubscription(subscription);
      }
    };
  }

  /**
   * Publishes `payload` to every subscriber of `topic` (this component
   * included, if subscribed). Errors are logged; the returned promise never
   * rejects.
   */
  protected broadcast(topic: string, payload: unknown): Promise<void> {
    const pubsub = this.requireHost('broadcast').pubsub;
    this._requireEffect(`pubsub:${topic}.publish`, 'this.broadcast');
    return Promise.resolve()
      .then(() => pubsub.publish(topic, payload))
      .catch(error => {
        this._report({
          code: 'LTS0012',
          message: `${this._className()} could not broadcast to '${topic}': ${errorMessage(error)}`,
          error
        });
      });
  }

  // ===== Presence =====

  /**
   * Marks this component (one browser tab) present in `topic` under `key`
   * (e.g. a user id) with `meta` (a small JSON object, e.g. a name). Several
   * tabs of one user track the same key: `presence()` lists one entry with
   * several metas. Calling it again for the same topic replaces key and meta.
   * Takes effect when a browser first joins the component (not during the
   * HTTP render), and is released when the component unmounts. The component
   * re-renders when the topic's presence changes. Throws for an invalid
   * topic/key or an oversized meta. See docs/design/presence.md.
   */
  protected track<M extends object>(topic: string, key: string, meta: M = {} as M): void {
    if (!this.canAcquireResource('track')) return;
    const presence = this.requireHost('track').presence;
    // Validate now, so mistakes surface in mount() rather than at join time
    presence.validate(topic, key, meta);
    const previous = this._presenceTracks.get(topic);
    if (previous?.ref) presence.untrack(previous.ref);
    const entry: PresenceTrack = { key, meta };
    this._presenceTracks.set(topic, entry);
    this.watchPresenceTopic(topic);
    if (this._joined) this.applyTrack(topic, entry);
  }

  /** Stops tracking this component in `topic` (it keeps re-rendering on changes). */
  protected untrack(topic: string): void {
    const entry = this._presenceTracks.get(topic);
    if (!entry) return;
    this._presenceTracks.delete(topic);
    if (entry.ref) this._host?.presence.untrack(entry.ref);
  }

  /**
   * Who is present in `topic`: one entry per key, oldest first, each with the
   * metas of its connections (plus `presenceRef` and `onlineAt`). Includes
   * every node. Reading a topic makes this component re-render when it changes.
   */
  protected presence<M extends object = Record<string, unknown>>(
    topic: string
  ): PresenceEntry<M>[] {
    const presence = this.requireHost('presence').presence;
    if (!this._disposed) this.watchPresenceTopic(topic);
    return presence.list<M>(topic);
  }

  /**
   * Optional: called with what changed in a watched topic (coalesced: one call
   * per topic per batch window, however many joins/leaves it holds), just
   * before the component re-renders. `diff.joined` / `diff.left` list keys
   * that came online / went offline.
   */
  onPresenceDiff?(topic: string, diff: PresenceDiff<any>): void | Promise<void>;

  private watchPresenceTopic(topic: string): void {
    if (this._presenceWatches.has(topic)) return;
    const stop = this.requireHost('presence').presence.watch(topic, diff => {
      if (this._disposed) return;
      if (this.onPresenceDiff) {
        this.runGuarded('LTS0010', `onPresenceDiff for '${topic}'`, () =>
          this.onPresenceDiff!(topic, diff)
        );
      }
      if (this.metadata.mounted) {
        // render() reads presence(), not this.state: never skip this render
        this._forceRender = true;
        this._host?.requestRender(this.componentId);
      }
    });
    this._presenceWatches.set(topic, stop);
  }

  private applyTrack(topic: string, entry: PresenceTrack): void {
    try {
      entry.ref = this.requireHost('track').presence.track(topic, entry.key, entry.meta);
    } catch (error) {
      console.error(
        `Presence: could not track component ${this.componentId} in '${topic}':`,
        error
      );
    }
  }

  /**
   * A browser joined this component (internal use, called by the server).
   * Applies the presence tracked so far; later calls do nothing.
   */
  _markJoined(): void {
    if (this._joined || this._disposed) return;
    this._joined = true;
    for (const [topic, entry] of this._presenceTracks) {
      if (!entry.ref) this.applyTrack(topic, entry);
    }
  }

  /** True once a browser joined this component (internal use). */
  _isJoined(): boolean {
    return this._joined;
  }

  /** Number of live managed timers and subscriptions (diagnostics; internal). */
  _resourceCounts(): { timers: number; subscriptions: number; presences: number } {
    let timers = this._timers.size;
    let subscriptions = this._subscriptions.size;
    let presences = this._presenceTracks.size;
    for (const { instance } of this._children.values()) {
      const counts = instance._resourceCounts();
      timers += counts.timers;
      subscriptions += counts.subscriptions;
      presences += counts.presences;
    }
    return { timers, subscriptions, presences };
  }

  // ===== Dev introspection (read by the dev tools; internal use) =====

  /** The live state object (dev tools only; do not mutate). */
  _inspectState(): Readonly<LiveViewState> {
    return this.state;
  }

  /**
   * Every event name a client may send to this component: `this.on()`
   * handlers, `@Event()` methods and the static `events` list.
   */
  _listEventHandlers(): string[] {
    const names = new Set<string>(this.eventHandlers.keys());
    for (const name of getDecoratedEventNames(this)) names.add(name);
    const staticEvents = (this.constructor as { events?: unknown }).events;
    if (Array.isArray(staticEvents)) {
      for (const name of staticEvents) if (typeof name === 'string') names.add(name);
    }
    return [...names].filter(name => this.canHandleEvent(name)).sort();
  }

  /** Connects the component to the server that renders it (internal use). */
  _attachHost(host: LiveViewHost): void {
    this._host = host;
  }

  /** Clears every managed timer and subscription; idempotent (internal use). */
  _disposeResources(): void {
    this._disposed = true;
    for (const { instance } of this._children.values()) {
      instance._disposeResources();
    }
    for (const handle of this._timers) {
      this.clock.clear(handle);
    }
    this._timers.clear();
    // Read the host's presence only when needed: a child's host forwards it
    // from its parent, which may never have been attached to a server
    const presence = this._presenceTracks.size > 0 ? this._host?.presence : undefined;
    for (const entry of this._presenceTracks.values()) {
      if (entry.ref) presence?.untrack(entry.ref);
    }
    this._presenceTracks.clear();
    for (const stop of this._presenceWatches.values()) stop();
    this._presenceWatches.clear();
    const subscriptions = [...this._subscriptions];
    this._subscriptions.clear();
    for (const subscription of subscriptions) {
      void this.releaseSubscription(subscription);
    }
    const leases = [...this._stores.values()];
    this._stores.clear();
    for (const lease of leases) lease.release();
  }

  private async releaseSubscription(subscription: Promise<Unsubscribe | undefined>): Promise<void> {
    try {
      const unsubscribe = await subscription;
      await unsubscribe?.();
    } catch (error) {
      this._report({
        code: 'LTS0013',
        message: `Unsubscribing ${this._className()} from a topic failed: ${errorMessage(error)}`,
        error
      });
    }
  }

  private get clock(): LiveViewClock {
    return this._host?.clock ?? GLOBAL_CLOCK;
  }

  private canAcquireResource(what: string): boolean {
    if (this._disposed) {
      this._report({
        code: 'LTS0014',
        message: `${this._className()} called ${what}() after it was unmounted; the call was ignored.`
      });
      return false;
    }
    return true;
  }

  private requireHost(what: string): LiveViewHost {
    if (!this._host) {
      throw new LiveTSError({
        code: 'LTS0015',
        message: `${this._className()} called ${what}() before it was attached to a LiveTSServer; ${what}() needs a component rendered by a LiveTSServer.`,
        component: this._className(),
        componentId: this.componentId
      });
    }
    return this._host;
  }

  /** Lets the input tap see a managed timer fire (session recording). */
  private tapTimer(index: number, fn: () => void | Promise<void>): () => void | Promise<void> {
    return () => {
      const tap = this._inputTap;
      return tap?.timer ? tap.timer(index, fn) : fn();
    };
  }

  private runGuarded(
    code: 'LTS0009' | 'LTS0010',
    what: string,
    fn: () => void | Promise<void>
  ): void {
    if (this._disposed) return;
    const fail = (error: unknown) => {
      this._report({
        code,
        message: `Error in ${what} of ${this._className()}: ${errorMessage(error)}`,
        error
      });
      this._host?.reportError?.(this.componentId, what, error);
    };
    try {
      const result = runInComponentScope(this, what, undefined, fn);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(fail);
      }
    } catch (error) {
      fail(error);
    }
  }

  // ===== Shared stores =====

  /**
   * Uses a shared store (see `defineStore`) for the lifetime of the
   * component: returns `{ state, actions }`, and re-renders this component
   * whenever the value changes, wherever the action ran. Call it in
   * `mount()`; the first render waits until the value is loaded. Calling it
   * again with the same definition returns the same handle. Session stores
   * are per browser session, user stores per `resolveUser` id.
   */
  protected use<D extends StoreDefinition<any, any>>(store: D): StoreHandle<D> {
    const existing = this._stores.get(store);
    if (existing) return existing.handle as StoreHandle<D>;
    if (this._disposed) {
      throw new Error(`use() on unmounted component ${this.componentId}`);
    }
    const lease = this.requireHost('use').stores.acquire(store, this._storeScope, {
      onStoreChange: () => {
        if (this.metadata.mounted && !this._disposed) {
          // Store values live outside this.state: never skip this render
          this._forceRender = true;
          this._host?.requestRender(this.componentId);
        }
      }
    });
    this._stores.set(store, lease);
    if (store.scope === 'session') this._usedSessionStore = true;
    return lease.handle;
  }

  /** Sets the session/user scope keys stores are looked up by (internal use). */
  _setStoreScope(keys: StoreScopeKeys): void {
    this._storeScope = { ...keys };
  }

  /** The session/user scope keys (internal use: a hot swap hands them on). */
  _getStoreScope(): StoreScopeKeys {
    return { ...this._storeScope };
  }

  /** True if the component used a session store (internal: sets the cookie). */
  _usesSessionStore(): boolean {
    return this._usedSessionStore;
  }

  // ===== Declared effects (see effects.ts and docs/design/effects.md) =====

  /**
   * Effect-scoped clients: `this.fx.fetch(url)`, `this.fx.db('todos').insert(row)`,
   * `this.fx.env('API_KEY')`, `this.fx.fs.readFile(path)`, `this.fx.run('mail:send', fn)`.
   * Each call checks the running handler's declared effects first
   * (`@Event({ effects })`, `@Effects`, `static effects`) and throws
   * EffectViolationError (code LTS0601) if the effect is not declared.
   */
  protected get fx(): EffectCapabilities {
    this._fx ??= createCapabilities({
      runtime: () => this._effectRuntime(),
      scope: () => this._effectScopeForCall(),
      componentName: this.constructor.name || 'component'
    });
    return this._fx;
  }

  private _effectRuntime(): EffectRuntime {
    return this._host?.effects ?? defaultEffectRuntime();
  }

  /**
   * Runs `fn` in an effect scope for `phase` if the component is checked.
   * The allowed set is `static effects` ∪ the method's declaration ∪ `extra`;
   * render() gets nothing.
   */
  private _runScoped<T>(
    phase: EffectPhase,
    label: string,
    methodName: string | undefined,
    extra: readonly string[] | undefined,
    fn: () => T
  ): T {
    const runtime = this._effectRuntime();
    if (!runtime.isChecked(this)) return fn();
    const key = extra ? `${phase}\0${label}\0${extra.join('\0')}` : `${phase}\0${label}`;
    this._scopes ??= new Map();
    let scope = this._scopes.get(key);
    if (!scope || scope.runtime !== runtime) {
      if (runtime.ambient) installAmbientInterception();
      let declared: readonly string[] = [];
      if (phase !== 'render') {
        const own = methodName === undefined ? undefined : getMethodEffects(this, methodName);
        const base = getStaticEffects(this.constructor) ?? [];
        declared = own || extra ? [...new Set([...base, ...(own ?? []), ...(extra ?? [])])] : base;
      }
      scope = runtime.createScope(this, phase, label, declared);
      this._scopes.set(key, scope);
    }
    // render() is synchronous: a plain variable is enough (and cheaper)
    return phase === 'render' ? runInSyncEffectScope(scope, fn) : runInEffectScope(scope, fn);
  }

  /** The scope `this.fx` and LiveView's own APIs check against. */
  private _effectScopeForCall(): EffectScope | undefined {
    const runtime = this._effectRuntime();
    const current = currentEffectScope();
    if (current && current.runtime === runtime) return current;
    if (!runtime.isChecked(this)) return current;
    // A checked component called outside any of its scopes: static effects apply
    return runtime.createScope(
      this,
      'other',
      '(outside a handler)',
      getStaticEffects(this.constructor) ?? []
    );
  }

  /** Checks a LiveView API effect (timer, pub/sub); throws if blocked. */
  private _requireEffect(effect: string, via: string): void {
    this._effectRuntime().enforce(
      this._effectScopeForCall(),
      { effect, via, source: 'framework' },
      { component: this.constructor.name || 'component' }
    );
  }

  private static callbackEffects(
    options: EffectCallbackOptions | undefined,
    what: string
  ): readonly string[] | undefined {
    return options?.effects === undefined
      ? undefined
      : validateEffects(options.effects, `${what}(..., { effects })`);
  }

  // ===== File uploads =====

  /**
   * Declares a file upload this component accepts (call it in `mount`).
   * Markup: `<input type="file" ts-upload="avatar">`. Received files are
   * passed to `handleUpload(name, files)`; see packages/core/src/uploads.ts.
   *
   *   this.allowUpload('avatar', { accept: ['.png', '.jpg'], maxFileSize: 5_000_000 });
   */
  protected allowUpload(name: string, config: UploadConfig): void {
    this.uploadConfigs.set(name, resolveUploadConfig(name, config));
  }

  /** Stops accepting an upload declared with `allowUpload`. */
  protected disallowUpload(name: string): void {
    this.uploadConfigs.delete(name);
  }

  /**
   * Called (on the component's event queue) with the files of a completed
   * upload. The temp files under `file.path` are deleted when this returns:
   * move or copy them to keep them. The component is re-rendered afterwards.
   */
  handleUpload?(name: string, files: UploadedFile[]): void | Promise<void>;

  /** Calls handleUpload in its effect scope (internal use, called by the server). */
  _handleUpload(name: string, files: UploadedFile[]): void | Promise<void> {
    return this._runScoped('upload', 'handleUpload', 'handleUpload', undefined, () =>
      this.handleUpload!(name, files)
    );
  }

  /** Upload config for `name`, if declared (internal use, read by the server). */
  _getUploadConfig(name: string): ResolvedUploadConfig | undefined {
    return this.uploadConfigs.get(name);
  }

  // ===== Component Lifecycle Management =====

  /**
   * Mounts the component (internal use)
   */
  async _mount(): Promise<void> {
    if (this.metadata.mounted) {
      return;
    }

    try {
      await Promise.resolve(
        runInComponentScope(this, 'mount', undefined, () =>
          this._runScoped('mount', 'mount', 'mount', undefined, () => this.mount())
        )
      );
      // The first render shows loaded store values, never placeholders
      await Promise.all([...this._stores.values()].map(lease => lease.ready));
      this._checkState('mount()');
      this.metadata.mounted = true;
    } catch (error) {
      // Timers/subscriptions started before the failure must not outlive it
      this._disposeResources();
      this._report({
        code: 'LTS0005',
        message: `${this._className()}.mount() threw: ${errorMessage(error)}`,
        error
      });
      throw error;
    }
  }

  /**
   * Unmounts the component (internal use)
   */
  async _unmount(): Promise<void> {
    await this.unmountChildren();
    if (!this.metadata.mounted) {
      this._disposeResources();
      return;
    }

    try {
      // Call unmount lifecycle hook if it exists
      if (this.unmount) {
        await Promise.resolve(
          runInComponentScope(this, 'unmount', undefined, () =>
            this._runScoped('unmount', 'unmount', 'unmount', undefined, () => this.unmount!())
          )
        );
      }

      this.metadata.mounted = false;
    } catch (error) {
      this._report({
        code: 'LTS0007',
        message: `${this._className()}.unmount() threw: ${errorMessage(error)}`,
        error
      });
      throw error;
    } finally {
      // Managed timers and subscriptions never outlive the component
      this._disposeResources();
    }
  }

  /**
   * Renders the component (internal use)
   */
  _render(): string {
    if (!this.metadata.mounted) {
      throw new LiveTSError({
        code: 'LTS0020',
        message: `${this._className()} was rendered while not mounted.`,
        component: this._className(),
        componentId: this.componentId
      });
    }

    // Patches address elements by child-index path from the root, so no
    // per-element selector attributes are injected. Errors propagate: the
    // server logs them with the component class (and shows them in dev).
    const html = this._renderTracked();
    this._host?.inspectRender?.(this, html);
    return this.wrapWithComponentId(html);
  }

  // ===== Utility Methods =====

  /**
   * Gets the component ID
   */
  getComponentId(): ComponentId {
    return this.componentId;
  }

  /**
   * Gets the component props
   */
  getProps(): Readonly<Props> {
    return Object.freeze({ ...this.props });
  }

  /**
   * Checks if the component is mounted
   */
  isMounted(): boolean {
    return this.metadata.mounted;
  }

  /**
   * Sets the join token rendered on the component root (internal use, set by the server)
   */
  _setJoinToken(token: string): void {
    this.joinToken = token;
  }

  /** The join token rendered on the component root (internal use). */
  _getJoinToken(): string | undefined {
    return this.joinToken;
  }

  // ===== Recovery & persistence (scaling / deploy) =====
  //
  // Set `static persist = true` on a component class to have its state saved
  // to the server's StateStore after every render and restored when the
  // component is re-mounted after a restart or on another node.

  /**
   * Serializable snapshot of the state to persist. Override to persist only
   * part of the state; the result must survive JSON round-tripping.
   */
  protected serializeState(): unknown {
    return this.state;
  }

  /**
   * Restores a snapshot produced by serializeState(). Called after mount() and
   * before the first render of a recovered component. Default: shallow merge.
   */
  protected restoreState(saved: unknown): void {
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      this.state = { ...this.state, ...(saved as Partial<State>) };
    }
  }

  /** JSON of serializeState() (internal use, called by the server). */
  _snapshotState(): string {
    return JSON.stringify(this.snapshotTree());
  }

  /** Applies a JSON snapshot (internal use, called by the server). */
  _restoreState(json: string): void {
    this.restoreTree(JSON.parse(json));
  }

  /** Applies a parsed child snapshot, unless the host says it no longer fits (internal use). */
  _restoreChildState(snapshot: unknown): void {
    if (this._host?.savedStateMismatch?.(this, snapshot)) return;
    this._restoreState(JSON.stringify(snapshot));
  }

  /**
   * serializeState(), plus the children's snapshots (by id) when there are
   * children. Without children the format is exactly serializeState().
   */
  private snapshotTree(): unknown {
    const state = this.serializeState();
    if (this._children.size === 0) return state;
    const children: Record<string, unknown> = {};
    for (const [key, { instance }] of this._children) {
      children[key] = instance.snapshotTree();
    }
    return { [TREE_MARKER]: 1, state, children };
  }

  /**
   * Dev reload: why a parsed snapshot does not fit this freshly mounted
   * component, or null if it does. Compares the component's own state;
   * children are compared one by one when they are re-created.
   */
  _savedStateMismatch(saved: unknown): string | null {
    const own = isSnapshotTree(saved) ? saved.state : saved;
    const fresh = JSON.stringify(this.serializeState());
    return stateShapeMismatch(own, fresh === undefined ? undefined : JSON.parse(fresh));
  }

  private restoreTree(tree: unknown): void {
    if (isSnapshotTree(tree)) {
      this.restoreState(tree.state);
      this._pendingChildSnapshots = { ...tree.children };
      return;
    }
    this.restoreState(tree);
  }

  /**
   * Re-uses the id of a component being recovered from a signed mount
   * descriptor (internal use, called by the server before mount).
   */
  _adoptComponentId(componentId: ComponentId): void {
    if (this.metadata.mounted) {
      throw new Error('Cannot change the id of a mounted component');
    }
    (this as unknown as { componentId: ComponentId }).componentId = componentId;
    this.metadata.componentId = componentId;
  }

  /**
   * Marks the rendered HTML as this component's root.
   *
   * Patches address elements by path from one root element, so a component
   * must have exactly one. When render() returns a single element, the id
   * goes on that element. Otherwise (several top-level elements, text, or
   * nothing) the output is wrapped in a framework-owned
   * `<div data-livets-root style="display:contents">`, which takes no box of
   * its own, so its children lay out as if they were direct children of the
   * component's parent.
   */
  private wrapWithComponentId(html: string): string {
    // Values are always escaped.
    let attrs = ` data-livets-id="${escapeHtml(this.componentId)}"`;
    if (this.joinToken) {
      attrs += ` data-livets-token="${escapeHtml(this.joinToken)}"`;
    }

    const tagEnd = singleRootTagEnd(html);
    if (tagEnd === -1) {
      return `<div${attrs} ${ROOT_WRAPPER_ATTRS}>${html}</div>`;
    }
    const selfClosing = html[tagEnd - 1] === '/';
    return selfClosing
      ? `${html.slice(0, tagEnd - 1).trimEnd()}${attrs} />${html.slice(tagEnd + 1)}`
      : `${html.slice(0, tagEnd)}${attrs}>${html.slice(tagEnd + 1)}`;
  }

  // ===== Composition: stateful children =====

  /**
   * Renders a stateful child component. Call it in `render()`:
   *
   *   ${this.state.todos.map(t =>
   *     this.child(TodoItem, { id: t.id, todo: t, onRemove: id => this.remove(id) })
   *   )}
   *
   * - `props.id` is required and unique among this component's children. The
   *   same id on the next render reuses the instance (its state survives) with
   *   the new props; an id no longer rendered is unmounted after the render.
   * - Events flow up through callback props (`onRemove` above).
   * - `slots` fills the child's `this.slot()` (`default`) and named slots;
   *   `ts-on:` handlers in slot content belong to this component.
   */
  protected child<P extends object, S extends string = 'default'>(
    Component: LiveComponentClass<P, S>,
    props: P & ChildKey,
    slots?: Slots<S>
  ): Html {
    const seen = this._seenChildren;
    if (!seen) {
      throw new Error('child() can only be called while render() runs');
    }
    if (typeof Component !== 'function' || !(Component.prototype instanceof LiveComponent)) {
      throw new Error('child() takes a class that extends LiveComponent');
    }
    const id = (props as Partial<ChildKey> | undefined)?.id;
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
      throw new Error(`child(${Component.name}) needs a non-empty string or number \`id\` prop`);
    }
    // URI-encoded, and no quotes, so it is safe in paths and attribute values
    const key = encodeURIComponent(String(id)).replace(/'/g, '%27');
    if (seen.has(key)) {
      throw new Error(
        `Duplicate child id ${JSON.stringify(String(id))} in ${this.constructor.name}.render()`
      );
    }
    seen.add(key);

    let entry = this._children.get(key);
    if (entry && entry.Component !== Component) {
      // Same id, different class: a different component
      this._children.delete(key);
      LiveView.unmountChild(entry.instance);
      entry = undefined;
    }
    if (entry) {
      entry.instance._setChildProps(props);
    } else {
      const instance = new Component(props);
      instance._attachToParent(this, this._childPath ? `${this._childPath}/${key}` : key);
      const snapshot = this._pendingChildSnapshots?.[key];
      if (this._pendingChildSnapshots) delete this._pendingChildSnapshots[key];
      instance._mountAsChild(snapshot);
      entry = { Component, instance };
      this._children.set(key, entry);
    }
    return raw(entry.instance._renderAsChild(slots ?? {}));
  }

  /**
   * Runs render() (scoped, and checked in development) while tracking which
   * children it renders, then unmounts the children the last render() no
   * longer renders. Nothing is unmounted if render throws (internal use).
   */
  _renderTracked(): string {
    this._lastSeenChildren = undefined;
    const out = runInComponentScope(this, 'render', undefined, () =>
      this._runScoped('render', 'render', undefined, undefined, () => this.renderChecked())
    );
    const seen = this._lastSeenChildren ?? new Set<string>();
    this._lastSeenChildren = undefined;
    // What this render saw, for render skipping (see _needsRender)
    this._renderedState = { ...this.state };
    this._touchedObject = false;
    this._forceRender = false;
    for (const [key, { instance }] of this._children) {
      if (!seen.has(key)) {
        this._children.delete(key);
        LiveView.unmountChild(instance);
      }
    }
    // Snapshots of children the first render did not re-create are stale
    this._pendingChildSnapshots = undefined;
    return out;
  }

  /** One render() call, recording the children it renders. */
  private renderTrackingChildren(): string {
    const seen = new Set<string>();
    const outer = this._seenChildren;
    this._seenChildren = seen;
    try {
      const out = String(this.render());
      this._lastSeenChildren = seen;
      return out;
    } finally {
      this._seenChildren = outer;
    }
  }

  /** Path of this component from its root ('' for a root LiveView; internal). */
  _getChildPath(): string {
    return this._childPath;
  }

  /** Wires a new child to its parent (internal, called by child()). */
  _attachToParent(parent: LiveView, path: string): void {
    this._childPath = path;
    // setState in the child re-renders the root (through each ancestor's host)
    // Shared stores use the root's session/user scope
    this._storeScope = parent._storeScope;
    this._attachHost({
      requestRender: () => parent._host?.requestRender(parent.componentId),
      get pubsub(): PubSubAdapter {
        return parent.requireHost('subscribe').pubsub;
      },
      get stores(): StoreHub {
        return parent.requireHost('use').stores;
      },
      get presence(): Presence {
        return parent.requireHost('presence').presence;
      },
      get clock() {
        return parent._host?.clock;
      },
      get effects() {
        return parent._host?.effects;
      },
      get reporter() {
        return parent._host?.reporter;
      },
      get savedStateMismatch() {
        return parent._host?.savedStateMismatch;
      }
    });
    this._setHookPushSink((name, payload) => parent.pushEvent(name, payload));
  }

  private async unmountChildren(): Promise<void> {
    const children = [...this._children.values()];
    this._children.clear();
    for (const { instance } of children) {
      try {
        await instance._unmount();
      } catch (error) {
        console.error(`Error unmounting child component ${instance.componentId}:`, error);
      }
    }
  }

  private static unmountChild(instance: LiveView): void {
    void instance._unmount().catch(error => {
      console.error(`Error unmounting child component ${instance.componentId}:`, error);
    });
  }
}

/**
 * A stateful child component, rendered by a parent with `this.child(...)`.
 * It has its own state, `@Event()` handlers, timers and subscriptions, and
 * lives (in the same process and render) as long as its parent keeps
 * rendering its `id`. `P` types its props, `S` names its slots.
 *
 *   class TodoItem extends LiveComponent<{ todo: Todo; onRemove: (id: string) => void }> {
 *     mount() { this.setState({ editing: false }); }
 *     render() {
 *       return html`<li>${this.props.todo.text}<button ts-on:click="remove">×</button></li>`;
 *     }
 *     @Event() remove() { this.props.onRemove(this.props.todo.id); }
 *   }
 *
 * See docs/design/composition.md.
 */
export abstract class LiveComponent<
  P extends object = object,
  S extends string = 'default'
> extends LiveView {
  /** The props from the parent's latest render (replaced on every render). */
  declare protected props: Readonly<P & ChildKey>;
  // Type-only markers so child() can infer P and S from the class
  declare readonly __livetsProps?: P;
  declare readonly __livetsSlots?: S;
  private _slotContent?: Slots<S>;
  private _slotNonce = 0;
  private _slotNames: string[] = [];

  constructor(props: P & ChildKey) {
    super(props as unknown as ComponentProps);
    if (!props || typeof props !== 'object') {
      throw new Error(`${new.target.name} needs props with an \`id\``);
    }
  }

  /**
   * Called once, synchronously, when the parent first renders this child's
   * id. `this.props` is already set, so seed local state from it here. It
   * must not be async: load data in the parent and pass it down.
   */
  mount(): void {}

  /**
   * The content the parent passed for slot `name` (default: `'default'`), or
   * an empty string. Handlers (`ts-on:`) in it belong to the parent.
   */
  protected slot(name: S = 'default' as S): Html {
    if (!this._slotContent) return raw('');
    let index = this._slotNames.indexOf(name);
    if (index === -1) index = this._slotNames.push(name) - 1;
    return raw(`<!--livets-slot:${this._slotNonce}:${index}-->`);
  }

  /** True if the parent passed non-empty content for slot `name`. */
  protected hasSlot(name: S = 'default' as S): boolean {
    const value = this._slotContent?.[name];
    return value !== undefined && value !== null && value !== false && String(value) !== '';
  }

  /** Replaces the props on a re-render by the parent (internal use). */
  _setChildProps(props: P & ChildKey): void {
    this.props = props;
  }

  /** Mounts the child synchronously, inside its parent's render (internal use). */
  _mountAsChild(snapshot: unknown): void {
    let result: unknown;
    try {
      result = this.mount();
      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>).then(undefined, () => {});
        throw new Error(
          `${this.constructor.name}.mount() must be synchronous: load data in the parent and pass it as props`
        );
      }
      if (snapshot !== undefined) this._restoreChildState(snapshot);
    } catch (error) {
      this._disposeResources();
      throw error;
    }
    this.metadata.mounted = true;
  }

  /**
   * Renders the child for its parent's markup (internal use): scopes its
   * `ts-on:` handlers to it, then fills its slots (whose handlers stay with
   * the parent) and marks its root element.
   */
  _renderAsChild(slots: Slots<S>): string {
    const path = this._getChildPath();
    const nonce = ++slotNonceCounter;
    const outerContent = this._slotContent;
    const outerNonce = this._slotNonce;
    this._slotContent = slots;
    this._slotNonce = nonce;
    this._slotNames = [];
    let out: string;
    try {
      out = this.renderOwn();
    } finally {
      this._slotContent = outerContent;
      this._slotNonce = outerNonce;
    }
    out = out.replace(EVENT_ATTR_VALUE, (match, prefix: string, dq?: string, sq?: string) => {
      const value = dq ?? sq ?? '';
      // '' is not a handler; '@...' was already scoped by a nested child
      if (value === '' || value.startsWith('@')) return match;
      const quote = dq !== undefined ? '"' : "'";
      return `${prefix}${quote}@${path}:${value}${quote}`;
    });
    const names = this._slotNames;
    out = out.replace(
      new RegExp(`<!--livets-slot:${nonce}:(\\d+)-->`, 'g'),
      (_m, index: string) => {
        const name = names[Number(index)] as S;
        return String(html`${slots[name]}`);
      }
    );
    return addRootAttributes(out, rest => {
      let attrs = ` data-livets-child="${escapeHtml(path)}"`;
      if (!/\sts-key\s*=/.test(rest)) attrs += ` ts-key="${escapeHtml(path)}"`;
      return attrs;
    });
  }

  private renderOwn(): string {
    if (!this.isMounted()) {
      throw new Error(`Cannot render unmounted child component ${this.getComponentId()}`);
    }
    return this._renderTracked();
  }
}

/**
 * Adds attributes to the first element of `markup`, or wraps it in a `<div>`
 * if it does not start with an element. `attrs` gets the root tag's
 * existing attribute text.
 */
function addRootAttributes(markup: string, attrs: (existing: string) => string): string {
  if (!ROOT_TAG.test(markup)) {
    return `<div${attrs('')}>${markup}</div>`;
  }
  // Function replacer so '$' sequences in values are never interpreted
  return markup.replace(ROOT_TAG, (_m, ws, tag, rest: string) =>
    rest.endsWith('/')
      ? `${ws}<${tag}${rest.slice(0, -1)}${attrs(rest)} />`
      : `${ws}<${tag}${rest}${attrs(rest)}>`
  );
}

/** True for the snapshot of a component that had children (see snapshotTree). */
function isSnapshotTree(
  saved: unknown
): saved is { state: unknown; children: Record<string, unknown> } {
  const tree = saved as { [TREE_MARKER]?: unknown; children?: unknown } | null;
  return (
    !!tree &&
    typeof tree === 'object' &&
    tree[TREE_MARKER] === 1 &&
    !!tree.children &&
    typeof tree.children === 'object'
  );
}

/** Same own enumerable keys, each value `Object.is` equal. */
function shallowEqual(a: LiveViewState, b: LiveViewState): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    key => Object.prototype.hasOwnProperty.call(b, key) && Object.is(a[key], b[key])
  );
}

/**
 * A same-origin path ("/a?b#c", not protocol-relative "//host" or "/\\host"),
 * or with `allowAbsolute` an absolute http(s) URL. No control characters.
 */
function isNavigationTarget(to: unknown, allowAbsolute: boolean): to is string {
  if (typeof to !== 'string' || to.length === 0 || to.length > 2048) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(to)) return false;
  if (/^\/(?![/\\])/.test(to)) return true;
  return allowAbsolute && /^https?:\/\/[^/\\]/i.test(to);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
