/**
 * Session replay: runs a recorded trace (LiveTSServer `record` option)
 * through the real mount()/TestView path and reports the first step where
 * the component behaves differently from the recording.
 * Design: docs/design/session-replay.md.
 */

import { readFileSync } from 'fs';
import {
  checksumHtml,
  checksumState,
  installNondeterminismGuard,
  isTraceInput,
  normalizeHtml,
  parseTrace,
  stableStringify,
  LIVETS_VERSION,
  REDACTED,
  _setNondeterminismWarningSink,
  type CheckRecord,
  type ComponentProps,
  type TraceErrorRecord,
  type EventPayload,
  type InputTap,
  type LiveView,
  type LiveViewClock,
  type PubSubAdapter,
  type PubSubHandler,
  type TimerHandle,
  type TraceHeader,
  type TraceInput,
  type TraceRecord,
  type UploadedFile
} from '@magnusbag/livets-core';
import { TestView } from './index';

type ComponentClass = new (props?: ComponentProps) => LiveView<any, any>;

export interface ReplayOptions {
  /**
   * The component class(es) to replay with, matched by class name against
   * the trace header. With exactly one class it is used whatever its name
   * (e.g. a subclass with a planted bug or a fix).
   */
  components: ComponentClass[] | Record<string, ComponentClass> | ComponentClass;
  /**
   * Payload for an input whose recorded payload was redacted. Without it,
   * replay stops at the first redacted input (divergence kind 'redacted').
   */
  fillRedacted?: (input: TraceInput) => unknown;
  /**
   * 'check' (default): stop at the first divergence. 'rebaseline': run every
   * step and return the trace with the current code's checks
   * (`ReplayResult.records`), as toRegressionTest() does.
   */
  mode?: 'check' | 'rebaseline';
  /** Also print warnings (dev guard, fallbacks) with console.warn. Default false. */
  verbose?: boolean;
}

export type DivergenceKind =
  | 'state'
  | 'html'
  | 'error'
  | 'missing-error'
  | 'timer'
  | 'component'
  | 'redacted';

export interface Divergence {
  /** seq of the input step that diverged. */
  seq: number;
  /** 1-based position of the step among the trace's inputs. */
  step: number;
  input: TraceInput;
  kind: DivergenceKind;
  /** Human-readable, starts with "Step <seq> (<input>):". */
  message: string;
  /** Field-by-field (state) or first differing line (HTML), when known. */
  diff?: string;
  /** The error the replay threw at this step, if any. */
  error?: unknown;
}

export interface ReplayResult {
  ok: boolean;
  /** Input steps replayed (including the diverging one). */
  steps: number;
  divergence?: Divergence;
  /** Notes that did not stop the replay: version mismatch, overlap, fallbacks, guard warnings. */
  warnings: string[];
  header: TraceHeader;
  /** The view after the last step replayed (undefined if mount failed). */
  view?: TestView;
  /** mode 'rebaseline': the trace with checks from this replay. */
  records?: TraceRecord[];
}

/** A trace file path, its JSONL text, or parsed records. */
export type TraceSource = string | TraceRecord[];

/** Reads a trace from a path, JSONL text or records. */
export function loadTrace(source: TraceSource): TraceRecord[] {
  if (Array.isArray(source)) return source;
  const text = source.trimStart().startsWith('{') ? source : readFileSync(source, 'utf8');
  return parseTrace(text);
}

/**
 * Replays a session trace and reports the first divergence.
 *
 * ```ts
 * const result = await replay('.livets/traces/<id>.jsonl', { components: [Counter] });
 * assert.ok(result.ok, result.divergence?.message);
 * ```
 */
export async function replay(source: TraceSource, options: ReplayOptions): Promise<ReplayResult> {
  const records = loadTrace(source);
  const header = records[0] as TraceHeader;
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
    if (options.verbose) console.warn(message);
  };
  if (header.livets !== LIVETS_VERSION) {
    warn(`Trace was recorded with LiveTS ${header.livets}; replaying with ${LIVETS_VERSION}`);
  }

  installNondeterminismGuard();
  _setNondeterminismWarningSink(warn);
  try {
    return await new Replayer(records, header, options, warn).run(warnings);
  } finally {
    _setNondeterminismWarningSink();
  }
}

/** Like replay(), but throws an Error with the divergence message. */
export async function assertReplays(
  source: TraceSource,
  options: ReplayOptions
): Promise<ReplayResult> {
  const result = await replay(source, options);
  if (!result.ok) {
    const error = new Error(result.divergence!.message);
    (error as Error & { divergence?: Divergence }).divergence = result.divergence;
    throw error;
  }
  return result;
}

// ---------------------------------------------------------------------------

interface Step {
  input: TraceInput;
  check?: CheckRecord;
  error?: TraceErrorRecord;
  values: { k: string; v: unknown }[];
}

function groupSteps(records: TraceRecord[]): { steps: Step[]; truncated: boolean } {
  const steps: Step[] = [];
  const bySeq = new Map<number, Step>();
  let truncated = false;
  for (const record of records) {
    if (isTraceInput(record)) {
      const step: Step = { input: record, values: [] };
      steps.push(step);
      bySeq.set(record.seq, step);
    } else if (record.t === 'nd') {
      bySeq.get(record.seq)?.values.push({ k: record.k, v: record.v });
    } else if (record.t === 'check') {
      const step = bySeq.get(record.seq);
      if (step) step.check = record;
    } else if (record.t === 'error') {
      const step = bySeq.get(record.seq);
      if (step) step.error = record;
    } else if (record.t === 'truncated') {
      truncated = true;
    }
  }
  steps.sort((a, b) => a.input.seq - b.input.seq);
  return { steps, truncated };
}

class Replayer {
  private readonly clock = new ReplayClock();
  private readonly pubsub = new ReplayPubSub();
  private readonly tap: ReplayTap;
  private view?: TestView;
  private component?: LiveView<any, any>;
  private callbackErrors: unknown[] = [];
  private callbackPromises: Promise<unknown>[] = [];
  private readonly rebaselined: TraceRecord[] = [];
  private firstDivergence?: Divergence;

  constructor(
    private readonly records: TraceRecord[],
    private readonly header: TraceHeader,
    private readonly options: ReplayOptions,
    private readonly warn: (message: string) => void
  ) {
    this.tap = new ReplayTap(this.clock, Date.parse(header.startedAt) || 0, warn, {
      onCallback: promise => this.callbackPromises.push(promise),
      onError: error => this.callbackErrors.push(error)
    });
  }

  async run(warnings: string[]): Promise<ReplayResult> {
    const { steps, truncated } = groupSteps(this.records);
    const rebaseline = this.options.mode === 'rebaseline';
    if (truncated) this.warn('Trace was truncated (maxBytes); replaying the steps before it');
    const result = (n: number, divergence?: Divergence): ReplayResult => ({
      ok: divergence === undefined,
      steps: n,
      ...(divergence ? { divergence } : {}),
      warnings,
      header: this.header,
      ...(this.view ? { view: this.view } : {}),
      ...(rebaseline ? { records: this.rebaselinedTrace() } : {})
    });

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const n = i + 1;
      const divergence = await this.runStep(step, n);
      if (divergence) {
        if (!rebaseline) return result(n, divergence);
        this.firstDivergence ??= divergence;
        if (divergence.kind === 'component' || divergence.kind === 'redacted') {
          return result(n, divergence);
        }
      }
      if (step.input.t === 'unmount') return result(n, this.firstDivergence);
    }
    return result(steps.length, this.firstDivergence);
  }

  /** Runs one input and compares; returns a divergence or undefined. */
  private async runStep(step: Step, n: number): Promise<Divergence | undefined> {
    const input = step.input;
    const diverge = (kind: DivergenceKind, detail: string, extra: Partial<Divergence> = {}) => {
      const diff = extra.diff;
      return {
        seq: input.seq,
        step: n,
        input,
        kind,
        message: `Step ${input.seq} (${describeInput(input)}): ${detail}${diff ? `\n${diff}` : ''}`,
        ...extra
      } satisfies Divergence;
    };
    if (input.overlap) {
      this.warn(
        `Step ${input.seq} (${describeInput(input)}) overlapped an async step in the recording; replayed after it`
      );
    }

    let payload: unknown = (input as { payload?: unknown }).payload;
    if (input.redacted) {
      if (!this.options.fillRedacted) {
        return diverge(
          'redacted',
          'the recorded input was redacted, so it cannot be replayed as recorded. ' +
            'Pass fillRedacted(input) to supply a payload.'
        );
      }
      payload = this.options.fillRedacted(input);
    }

    this.clock.time = input.ts;
    this.tap.beginStep(input.seq, step.values);
    this.rebaselined.push(input);
    this.callbackErrors = [];
    this.callbackPromises = [];

    let thrown: { error: unknown } | undefined;
    try {
      switch (input.t) {
        case 'mount': {
          const Component = this.resolveComponent();
          if (typeof Component === 'string') return diverge('component', Component);
          const component = new Component({ ...(input.props as ComponentProps) });
          component._adoptComponentId(this.header.componentId);
          component._setInputTap(this.tap);
          this.component = component;
          const view = new TestView(component, { clock: this.clock, pubsub: this.pubsub });
          this.view = view;
          await view._mountAndRender(() => {
            if (input.restore !== undefined) component._restoreState(input.restore);
          });
          await view.settle();
          break;
        }
        case 'event':
          await this.requireView().event(input.name, payload as EventPayload);
          break;
        case 'timer': {
          const fired = this.clock.fire(input.timer);
          if (!fired) {
            return diverge(
              'timer',
              `managed timer #${input.timer} is not pending in the replay (it was cleared, ` +
                `never created, or the component now creates its timers in another order)`
            );
          }
          await this.settleCallbacks();
          break;
        }
        case 'message':
          this.pubsub.deliver(input.topic, payload);
          await this.settleCallbacks();
          break;
        case 'upload': {
          const files: UploadedFile[] = input.files.map(f => ({
            name: f.name,
            size: f.size,
            type: f.type,
            path: ''
          }));
          await this.requireView().upload(input.name, files);
          break;
        }
        case 'unmount':
          await this.requireView().unmount();
          break;
      }
    } catch (error) {
      thrown = { error };
    }
    if (!thrown && this.callbackErrors.length > 0) thrown = { error: this.callbackErrors[0] };

    // ----- Compare with the recording -----
    if (thrown) {
      this.rebaselined.push(errorRecord(input.seq, thrown.error));
      if (!step.error) {
        return diverge(
          'error',
          `the replay threw, the recording did not: ${errorText(thrown.error)}`,
          {
            error: thrown.error
          }
        );
      }
      if (step.error.message !== errorMessage(thrown.error)) {
        this.warn(
          `Step ${input.seq}: recorded error "${step.error.message}", replay threw "${errorMessage(thrown.error)}"`
        );
      }
      return undefined;
    }
    if (input.t === 'unmount') {
      if (step.error) {
        return diverge(
          'missing-error',
          `the recording threw "${step.error.message}", the replay did not`
        );
      }
      return undefined;
    }

    const actualState = this.component!._getStateForTrace();
    const html = this.view?.html() ?? '';
    // A step that threw in the recording has no check; keep the HTML check for steps that render
    const renders = input.t === 'mount' || input.t === 'event' || input.t === 'upload';
    this.pushCheck(
      input,
      step.check ?? (renders ? { t: 'check', seq: input.seq, sh: '', hh: '' } : undefined),
      actualState,
      html
    );
    if (step.error) {
      return diverge(
        'missing-error',
        `the recording threw "${step.error.message}", the replay did not`
      );
    }
    const check = step.check;
    if (!check) return undefined;

    if (checksumState(actualState) !== check.sh) {
      const diff =
        check.state !== undefined
          ? diffValues(check.state, JSON.parse(stableStringify(actualState)) as unknown)
          : undefined;
      return diverge(
        'state',
        diff
          ? 'state differs from the recording'
          : 'state checksum differs from the recording (record with snapshots: "state" to see a diff)',
        diff ? { diff } : {}
      );
    }
    if (check.hh !== undefined && checksumHtml(html) !== check.hh) {
      const diff =
        check.html !== undefined
          ? diffLines(check.html, normalizeHtml(html))
          : `  replay HTML: ${truncate(normalizeHtml(html), 400)}`;
      return diverge('html', 'rendered HTML differs from the recording (state matches)', { diff });
    }
    return undefined;
  }

  private pushCheck(
    input: TraceInput,
    recorded: CheckRecord | undefined,
    state?: unknown,
    html?: string
  ): void {
    if (state === undefined) return;
    const record: CheckRecord = { t: 'check', seq: input.seq, sh: checksumState(state) };
    if (recorded?.hh !== undefined && html !== undefined) record.hh = checksumHtml(html);
    if (recorded?.state !== undefined || recorded === undefined) {
      record.state = JSON.parse(stableStringify(state)) as unknown;
    }
    if (recorded?.html !== undefined && html !== undefined) record.html = normalizeHtml(html);
    this.rebaselined.push(record);
  }

  private rebaselinedTrace(): TraceRecord[] {
    const out: TraceRecord[] = [this.header];
    // Keep the recorded nondeterministic values: they are inputs
    const nd = this.records.filter(r => r.t === 'nd');
    for (const record of this.rebaselined) {
      out.push(record);
      if (isTraceInput(record)) out.push(...nd.filter(v => v.t === 'nd' && v.seq === record.seq));
    }
    return out;
  }

  /** Waits for timer/message callbacks (sync or async) and the renders they caused. */
  private async settleCallbacks(): Promise<void> {
    await Promise.allSettled(this.callbackPromises);
    await this.requireView().settle();
  }

  private requireView(): TestView {
    if (!this.view) throw new Error('The trace has no mount record before its first input');
    return this.view;
  }

  private resolveComponent(): ComponentClass | string {
    const given = this.options.components;
    let list: ComponentClass[];
    if (typeof given === 'function') list = [given];
    else list = Array.isArray(given) ? given : Object.values(given);
    if (list.length === 1) return list[0]!;
    const byName =
      !Array.isArray(given) && typeof given !== 'function'
        ? given[this.header.component]
        : list.find(c => c.name === this.header.component);
    return (
      byName ??
      `the trace is of component ${this.header.component}, which is not among options.components ` +
        `(${list.map(c => c.name).join(', ') || 'none'})`
    );
  }
}

// ---------------------------------------------------------------------------
// Replay clock, pub/sub and nondeterminism
// ---------------------------------------------------------------------------

interface ReplayTimer {
  fn: () => void;
  interval: boolean;
}

/**
 * Managed-timer clock that never fires on its own: replay fires timer #n
 * (creation order, like the recorder numbers them) when the trace says so.
 */
export class ReplayClock implements LiveViewClock {
  /** Virtual ms since the trace started (the current step's `ts`). */
  time = 0;
  private created = 0;
  private readonly timers = new Map<number, ReplayTimer>();

  setTimeout(fn: () => void): TimerHandle {
    return this.add(fn, false);
  }

  setInterval(fn: () => void): TimerHandle {
    return this.add(fn, true);
  }

  clear(handle: TimerHandle): void {
    const id = (handle as unknown as { replayTimer?: number } | undefined)?.replayTimer;
    if (typeof id === 'number') this.timers.delete(id);
  }

  /** Fires timer `index`; false if it is not pending. */
  fire(index: number): boolean {
    const timer = this.timers.get(index);
    if (!timer) return false;
    if (!timer.interval) this.timers.delete(index);
    timer.fn();
    return true;
  }

  private add(fn: () => void, interval: boolean): TimerHandle {
    const id = ++this.created;
    this.timers.set(id, { fn, interval });
    return { replayTimer: id } as unknown as TimerHandle;
  }
}

/**
 * Pub/sub for replay: the component's own broadcasts are not delivered (what
 * came back to it was recorded as `message` inputs); `deliver()` plays a
 * recorded message to its handlers.
 */
export class ReplayPubSub implements PubSubAdapter {
  readonly published: { topic: string; payload: unknown }[] = [];
  private readonly topics = new Map<string, Set<PubSubHandler>>();

  publish(topic: string, payload: unknown): void {
    this.published.push({ topic, payload });
  }

  subscribe(topic: string, handler: PubSubHandler): () => void {
    let set = this.topics.get(topic);
    if (!set) {
      set = new Set();
      this.topics.set(topic, set);
    }
    set.add(handler);
    return () => {
      set!.delete(handler);
    };
  }

  deliver(topic: string, payload: unknown): void {
    for (const handler of [...(this.topics.get(topic) ?? [])]) {
      void handler(payload, topic);
    }
  }
}

class ReplayTap implements InputTap {
  private values: { k: string; v: unknown }[] = [];
  private seq = 0;
  private seed = 0x2545f491;
  private ids = 0;

  constructor(
    private readonly clock: ReplayClock,
    private readonly startedAt: number,
    private readonly warn: (message: string) => void,
    private readonly hooks: {
      onCallback: (promise: Promise<unknown>) => void;
      onError: (error: unknown) => void;
    }
  ) {}

  beginStep(seq: number, values: { k: string; v: unknown }[]): void {
    this.seq = seq;
    this.values = [...values];
  }

  value<T>(kind: string, produce: () => T): T {
    void produce;
    const i = this.values.findIndex(v => v.k === kind);
    if (i >= 0) {
      const [{ v }] = this.values.splice(i, 1) as [{ k: string; v: unknown }];
      if (v === REDACTED)
        this.warn(`Step ${this.seq}: recorded ctx value of kind '${kind}' was redacted`);
      return v as T;
    }
    this.warn(
      `Step ${this.seq}: the component asked for a '${kind}' value the recording does not have; using a deterministic stand-in`
    );
    return this.fallback(kind) as T;
  }

  timer(_index: number, run: () => void | Promise<void>): void | Promise<void> {
    return this.capture(run);
  }

  message(
    _topic: string,
    _payload: unknown,
    run: () => void | Promise<void>
  ): void | Promise<void> {
    return this.capture(run);
  }

  private capture(run: () => void | Promise<void>): void | Promise<void> {
    let result: void | Promise<void>;
    try {
      result = run();
    } catch (error) {
      this.hooks.onError(error);
      throw error;
    }
    if (result && typeof (result as Promise<void>).then === 'function') {
      const tracked = Promise.resolve(result).catch(error => {
        this.hooks.onError(error);
        throw error;
      });
      this.hooks.onCallback(tracked.catch(() => {}));
      return tracked;
    }
    return result;
  }

  private fallback(kind: string): unknown {
    switch (kind) {
      case 'now':
        return this.startedAt + this.clock.time;
      case 'random': {
        // mulberry32
        let t = (this.seed = (this.seed + 0x6d2b79f5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      }
      case 'id':
        return `00000000-0000-4000-8000-${String(++this.ids).padStart(12, '0')}`;
      default:
        return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Diffs and descriptions
// ---------------------------------------------------------------------------

/** One-line description of an input, e.g. "event 'increment'". */
export function describeInput(input: TraceInput): string {
  switch (input.t) {
    case 'mount':
      return 'mount';
    case 'event':
      return `event '${input.name}'`;
    case 'timer':
      return `timer #${input.timer}`;
    case 'message':
      return `message on '${input.topic}'`;
    case 'upload':
      return `upload '${input.name}'`;
    case 'unmount':
      return 'unmount';
  }
}

/** Field-by-field differences, e.g. "  count: recorded 2, replay 3". */
export function diffValues(
  recorded: unknown,
  actual: unknown,
  path = '',
  out: string[] = []
): string {
  if (out.length >= 20) return out.join('\n');
  if (recorded === REDACTED) return out.join('\n');
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (isObj(recorded) && isObj(actual)) {
    for (const key of new Set([...Object.keys(recorded), ...Object.keys(actual)])) {
      diffValues(recorded[key], actual[key], path ? `${path}.${key}` : key, out);
    }
  } else if (
    Array.isArray(recorded) &&
    Array.isArray(actual) &&
    recorded.length === actual.length
  ) {
    recorded.forEach((v, i) => diffValues(v, actual[i], `${path}[${i}]`, out));
  } else if (stableStringify(recorded) !== stableStringify(actual)) {
    out.push(`  ${path || '(state)'}: recorded ${show(recorded)}, replay ${show(actual)}`);
  }
  return out.join('\n');
}

function diffLines(recorded: string, actual: string): string {
  const a = recorded.split('\n');
  const b = actual.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `  line ${i + 1}\n  recorded: ${truncate(a[i] ?? '(none)', 300)}\n  replay:   ${truncate(b[i] ?? '(none)', 300)}`;
    }
  }
  return '';
}

function show(value: unknown): string {
  return value === undefined ? 'undefined' : truncate(JSON.stringify(value), 200);
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function errorRecord(seq: number, error: unknown): TraceErrorRecord {
  return { t: 'error', seq, message: errorMessage(error) };
}
