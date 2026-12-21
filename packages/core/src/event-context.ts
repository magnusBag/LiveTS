/**
 * Deterministic handler context (`this.ctx`) and the dev-mode guard against
 * direct Date.now() / new Date() / Math.random() in component code.
 *
 * Every nondeterministic value a component uses should come from `this.ctx`,
 * so session replay can record it and feed it back (see
 * docs/design/session-replay.md). All values flow through one method,
 * `InputTap.value(kind, produce)`, which is also the hook point for declared
 * handler effects (`ctx.effect(...)`, recorded as kind `effect:<name>`).
 */

import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

// Saved before any guard is installed: framework code (and the context
// itself) must never trigger the guard's warnings.
const ORIGINAL_DATE = Date;
const ORIGINAL_DATE_NOW = Date.now;
const ORIGINAL_RANDOM = Math.random;

/** The real clock, unaffected by the dev guard. */
export const realNow = (): number => ORIGINAL_DATE_NOW.call(ORIGINAL_DATE);
/** The real Math.random, unaffected by the dev guard. */
export const realRandom = (): number => ORIGINAL_RANDOM.call(Math);

/** Built-in kinds of nondeterministic values; effects use `effect:<name>`. */
export type NondeterministicKind = 'now' | 'random' | 'id' | (string & Record<never, never>);

/**
 * Where a component's nondeterministic values come from. Without one the
 * context returns `produce()`. The session recorder records the produced
 * value; a replay returns the recorded one instead.
 */
export interface InputTap {
  value<T>(kind: NondeterministicKind, produce: () => T): T;
  /**
   * Wraps a managed timer callback (`index`: 1 for the component's first
   * setTimeout/setInterval call, 2 for the second, ...).
   */
  timer?(index: number, run: () => void | Promise<void>): void | Promise<void>;
  /** Wraps a pub/sub message delivered to one of the component's handlers. */
  message?(topic: string, payload: unknown, run: () => void | Promise<void>): void | Promise<void>;
}

/** Anything the context can read its tap from (a LiveView). */
interface TapOwner {
  _getInputTap(): InputTap | undefined;
}

/**
 * Time, randomness and ids for handlers and `render()`, reachable as
 * `this.ctx`. Values are recorded when the session is recorded and come from
 * the trace when it is replayed, so use these instead of `Date.now()`,
 * `new Date()`, `Math.random()` or `crypto.randomUUID()`.
 *
 * ```ts
 * @Event() roll() {
 *   this.setState({ value: Math.floor(this.ctx.random() * 6) + 1, at: this.ctx.now() });
 * }
 * ```
 */
export class EventContext {
  constructor(private readonly owner: TapOwner) {}

  /** Milliseconds since the epoch (like `Date.now()`). */
  now(): number {
    return this.value('now', realNow);
  }

  /** The current time as a Date (`new Date(this.ctx.now())`). */
  date(): Date {
    return new ORIGINAL_DATE(this.now());
  }

  /** A float in [0, 1) (like `Math.random()`). */
  random(): number {
    return this.value('random', realRandom);
  }

  /** An integer in [min, max] inclusive, from `random()`. */
  randomInt(min: number, max: number): number {
    return Math.floor(this.random() * (Math.floor(max) - Math.ceil(min) + 1)) + Math.ceil(min);
  }

  /** A random UUID (like `crypto.randomUUID()`). */
  id(): string {
    return this.value('id', () => randomUUID());
  }

  /**
   * A nondeterministic value of your own kind, recorded and replayed like the
   * built-in ones. `produce` must return a JSON-serializable value.
   */
  value<T>(kind: NondeterministicKind, produce: () => T): T {
    const tap = this.owner._getInputTap();
    return tap ? tap.value(kind, produce) : produce();
  }
}

// ---------------------------------------------------------------------------
// Dev guard: warn when component code bypasses this.ctx
// ---------------------------------------------------------------------------

interface ComponentScope {
  component: string;
  where: string;
}

const scopes = new AsyncLocalStorage<ComponentScope>();
let guardInstalled = false;
const warned = new Set<string>();
let warnSink: (message: string) => void = message => console.warn(message);

/**
 * Runs `fn` as component code: `what` is e.g. 'render' or 'event' (with
 * `name` the event name). Only does anything once the dev guard is
 * installed, so production pays one boolean check.
 */
export function runInComponentScope<T>(
  component: object,
  what: string,
  name: string | undefined,
  fn: () => T
): T {
  if (!guardInstalled) return fn();
  const componentName = (component.constructor as { name?: string }).name || 'component';
  const where = name === undefined ? what : `${what} '${name}'`;
  return scopes.run({ component: componentName, where }, fn);
}

function report(call: string, replacement: string): void {
  const scope = scopes.getStore();
  if (!scope) return;
  const key = `${scope.component}\0${call}`;
  if (warned.has(key)) return;
  warned.add(key);
  warnSink(
    `LiveTS: ${scope.component} called ${call} in ${scope.where}. Session replay cannot ` +
      `reproduce it; use ${replacement} instead (docs/design/session-replay.md).`
  );
}

/**
 * Installs the dev guard once per process: `Date.now()`, `new Date()` (no
 * arguments) and `Math.random()` warn, once per component class and call,
 * when they run inside component code. Return values are unchanged.
 * LiveTSServer calls this outside production; `replay()` always does.
 */
export function installNondeterminismGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;

  const guardedNow = function now(): number {
    report('Date.now()', 'this.ctx.now()');
    return realNow();
  };
  const GuardedDate: DateConstructor = new Proxy(ORIGINAL_DATE, {
    construct(target, args, newTarget): object {
      if (args.length === 0) report('new Date()', 'this.ctx.date()');
      return Reflect.construct(target, args, newTarget === GuardedDate ? target : newTarget);
    },
    apply(target, thisArg, args): unknown {
      // Date() called as a function returns the current time as a string
      report('Date()', 'this.ctx.date()');
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, receiver): unknown {
      if (prop === 'now') return guardedNow;
      return Reflect.get(target, prop, receiver === GuardedDate ? target : receiver);
    }
  });
  globalThis.Date = GuardedDate;
  Math.random = function random(): number {
    report('Math.random()', 'this.ctx.random()');
    return realRandom();
  };
}

/** Test hook: where guard warnings go (default console.warn); resets the once-only set. */
export function _setNondeterminismWarningSink(sink?: (message: string) => void): void {
  warnSink = sink ?? (message => console.warn(message));
  warned.clear();
}

/** True once installNondeterminismGuard() has run. */
export function isNondeterminismGuardInstalled(): boolean {
  return guardInstalled;
}
