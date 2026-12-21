/**
 * explore(): random event sequences against a component's invariants.
 *
 *   const result = await explore(Counter, { runs: 200, maxSteps: 20, seed: 42 });
 *   if (!result.ok) console.log(result.report());
 *
 * Each run mounts the component with mount() (fake clock, real differ, all
 * development checks on), sends a random sequence of its @Event() handlers
 * with payloads drawn from their `@Event({ payload })` schemas, and fails on
 * any LiveTSCheckError (payload/state schema, invariant, impure render) or
 * error a handler throws. fast-check shrinks a failing sequence to a minimal
 * one, which is replayed once more to record the states around the failing
 * step. See docs/design/state-machines.md.
 */

import fc from 'fast-check';
import {
  isLiveTSCheckError,
  type ComponentProps,
  type LiveView,
  type StandardSchemaV1
} from '@magnusbag/livets-core';
import { mount, type MountOptions } from './index';
import {
  arbitraryFromJsonSchema,
  standardJsonSchema,
  UnsupportedSchemaError
} from './json-schema-arbitrary';

/**
 * One step of a sequence: a client event and its payload. Time steps are
 * `{ event: '@time', payload: { ms } }` (`@Event` rejects names starting with
 * `@`, so this never collides with a handler).
 */
export interface ExploreStep {
  event: string;
  payload: unknown;
}

/** Name of the time step (moves the fake clock by `payload.ms`). */
export const TIME_STEP = '@time';

export interface ExploreOptions {
  /** Sequences to try (default 100). */
  runs?: number;
  /** Longest sequence (default 20). */
  maxSteps?: number;
  /** Seed for reproducible runs; a failure report always prints the seed it used. */
  seed?: number;
  /** Props passed to every mount (default `{}`). */
  props?: ComponentProps;
  /** Only send these events (default: every declared handler). */
  events?: string[];
  /**
   * Payload generators by event name; they override the schema. Needed for a
   * schema without Standard JSON Schema support, or to steer generation.
   */
  payloads?: Record<string, fc.Arbitrary<unknown>>;
  /**
   * Also mix in `@time` steps that move the fake clock by 1..`maxMs` ms, so
   * timers (`this.setTimeout`/`this.setInterval`) fire. Off by default.
   */
  time?: { maxMs?: number };
  /** Mount options other than timers (the explorer always uses the fake clock). */
  mount?: Omit<MountOptions, 'timers'>;
  /** Silence console output from the component while exploring (default true). */
  quiet?: boolean;
}

export type ExploreFailureKind = 'payload' | 'state' | 'invariant' | 'impure-render' | 'error';

/** A minimal failing sequence. Plain JSON except `error`. */
export interface ExploreFailure {
  component: string;
  /** What failed: a check kind, or `error` for an exception from a handler or mount(). */
  kind: ExploreFailureKind;
  /** Name of the broken invariant (kind `invariant`). */
  invariant?: string;
  /** The error message. */
  message: string;
  /** The shrunk sequence; the last step is the one that failed. Empty if mount() failed. */
  steps: ExploreStep[];
  /** State before the failing step (undefined if mount() failed). */
  stateBefore: unknown;
  /** State after the failing step. */
  stateAfter: unknown;
  /** Seed that reproduces the failure with the same options. */
  seed: number;
  /** The error itself (not serialised). */
  error: unknown;
}

export interface ExploreResult {
  ok: boolean;
  component: string;
  seed: number;
  /** Sequences run, including those tried while shrinking. */
  runs: number;
  failure?: ExploreFailure;
  /** Readable summary: steps, states and a test that replays the failure. */
  report(): string;
  /** JSON-safe form: `{ ok, component, seed, runs, failure? }` (without `error`). */
  toJSON(): unknown;
}

type ComponentClass<T extends LiveView> = new (props?: ComponentProps) => T;

interface StepFailure {
  index: number;
  error: unknown;
  stateBefore: unknown;
  stateAfter: unknown;
}

/** Runs random event sequences against `Component`; see the module comment. */
export async function explore<T extends LiveView>(
  Component: ComponentClass<T>,
  options: ExploreOptions = {}
): Promise<ExploreResult> {
  const name = Component.name || 'component';
  const seed = options.seed ?? (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) | 0;
  const props = options.props ?? {};
  const restoreConsole = options.quiet === false ? () => {} : silenceConsole();
  try {
    const steps = await stepArbitrary(Component, props, options);
    const runs = options.runs ?? 100;
    let tried = 0;
    /** Searches sequences of 1..maxSteps steps; with `same`, only failures it accepts count. */
    const search = async (
      maxSteps: number,
      roundSeed: number,
      same?: (error: unknown) => boolean
    ): Promise<ExploreStep[] | undefined> => {
      const property = fc.asyncProperty(
        fc.array(steps, { minLength: 1, maxLength: Math.max(1, maxSteps) }),
        async sequence => {
          const failure = await runSequence(Component, props, sequence, options);
          if (failure && (!same || same(failure.error))) throw failure.error;
        }
      );
      const details = await fc.check(property, { numRuns: runs, seed: roundSeed });
      tried += details.numRuns + details.numShrinks;
      if (!details.failed) return undefined;
      const counterexample = details.counterexample?.[0];
      if (counterexample === undefined) {
        // fast-check itself failed (e.g. a generator threw)
        throw (
          details.errorInstance ??
          new Error(`explore(${name}): fast-check stopped without a counterexample`)
        );
      }
      return counterexample;
    };

    let best = await search(options.maxSteps ?? 20, seed);
    let failure: ExploreFailure | undefined;
    if (best) {
      failure = await describeFailure(name, Component, props, best, options, seed);
      // Shrinking stops at a local minimum (e.g. deposit 19, withdraw 4,
      // withdraw 16 when withdraw 1 alone fails). Look for shorter sequences
      // that break the same rule until none is found.
      const signature = failureSignature(failure.error);
      for (let round = 1; signature && best.length > 1 && round <= 10; round++) {
        const shorter = await search(
          best.length - 1,
          (seed + round) | 0,
          error => failureSignature(error) === signature
        );
        if (!shorter) break;
        best = shorter;
        failure = await describeFailure(name, Component, props, best, options, seed);
      }
    }
    return makeResult(name, seed, tried, failure, props);
  } finally {
    restoreConsole();
  }
}

/**
 * Like explore(), but throws an Error whose message is the report when it
 * finds a failure. Resolves with the result otherwise.
 */
export async function assertExplore<T extends LiveView>(
  Component: ComponentClass<T>,
  options: ExploreOptions = {}
): Promise<ExploreResult> {
  const result = await explore(Component, options);
  if (!result.ok) {
    const error = new Error(result.report());
    error.name = 'ExploreError';
    throw error;
  }
  return result;
}

// ===== Generation =====

async function stepArbitrary<T extends LiveView>(
  Component: ComponentClass<T>,
  props: ComponentProps,
  options: ExploreOptions
): Promise<fc.Arbitrary<ExploreStep>> {
  // An instance (never mounted) lists the handlers and their schemas
  const events = new Component(props)._describeEvents();
  const wanted = options.events ? new Set(options.events) : undefined;
  if (wanted) {
    const known = new Set(events.map(e => e.name));
    const unknown = [...wanted].filter(e => !known.has(e));
    if (unknown.length > 0) {
      throw new Error(
        `explore(${Component.name}): unknown event(s) ${unknown.join(', ')}; ` +
          `handlers: ${[...known].join(', ') || '(none)'}`
      );
    }
  }
  const arbitraries: fc.Arbitrary<ExploreStep>[] = [];
  for (const { name, payload } of events) {
    if (wanted && !wanted.has(name)) continue;
    const arbitrary = payloadArbitrary(Component.name, name, payload, options.payloads?.[name]);
    arbitraries.push(arbitrary.map(p => ({ event: name, payload: p })));
  }
  if (options.time) {
    const maxMs = Math.max(1, options.time.maxMs ?? 10_000);
    arbitraries.push(
      fc.integer({ min: 1, max: maxMs }).map(ms => ({ event: TIME_STEP, payload: { ms } }))
    );
  }
  if (arbitraries.length === 0) {
    throw new Error(`explore(${Component.name}): no @Event() handlers to send`);
  }
  return fc.oneof(...arbitraries);
}

function payloadArbitrary(
  component: string,
  event: string,
  schema: StandardSchemaV1 | undefined,
  override: fc.Arbitrary<unknown> | undefined
): fc.Arbitrary<unknown> {
  if (override) return override;
  // No schema: what a ts-on: binding on a button sends
  if (!schema) {
    return fc.constant({
      type: event,
      target: { tagName: 'button', value: '', checked: false, dataset: {} }
    });
  }
  const fix =
    `pass explore(${component}, { payloads: { '${event}': fc.record({ ... }) } }) ` +
    'with a fast-check arbitrary for this payload';
  const jsonSchema = standardJsonSchema(schema);
  if (jsonSchema === undefined) {
    throw new Error(
      `explore(${component}): cannot generate payloads for event '${event}': its schema ` +
        `(${schema['~standard'].vendor}) does not expose Standard JSON Schema. Fix: ${fix}`
    );
  }
  try {
    return arbitraryFromJsonSchema(jsonSchema);
  } catch (error) {
    if (error instanceof UnsupportedSchemaError) {
      throw new Error(
        `explore(${component}): cannot generate payloads for event '${event}' at ${error.message}. Fix: ${fix}`
      );
    }
    throw error;
  }
}

// ===== Running =====

async function runSequence<T extends LiveView>(
  Component: ComponentClass<T>,
  props: ComponentProps,
  steps: ExploreStep[],
  options: ExploreOptions
): Promise<StepFailure | undefined> {
  let view;
  try {
    view = await mount(Component, props, { ...options.mount, timers: 'fake' });
  } catch (error) {
    return { index: -1, error, stateBefore: undefined, stateAfter: undefined };
  }
  try {
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!;
      const stateBefore = snapshot(view.state);
      try {
        if (step.event === TIME_STEP) {
          await view.advanceTime((step.payload as { ms: number }).ms);
        } else {
          await view.event(step.event, step.payload);
        }
      } catch (error) {
        // A generated payload the schema rejects (a refinement JSON Schema
        // cannot express) is not a bug: the handler did not run.
        if (
          isLiveTSCheckError(error) &&
          error.kind === 'payload' &&
          !options.payloads?.[step.event]
        ) {
          continue;
        }
        return { index, error, stateBefore, stateAfter: snapshot(view.state) };
      }
    }
    return undefined;
  } finally {
    await view.unmount().catch(() => {});
  }
}

async function describeFailure<T extends LiveView>(
  name: string,
  Component: ComponentClass<T>,
  props: ComponentProps,
  counterexample: ExploreStep[],
  options: ExploreOptions,
  seed: number
): Promise<ExploreFailure> {
  const replayed = await runSequence(Component, props, counterexample, options);
  if (!replayed) {
    return {
      component: name,
      kind: 'error',
      message:
        'the failure did not reproduce when the shrunk sequence was replayed; the component ' +
        'is nondeterministic (Math.random(), Date.now() or global timers in a handler?)',
      steps: counterexample,
      stateBefore: undefined,
      stateAfter: undefined,
      seed,
      error: undefined
    };
  }
  const { error } = replayed;
  const steps = counterexample.slice(0, replayed.index + 1);
  const failure: ExploreFailure = {
    component: name,
    kind: isLiveTSCheckError(error) ? error.kind : 'error',
    message: error instanceof Error ? error.message : String(error),
    steps,
    stateBefore: replayed.stateBefore,
    stateAfter: replayed.stateAfter,
    seed,
    error
  };
  if (isLiveTSCheckError(error) && error.invariant) failure.invariant = error.invariant;
  Object.defineProperty(failure, 'error', { enumerable: false });
  return failure;
}

/** Identifies "the same failure" across sequences: check kind + invariant, or the error class. */
function failureSignature(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  if (isLiveTSCheckError(error)) return `${error.kind}:${error.invariant ?? ''}`;
  return `error:${error instanceof Error ? error.name : typeof error}`;
}

// ===== Reporting =====

function makeResult(
  component: string,
  seed: number,
  runs: number,
  failure: ExploreFailure | undefined,
  props: ComponentProps
): ExploreResult {
  return {
    ok: failure === undefined,
    component,
    seed,
    runs,
    failure,
    report: () =>
      failure
        ? formatFailure(failure, runs, props)
        : `explore(${component}): ${runs} sequences, no failure (seed ${seed})`,
    toJSON: () => ({
      ok: failure === undefined,
      component,
      seed,
      runs,
      ...(failure && { failure: failureJson(failure) })
    })
  };
}

function failureJson(failure: ExploreFailure): Omit<ExploreFailure, 'error'> {
  const { error: _error, ...rest } = failure;
  void _error;
  return JSON.parse(JSON.stringify(rest)) as Omit<ExploreFailure, 'error'>;
}

function formatFailure(f: ExploreFailure, runs: number, props: ComponentProps): string {
  let what = `${f.kind} check failed`;
  if (f.kind === 'invariant') what = `invariant '${f.invariant}' broken`;
  if (f.kind === 'error') what = 'an error was thrown';
  const count = f.steps.length === 1 ? '1 step' : `${f.steps.length} steps`;
  const lines = [
    `explore(${f.component}): ${what} after ${f.steps.length === 0 ? 'mount()' : count} ` +
      `(seed ${f.seed}, ${runs} sequences tried, shrunk)`,
    ''
  ];
  if (f.steps.length > 0) {
    lines.push('Steps:');
    f.steps.forEach((step, i) => lines.push(`  ${i + 1}. ${step.event} ${compact(step.payload)}`));
    lines.push('');
    lines.push(`State before step ${f.steps.length}: ${compact(f.stateBefore)}`);
    lines.push(`State after step ${f.steps.length}:  ${compact(f.stateAfter)}`);
    lines.push('');
  }
  lines.push('Error:');
  lines.push(...f.message.split('\n').map(l => `  ${l}`));
  lines.push('');
  lines.push('Replay as a test:');
  const propsArg = Object.keys(props).length > 0 ? `, ${compact(props)}` : '';
  lines.push(`  const view = await mount(${f.component}${propsArg});`);
  for (const step of f.steps) {
    lines.push(
      step.event === TIME_STEP
        ? `  await view.advanceTime(${(step.payload as { ms: number }).ms});`
        : `  await view.event(${JSON.stringify(step.event)}, ${compact(step.payload)});`
    );
  }
  lines.push('');
  lines.push(`JSON: ${JSON.stringify(failureJson(f))}`);
  return lines.join('\n');
}

function compact(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return String(value);
  return json.length > 400 ? `${json.slice(0, 400)}…` : json;
}

function snapshot(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return String(value);
  }
}

function silenceConsole(): () => void {
  const methods = ['log', 'info', 'debug', 'warn', 'error'] as const;
  const saved = methods.map(m => console[m]);
  for (const m of methods) console[m] = () => {};
  return () => methods.forEach((m, i) => (console[m] = saved[i]!));
}
