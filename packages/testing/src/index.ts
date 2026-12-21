/**
 * @magnusbag/livets-testing - test LiveTS components without a browser.
 *
 *   const view = await mount(Counter, { start: 0 });
 *   await view.event('increment');
 *   assert.match(view.html(), />1</);
 *
 * A TestView drives the real LiveView lifecycle the way LiveTSServer does:
 * mount → render, client events through the same allowlist and the same
 * per-component queue (handler → render → diff), renders requested by
 * setState outside an event (timers, pub/sub), hook pushes, navigation and
 * unmount. Patches come from the same differ the server uses (the Rust core
 * when it is installed). It is test-runner agnostic: failures are thrown as
 * ordinary errors.
 *
 * Development checks are always on in tests: payload and state schemas,
 * invariants and the pure-render check throw a LiveTSCheckError. explore()
 * runs random event sequences against them (see ./explore.ts).
 */

import {
  ComponentTaskQueue,
  EffectRuntime,
  EffectViolationError,
  InMemoryPubSub,
  Presence,
  StoreHub,
  buildPatchFrame,
  createRustEngine,
  type ComponentProps,
  type EffectsOptions,
  type EffectUse,
  type EffectViolation,
  type EventPayload,
  type LiveView,
  type LiveViewClock,
  type LiveViewHost,
  type UploadedFile,
  type LiveViewState,
  type NavigateFrame,
  type PubSubAdapter,
  type WirePatch
} from '@magnusbag/livets-core';
import { FakeClock } from './fake-clock';

export { FakeClock } from './fake-clock';
export {
  explore,
  assertExplore,
  TIME_STEP,
  type ExploreOptions,
  type ExploreResult,
  type ExploreFailure,
  type ExploreFailureKind,
  type ExploreStep
} from './explore';
export {
  arbitraryFromJsonSchema,
  standardJsonSchema,
  UnsupportedSchemaError
} from './json-schema-arbitrary';

/** A `this.pushEvent(name, payload)` that reached the client. */
export interface HookPush {
  name: string;
  payload: unknown;
}

export interface MountOptions {
  /**
   * Pub/sub adapter for `subscribe`/`broadcast`. Defaults to a new
   * InMemoryPubSub per view; pass one instance to several views to let them
   * talk to each other.
   */
  pubsub?: PubSubAdapter;
  /**
   * 'fake' (default): managed timers (`this.setTimeout`/`this.setInterval`)
   * only run on `view.advanceTime(ms)`. 'real': they use the global timers.
   */
  timers?: 'fake' | 'real';
  /**
   * A clock of your own for the managed timers (overrides `timers`); replay()
   * passes one that fires timers by number.
   */
  clock?: LiveViewClock;
  /**
   * Declared-effects configuration, as on the server: the adapters behind
   * `this.fx` (`db`, `resources`, `fetch`, so tests stub them), `mode`,
   * `production`, `strict`, `around`. Violations are not logged by default
   * (`log: false`); they fail the event instead, see `view.event()`.
   */
  effects?: EffectsOptions;
}

type ComponentClass<T extends LiveView> = new (props?: ComponentProps) => T;

// The Rust engine's diff is stateless, so one instance serves every view
let sharedEngine: ReturnType<typeof createRustEngine> | null = null;
function engine(): ReturnType<typeof createRustEngine> {
  if (sharedEngine === null) sharedEngine = createRustEngine();
  return sharedEngine;
}

/**
 * Constructs `Component` with `props`, mounts and renders it, and returns a
 * TestView joined as if a client had connected. Throws whatever `mount()` or
 * the first `render()` throws.
 */
export async function mount<T extends LiveView>(
  Component: ComponentClass<T>,
  props: ComponentProps = {},
  options: MountOptions = {}
): Promise<TestView<T>> {
  const view = new TestView(new Component(props), options);
  await view._mountAndRender();
  return view;
}

export class TestView<T extends LiveView = LiveView> {
  /** The component instance under test. */
  readonly component: T;
  /** The fake clock, or undefined with `timers: 'real'`. */
  readonly clock?: FakeClock;
  readonly pubsub: PubSubAdapter;
  /** Shared stores of this view (global stores sync with other views over `pubsub`). */
  private readonly stores: StoreHub;
  /** Presence tracker of this view (entries sync with other views over `pubsub`). */
  private readonly presence: Presence;

  private readonly componentId: string;
  private readonly queue = new ComponentTaskQueue();
  private currentHtml = '';
  private lastPatches: WirePatch[] = [];
  private readonly pushes: HookPush[] = [];
  private readonly navigations: NavigateFrame[] = [];
  /** Hook pushes made during the running event (sent after its patches). */
  private pushBuffer?: HookPush[];
  private joined = false;
  private inEvent = false;
  private renderPending = false;
  private backgroundErrors: unknown[] = [];
  private readonly effectRuntime: EffectRuntime;
  private readonly effectUses: EffectUse[] = [];
  private readonly effectViolations: EffectViolation[] = [];
  /** Violations not yet thrown to the test (enforce mode). */
  private unreportedViolations: EffectViolation[] = [];
  /** Index into effectUses where the last event started. */
  private lastEventStart = 0;
  private lastEventEnd = 0;

  constructor(component: T, options: MountOptions = {}) {
    this.component = component;
    this.componentId = component.getComponentId();
    // Schemas, invariants and the pure-render check always run in tests
    component._setChecks(true);
    this.pubsub = options.pubsub ?? new InMemoryPubSub();
    let clock = options.clock;
    if (!clock && (options.timers ?? 'fake') === 'fake') clock = new FakeClock();
    if (clock instanceof FakeClock) this.clock = clock;
    const effects = options.effects ?? {};
    this.effectRuntime = new EffectRuntime({
      log: false,
      ...effects,
      onEffect: use => {
        this.effectUses.push(use);
        effects.onEffect?.(use);
      },
      onViolation: violation => {
        this.effectViolations.push(violation);
        if (violation.blocked) this.unreportedViolations.push(violation);
        effects.onViolation?.(violation);
      }
    });
    this.stores = new StoreHub({
      pubsub: this.pubsub,
      stateTtlMs: 24 * 60 * 60 * 1000,
      idleMs: 30 * 60 * 1000
    });
    this.presence = new Presence(this.pubsub);
    const host: LiveViewHost = {
      requestRender: () => this.requestRender(),
      pubsub: this.pubsub,
      stores: this.stores,
      presence: this.presence,
      clock,
      effects: this.effectRuntime
    };
    component._attachHost(host);
    component._setHookPushSink((name, payload) => this.onHookPush(name, payload));
  }

  /** @internal Used by mount() and replay(); `beforeRender` runs after mount(). */
  async _mountAndRender(beforeRender?: () => void): Promise<void> {
    try {
      await this.component._mount();
    } catch (e) {
      this.forgetViolation(e);
      throw e;
    }
    try {
      beforeRender?.();
      this.currentHtml = this.component._render();
      // A violation mount() caught and swallowed still fails the mount
      this.throwUnreportedViolation();
    } catch (e) {
      this.forgetViolation(e);
      await this.component._unmount().catch(() => {});
      throw e;
    }
    // A navigate()/redirect() from mount() is not sent by the server either
    this.component._takeNavigation();
    this.joined = true;
  }

  // ===== Inspecting =====

  /**
   * The component's HTML as the client has it now: the root element carries
   * `data-livets-id`, like the server-rendered page.
   */
  html(): string {
    return this.currentHtml;
  }

  /** The component's current state (read-only snapshot). */
  get state(): Readonly<LiveViewState> {
    return Object.freeze({ ...(this.component as unknown as { state: LiveViewState }).state });
  }

  /**
   * Patches sent by the last render (event or server-initiated), as
   * `[op, target, ...args]` tuples of wire protocol v2. Empty if that render
   * changed nothing.
   */
  patches(): WirePatch[] {
    return this.lastPatches.map(p => [...p] as WirePatch);
  }

  /** Every hook push (`this.pushEvent`) the client received, oldest first. */
  pushed(): HookPush[] {
    return this.pushes.map(p => ({ ...p }));
  }

  /** Target of the last `navigate()`/`redirect()`, if any. */
  navigatedTo(): string | undefined {
    return this.navigation()?.to;
  }

  /** The last navigation frame: `{ to, kind: 'live' | 'full', replace? }`. */
  navigation(): NavigateFrame | undefined {
    const last = this.navigations[this.navigations.length - 1];
    return last && { ...last };
  }

  // ===== Effects =====

  /**
   * The distinct effects the last `view.event()` used, in order of first
   * use: through `this.fx`, ambiently (global fetch, fs, ...) and through
   * LiveView's own timers and pub/sub. Includes undeclared ones that were
   * blocked. E.g. `['db:todos.write', 'net:api.example.com']`.
   */
  effects(): string[] {
    const uses = this.effectUses.slice(this.lastEventStart, this.lastEventEnd);
    return [...new Set(uses.map(u => u.effect))];
  }

  /** Every effect use recorded since mount (all phases), oldest first. */
  effectLog(): EffectUse[] {
    return this.effectUses.map(u => ({ ...u }));
  }

  /** Every undeclared effect since mount, blocked or (report mode) not. */
  violations(): EffectViolation[] {
    return this.effectViolations.map(v => ({ ...v }));
  }

  /** True if `event` is an allowed (declared) event handler of the component. */
  canHandle(event: string): boolean {
    return this.component.canHandleEvent(event);
  }

  isMounted(): boolean {
    return this.component.isMounted();
  }

  // ===== Driving =====

  /**
   * Sends a client event, like a `ts-on:*` binding or a hook's pushEvent:
   * queued behind earlier work of this component, then handler → render →
   * diff. Resolves once it and any renders it triggered have finished.
   *
   * Unlike the server, which logs and ignores, this throws when `name` is
   * not a declared event handler, and rethrows errors from the handler.
   */
  async event(name: string, payload?: unknown): Promise<void> {
    if (!this.joined) {
      throw new Error(`Cannot send event '${name}': the component is unmounted`);
    }
    if (!this.component.canHandleEvent(name)) {
      throw new Error(
        `Event '${name}' is not a declared event handler of ${this.component.constructor.name} ` +
          `(use @Event(), static events or this.on())`
      );
    }
    let failure: { error: unknown } | undefined;
    await this.queue.enqueue(this.componentId, `event '${name}'`, async () => {
      this.lastEventStart = this.effectUses.length;
      try {
        await this.runEvent(name, (payload ?? {}) as EventPayload);
      } catch (error) {
        failure = { error };
      } finally {
        this.lastEventEnd = this.effectUses.length;
      }
    });
    if (failure) {
      this.forgetViolation(failure.error);
      throw failure.error;
    }
    // A violation the handler caught and swallowed still fails the event
    this.throwUnreportedViolation();
    await this.settle();
  }

  /**
   * Runs `handleUpload(name, files)` the way the server does after an upload
   * completes: queued, then render → diff. Rethrows errors from the handler.
   */
  async upload(name: string, files: UploadedFile[]): Promise<void> {
    if (!this.joined) {
      throw new Error(`Cannot upload '${name}': the component is unmounted`);
    }
    const handler = this.component.handleUpload;
    if (typeof handler !== 'function') {
      throw new Error(`${this.component.constructor.name} has no handleUpload() method`);
    }
    let failure: { error: unknown } | undefined;
    await this.queue.enqueue(this.componentId, `upload '${name}'`, async () => {
      try {
        await this.runEvent(name, {} as EventPayload, () =>
          handler.call(this.component, name, files)
        );
      } catch (error) {
        failure = { error };
      }
    });
    if (failure) throw failure.error;
    await this.settle();
  }

  /** Publishes on this view's pub/sub, then waits for the renders it caused. */
  async broadcast(topic: string, payload: unknown): Promise<void> {
    await this.pubsub.publish(topic, payload);
    await this.settle();
  }

  /**
   * Moves the fake clock forward by `ms`, running every managed timer that
   * falls due in order, and waits for the renders they cause after each one.
   */
  async advanceTime(ms: number): Promise<void> {
    const clock = this.clock;
    if (!clock) throw new Error("advanceTime() needs fake timers (mount option timers: 'fake')");
    const until = clock.now() + Math.max(0, ms);
    for (let fn = clock.takeNextDue(until); fn; fn = clock.takeNextDue(until)) {
      fn();
      await this.settle();
    }
    await this.settle();
  }

  /**
   * Waits until no render or hook push is pending for the component (e.g.
   * after an async callback that calls setState). Throws the first error a
   * server-initiated render hit since the last call.
   */
  async settle(): Promise<void> {
    do {
      await new Promise<void>(resolve => setImmediate(resolve));
      await this.queue.idle(this.componentId);
    } while (this.renderPending || this.queue.isBusy(this.componentId));
    const [first] = this.backgroundErrors;
    this.backgroundErrors = [];
    if (first !== undefined) {
      this.forgetViolation(first);
      throw first;
    }
    // Undeclared effects in timers and pub/sub handlers (whose errors are only logged)
    this.throwUnreportedViolation();
  }

  /** Throws the oldest blocked violation not yet surfaced to the test. */
  private throwUnreportedViolation(): void {
    const [violation] = this.unreportedViolations;
    if (!violation) return;
    this.unreportedViolations = [];
    throw new EffectViolationError(violation, this.effectRuntime.production);
  }

  /** `error` was thrown to the test already: do not throw its violation again. */
  private forgetViolation(error: unknown): void {
    if (error instanceof EffectViolationError) {
      this.unreportedViolations = this.unreportedViolations.filter(v => v !== error.violation);
    }
  }

  /** Unmounts the component like the server does when a client leaves. */
  async unmount(): Promise<void> {
    if (!this.joined && !this.component.isMounted()) return;
    this.joined = false;
    await this.queue.idle(this.componentId);
    try {
      await this.component._unmount();
    } finally {
      this.component._disposeResources();
      await this.stores.close();
      this.presence.close();
    }
  }

  // ===== Server behaviour (mirrors LiveTSServer) =====

  private async runEvent(
    name: string,
    payload: EventPayload,
    run: () => void | Promise<void> = () => this.component.handleEvent(name, payload)
  ): Promise<void> {
    if (!this.joined) return;
    const buffer: HookPush[] = [];
    this.pushBuffer = buffer;
    this.inEvent = true;
    try {
      await Promise.resolve(run());
      this.applyRender(this.component._render());
    } catch (error) {
      this.component._takeNavigation(); // a failed handler does not navigate
      throw error;
    } finally {
      this.inEvent = false;
      this.pushBuffer = undefined;
      // Hook pushes are delivered after the event's patches
      if (this.joined) this.pushes.push(...buffer);
    }
    this.flushNavigation();
  }

  private requestRender(): void {
    if (this.inEvent || !this.joined || this.renderPending) return;
    this.renderPending = true;
    queueMicrotask(() => {
      void this.queue.enqueue(
        this.componentId,
        'server render',
        async () => {
          this.renderPending = false;
          if (!this.joined || !this.component.isMounted()) return;
          this.applyRender(this.component._render());
          this.flushNavigation();
        },
        error => {
          this.renderPending = false;
          this.backgroundErrors.push(error);
        }
      );
    });
  }

  private onHookPush(name: string, payload: unknown): void {
    if (typeof name !== 'string' || name === '') {
      throw new Error('pushEvent: event name must be a non-empty string');
    }
    // JSON round-trip: the client only ever sees what survives the wire
    const push: HookPush = { name, payload: toWire(payload) };
    if (this.pushBuffer) {
      this.pushBuffer.push(push);
      return;
    }
    // Not joined (during mount, after unmount): the server drops it too
    if (!this.joined) return;
    queueMicrotask(() => {
      void this.queue.enqueue(this.componentId, 'hook push', async () => {
        if (this.joined) this.pushes.push(push);
      });
    });
  }

  private applyRender(newHtml: string): void {
    const frame = buildPatchFrame(engine(), this.componentId, this.currentHtml, newHtml);
    this.currentHtml = newHtml;
    this.lastPatches = frame ? (JSON.parse(frame) as [string, string, WirePatch[]])[2] : [];
  }

  private flushNavigation(): void {
    const nav = this.component._takeNavigation();
    if (nav) this.navigations.push(nav);
  }
}

function toWire(payload: unknown): unknown {
  if (payload === undefined) return null;
  return JSON.parse(JSON.stringify(payload)) as unknown;
}

export {
  replay,
  assertReplays,
  loadTrace,
  describeInput,
  diffValues,
  ReplayClock,
  ReplayPubSub,
  type ReplayOptions,
  type ReplayResult,
  type Divergence,
  type DivergenceKind,
  type TraceSource
} from './replay';
export type { TraceRecord } from '@magnusbag/livets-core';
export { toRegressionTest, type RegressionTestOptions } from './regression';
