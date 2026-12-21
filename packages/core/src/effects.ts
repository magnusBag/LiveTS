/**
 * Declared effects: handlers say what they may touch, the framework checks it.
 *
 *   static effects = ['db:todos.read'];
 *   @Event({ effects: ['db:todos.write', 'net:api.example.com'] })
 *   async add() { await this.fx.db('todos').insert(...); await this.fx.fetch(...); }
 *
 * Two layers (design: docs/design/effects.md):
 *  (a) capabilities: `this.fx.*` checks the running scope's declarations
 *      before doing any I/O. Reliable; the recommended API.
 *  (b) ambient interception (effects-ambient.ts): global fetch, http(s), net,
 *      fs, process.env and child_process are checked when called inside a
 *      scope. Defense in depth, not a sandbox.
 *
 * Every handler, mount, render, timer and pub/sub callback of a checked
 * component runs in an AsyncLocalStorage scope that carries its allowed set.
 */

import { AsyncLocalStorage, AsyncResource } from 'async_hooks';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

// ===== Originals, captured before ambient interception can patch them =====

const ORIGINAL_FETCH: FetchLike | undefined =
  typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined;
const ORIGINAL_FSP = {
  readFile: fs.promises.readFile,
  writeFile: fs.promises.writeFile,
  appendFile: fs.promises.appendFile,
  readdir: fs.promises.readdir,
  stat: fs.promises.stat,
  unlink: fs.promises.unlink,
  mkdir: fs.promises.mkdir
};
/** The real `process.env` object (ambient interception replaces it with a Proxy). */
export const ORIGINAL_ENV: NodeJS.ProcessEnv = process.env;

// ===== Public types =====

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** 'enforce' blocks undeclared effects, 'report' only logs them, 'off' checks nothing. */
export type EffectsMode = 'enforce' | 'report' | 'off';

/** What kind of code a scope runs. */
export type EffectPhase =
  | 'event'
  | 'mount'
  | 'unmount'
  | 'upload'
  | 'render'
  | 'timer'
  | 'pubsub'
  | 'other';

/** How an effect was reached: through `this.fx`, a patched global, or LiveView's own API. */
export type EffectSource = 'capability' | 'ambient' | 'framework';

/** One recorded use of an effect (see EffectsOptions.onEffect). */
export interface EffectUse {
  effect: string;
  via: string;
  source: EffectSource;
  phase: EffectPhase | 'none';
  component: string;
  handler: string;
  allowed: boolean;
}

export type EffectErrorCode = 'LTS0601' | 'LTS0602' | 'LTS0603' | 'LTS0604';

export interface EffectViolation {
  code: EffectErrorCode;
  effect: string;
  via: string;
  source: EffectSource;
  component: string;
  handler: string;
  phase: EffectPhase;
  declared: readonly string[];
  /** False in report mode: the call went ahead. */
  blocked: boolean;
}

/** A capability call about to do I/O (see EffectsOptions.around). */
export interface EffectCall {
  effect: string;
  via: 'fetch' | 'resource' | 'fs' | 'env' | 'run';
  component: string;
  handler: string;
  phase: EffectPhase | 'none';
  args: readonly unknown[];
}

/**
 * Wraps every capability call after its declaration check. Call `proceed()`
 * to do the real I/O, or return something else (a replayed result).
 */
export type EffectInterceptor = (call: EffectCall, proceed: () => unknown) => unknown;

/**
 * A pluggable resource (a database, a key-value store, a queue). It says
 * which effect action each of its operations needs; `this.fx.resource(kind,
 * name)` exposes only those operations, each checking `<kind>:<name>.<action>`.
 */
export interface ResourceAdapter<Client extends object = object> {
  /** Operation (method) name → effect action, e.g. `{ list: 'read', insert: 'write' }`. */
  readonly operations: Readonly<Record<string, string>>;
  /** The client for one named resource (a table, a bucket). */
  open(name: string): Client;
}

export interface EffectsOptions {
  /** Default 'enforce'. */
  mode?: EffectsMode;
  /**
   * Production behaviour: short, structured log lines, and a blocked
   * `process.env.X` read returns undefined instead of throwing. Default:
   * `NODE_ENV === 'production'`.
   */
  production?: boolean;
  /**
   * Check every component, also those that declare nothing (they then may
   * do nothing). Default false: only components that declare effects are
   * checked. Turn it on in production.
   */
  strict?: boolean;
  /** Patch global fetch/http/net/fs/env/child_process (layer b). Default true. */
  ambient?: boolean;
  /** Implementation behind `this.fx.fetch` (tests pass a fake). Default: global fetch. */
  fetch?: FetchLike;
  /** Shorthand for `resources: { db }`; used by `this.fx.db(name)`. */
  db?: ResourceAdapter;
  /** Adapters for `this.fx.resource(kind, name)`. */
  resources?: Record<string, ResourceAdapter>;
  /** Hook around capability I/O, e.g. for recording or replaying a session. */
  around?: EffectInterceptor;
  /** Observer for every effect used (allowed or not). */
  onEffect?: (use: EffectUse) => void;
  /** Observer for every violation. */
  onViolation?: (violation: EffectViolation) => void;
  /** false: no console output; a function: your own logger. Default: console. */
  log?: boolean | ((line: string, violation: EffectViolation) => void);
}

/** Thrown (or rejected) when an undeclared effect is blocked. */
export class EffectViolationError extends Error {
  readonly code: EffectErrorCode;
  readonly violation: EffectViolation;
  constructor(violation: EffectViolation, production: boolean) {
    super(production ? shortMessage(violation) : describeViolation(violation));
    this.name = 'EffectViolationError';
    this.code = violation.code;
    this.violation = violation;
  }
}

/** Thrown for invalid declarations (LTS0603) and missing capabilities (LTS0604). */
export class EffectConfigError extends Error {
  readonly code: EffectErrorCode;
  constructor(code: 'LTS0603' | 'LTS0604', message: string) {
    super(`${code}: ${message}`);
    this.name = 'EffectConfigError';
    this.code = code;
  }
}

// ===== Declarations: syntax, validation, matching =====

const KIND_RE = /^([a-z][a-z0-9_-]*):(.+)$/;
const ACTION_RULES: Record<string, RegExp> = {
  db: /^(.+)\.(read|write|\*)$/,
  fs: /^(.+)\.(read|write|\*)$/,
  pubsub: /^(.+)\.(publish|subscribe|\*)$/
};
const NET_TARGET_RE = /^[a-z0-9.*_\-[\]:]+$/i;
const ENV_TARGET_RE = /^[A-Za-z_*][A-Za-z0-9_*]*$/;

/**
 * Validates one declared effect and returns it in canonical form (net hosts
 * lower-cased, relative fs paths resolved against `process.cwd()`). Throws
 * LTS0603 with what is wrong.
 */
export function validateEffect(effect: unknown, where = 'effects'): string {
  const bad = (why: string): never => {
    throw new EffectConfigError(
      'LTS0603',
      `invalid effect ${JSON.stringify(effect)} in ${where}: ${why}. ` +
        `Examples: 'net:api.example.com', 'db:todos.write', 'fs:./data/**.read', ` +
        `'env:API_KEY', 'pubsub:chat:*.publish', 'timer'.`
    );
  };
  if (typeof effect !== 'string' || effect.length === 0) return bad('must be a non-empty string');
  if (/\s/.test(effect)) return bad('must not contain whitespace');
  if (effect === 'timer') return effect;
  const m = KIND_RE.exec(effect);
  if (!m) return bad("must be '<kind>:<target>' (a bare '*' is not allowed) or 'timer'");
  const kind = m[1]!;
  const target = m[2]!;
  switch (kind) {
    case 'net':
      if (!NET_TARGET_RE.test(target)) return bad("net: takes a host, e.g. 'net:api.example.com'");
      return `net:${target.toLowerCase()}`;
    case 'env':
      if (!ENV_TARGET_RE.test(target)) return bad("env: takes a variable name, e.g. 'env:API_KEY'");
      return effect;
    case 'fs': {
      const fm = ACTION_RULES.fs!.exec(target);
      if (!fm) return bad("fs: needs '.read', '.write' or '.*' after the path");
      const p = fm[1]!;
      const abs = p.startsWith('*') ? p : path.resolve(p);
      return `fs:${abs}.${fm[2]}`;
    }
    case 'timer':
      return bad("use plain 'timer'");
    default: {
      const rule = ACTION_RULES[kind];
      if (rule && !rule.test(target)) {
        const actions = kind === 'pubsub' ? "'.publish', '.subscribe'" : "'.read', '.write'";
        return bad(`${kind}: needs ${actions} or '.*' after the name`);
      }
      return effect;
    }
  }
}

/** Validates a list of declared effects (see validateEffect). */
export function validateEffects(effects: unknown, where = 'effects'): string[] {
  if (!Array.isArray(effects)) {
    throw new EffectConfigError('LTS0603', `${where} must be an array of effect strings`);
  }
  return effects.map(e => validateEffect(e, where));
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else {
      re += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Compiled set of declared effects. */
export class EffectMatcher {
  private readonly patterns: RegExp[];
  /** Answers for effect strings seen before (the same few repeat every event). */
  private readonly memo = new Map<string, boolean>();
  constructor(readonly declared: readonly string[]) {
    this.patterns = declared.map(globToRegExp);
  }
  /** True if any candidate spelling of the requested effect is declared. */
  allows(candidates: readonly string[]): boolean {
    const key = candidates.length === 1 ? candidates[0]! : candidates.join('\n');
    let allowed = this.memo.get(key);
    if (allowed === undefined) {
      allowed = this.patterns.some(p => candidates.some(c => p.test(c)));
      if (this.memo.size < 1000) this.memo.set(key, allowed);
    }
    return allowed;
  }
}

const matcherCache = new Map<string, EffectMatcher>();
function matcherFor(declared: readonly string[]): EffectMatcher {
  const key = declared.join('\n');
  let m = matcherCache.get(key);
  if (!m) {
    m = new EffectMatcher(declared);
    if (matcherCache.size < 10_000) matcherCache.set(key, m);
  }
  return m;
}

// ===== Declarations on classes and methods =====

const METHOD_EFFECTS = new WeakMap<object, Map<string, readonly string[]>>();

/** Records `effects` for `methodName` on a prototype (used by @Event and @Effects). */
export function registerMethodEffects(
  proto: object,
  methodName: string,
  effects: readonly string[]
): void {
  let map = METHOD_EFFECTS.get(proto);
  if (!map) {
    map = new Map();
    METHOD_EFFECTS.set(proto, map);
  }
  map.set(methodName, effects);
}

/** Effects declared on `methodName` (walking the prototype chain), or undefined. */
export function getMethodEffects(
  instance: object,
  methodName: string
): readonly string[] | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    const e = METHOD_EFFECTS.get(proto)?.get(methodName);
    if (e) return e;
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

function hasAnyMethodEffects(instance: object): boolean {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    const map = METHOD_EFFECTS.get(proto);
    if (map && map.size > 0) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

const staticEffectsCache = new WeakMap<object, readonly string[] | null>();

/** A component class's validated `static effects`, or null if it has none. */
export function getStaticEffects(ctor: object): readonly string[] | null {
  if (staticEffectsCache.has(ctor)) return staticEffectsCache.get(ctor)!;
  const raw = (ctor as { effects?: unknown }).effects;
  const name = (ctor as { name?: string }).name || 'component';
  const value = raw === undefined ? null : validateEffects(raw, `${name}.effects`);
  staticEffectsCache.set(ctor, value);
  return value;
}

// ===== Scopes =====

export interface EffectScope {
  readonly runtime: EffectRuntime;
  readonly component: string;
  readonly handler: string;
  readonly phase: EffectPhase;
  readonly declared: readonly string[];
  readonly matcher: EffectMatcher;
  /** Inside a capability's own I/O (adapters are trusted): ambient checks pass. */
  readonly trusted: boolean;
}

const storage = new AsyncLocalStorage<EffectScope>();
/**
 * Scope of synchronous code (render()), set without AsyncLocalStorage: one
 * `run` less per event. It covers what render() calls synchronously.
 */
let syncScope: EffectScope | undefined;
/** Synchronous trust for the original call behind an allowed ambient check. */
let trustedDepth = 0;

/** The scope of the code running now, if any. */
export function currentEffectScope(): EffectScope | undefined {
  return syncScope ?? storage.getStore();
}

/** Runs `fn` in `scope` (its async continuations stay in it). */
export function runInEffectScope<T>(scope: EffectScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/** Runs synchronous `fn` in `scope`, for the duration of the call only. */
export function runInSyncEffectScope<T>(scope: EffectScope, fn: () => T): T {
  const previous = syncScope;
  syncScope = scope;
  try {
    return fn();
  } finally {
    syncScope = previous;
  }
}

/** Runs `fn` with ambient checks off, for the rest of its async continuations. */
function runTrusted<T>(scope: EffectScope | undefined, fn: () => T): T {
  if (!scope || scope.trusted) return fn();
  const trusted = { ...scope, trusted: true };
  if (syncScope) return runInSyncEffectScope(trusted, () => storage.run(trusted, fn));
  return storage.run(trusted, fn);
}

/** Runs `fn` synchronously with ambient checks off (internal, effects-ambient.ts). */
export function runSyncTrusted<T>(fn: () => T): T {
  trustedDepth++;
  try {
    return fn();
  } finally {
    trustedDepth--;
  }
}

/** The scope an ambient check applies to: undefined outside scopes and in trusted code. */
export function ambientScope(): EffectScope | undefined {
  if (trustedDepth > 0) return undefined;
  const scope = syncScope ?? storage.getStore();
  return scope && !scope.trusted ? scope : undefined;
}

/** A requested effect: its canonical name and every spelling that may match a declaration. */
export interface EffectRequest {
  effect: string;
  candidates?: readonly string[];
  via: string;
  source: EffectSource;
}

// ===== Runtime (per server / per test view) =====

export class EffectRuntime {
  readonly mode: EffectsMode;
  readonly production: boolean;
  readonly strict: boolean;
  readonly ambient: boolean;
  readonly around?: EffectInterceptor;
  private readonly fetchImpl?: FetchLike;
  private readonly resources: Map<string, ResourceAdapter>;
  private readonly onEffect?: (use: EffectUse) => void;
  private readonly onViolation?: (violation: EffectViolation) => void;
  private readonly log: false | ((line: string, violation: EffectViolation) => void);
  private readonly logged = new Set<string>();
  private readonly checkedCache = new WeakMap<object, boolean>();

  constructor(options: EffectsOptions = {}) {
    this.mode = options.mode ?? 'enforce';
    if (!['enforce', 'report', 'off'].includes(this.mode)) {
      throw new EffectConfigError('LTS0603', `effects.mode must be 'enforce', 'report' or 'off'`);
    }
    this.production = options.production ?? process.env.NODE_ENV === 'production';
    this.strict = options.strict ?? false;
    this.ambient = options.ambient ?? true;
    this.around = options.around;
    this.fetchImpl = options.fetch;
    this.resources = new Map(Object.entries(options.resources ?? {}));
    if (options.db) this.resources.set('db', options.db);
    for (const [kind, adapter] of this.resources) {
      if (!/^[a-z][a-z0-9_-]*$/.test(kind)) {
        throw new EffectConfigError(
          'LTS0603',
          `resource kind '${kind}' must match [a-z][a-z0-9_-]*`
        );
      }
      for (const [op, action] of Object.entries(adapter.operations ?? {})) {
        validateEffect(`${kind}:x.${action}`, `the '${kind}' adapter's operation '${op}'`);
      }
    }
    this.onEffect = options.onEffect;
    this.onViolation = options.onViolation;
    if (options.log === false) {
      this.log = false;
    } else if (typeof options.log === 'function') {
      this.log = options.log;
    } else {
      this.log = (line, v) => (v.blocked ? console.error(line) : console.warn(line));
    }
  }

  /** True if components of this class are checked (they declare effects, or strict). */
  isChecked(component: object): boolean {
    if (this.mode === 'off') return false;
    if (this.strict) return true;
    const ctor = component.constructor;
    let checked = this.checkedCache.get(ctor);
    if (checked === undefined) {
      checked = getStaticEffects(ctor) !== null || hasAnyMethodEffects(component);
      this.checkedCache.set(ctor, checked);
    }
    return checked;
  }

  /** Builds a scope for one phase of a component. */
  createScope(
    component: object,
    phase: EffectPhase,
    handler: string,
    declared: readonly string[]
  ): EffectScope {
    return {
      runtime: this,
      component: component.constructor.name || 'component',
      handler,
      phase,
      declared,
      matcher: matcherFor(declared),
      trusted: false
    };
  }

  /** Implementation behind `this.fx.fetch`. */
  fetch(): FetchLike {
    const f = this.fetchImpl ?? ORIGINAL_FETCH;
    if (!f) {
      throw new EffectConfigError(
        'LTS0604',
        'this.fx.fetch: no fetch available (pass effects.fetch)'
      );
    }
    return f;
  }

  resource(kind: string): ResourceAdapter {
    const adapter = this.resources.get(kind);
    if (!adapter) {
      const how =
        kind === 'db' ? 'effects: { db: adapter }' : `effects: { resources: { ${kind}: adapter } }`;
      throw new EffectConfigError(
        'LTS0604',
        `no '${kind}' resource adapter is configured; pass ${how} to the LiveTSServer (or to mount() in tests)`
      );
    }
    return adapter;
  }

  /**
   * Checks `request` against `scope`. Records the use, and returns the
   * violation if the effect is undeclared and blocked (undefined if allowed,
   * or allowed by report mode). `scope` undefined = unchecked: always allowed.
   */
  check(
    scope: EffectScope | undefined,
    request: EffectRequest,
    fallback?: { component: string }
  ): EffectViolation | undefined {
    const allowed = !scope || scope.matcher.allows(request.candidates ?? [request.effect]);
    this.onEffect?.({
      effect: request.effect,
      via: request.via,
      source: request.source,
      phase: scope?.phase ?? 'none',
      component: scope?.component ?? fallback?.component ?? '?',
      handler: scope?.handler ?? '?',
      allowed
    });
    if (allowed || !scope) return undefined;
    const violation: EffectViolation = {
      code: scope.phase === 'render' ? 'LTS0602' : 'LTS0601',
      effect: request.effect,
      via: request.via,
      source: request.source,
      component: scope.component,
      handler: scope.handler,
      phase: scope.phase,
      declared: scope.declared,
      blocked: this.mode === 'enforce'
    };
    this.onViolation?.(violation);
    this.logViolation(violation);
    return violation.blocked ? violation : undefined;
  }

  /** check() that throws EffectViolationError when blocked. */
  enforce(
    scope: EffectScope | undefined,
    request: EffectRequest,
    fallback?: { component: string }
  ): void {
    const violation = this.check(scope, request, fallback);
    if (violation) throw new EffectViolationError(violation, this.production);
  }

  private logViolation(v: EffectViolation): void {
    if (!this.log) return;
    const key = `${v.code}|${v.component}|${v.handler}|${v.effect}|${v.blocked}`;
    if (this.logged.has(key)) return;
    if (this.logged.size < 1000) this.logged.add(key);
    let line: string;
    if (this.production) {
      const what = v.blocked ? 'effect blocked' : 'effect not declared (report-only)';
      line = `[livets] ${v.code} ${what} ${JSON.stringify({
        component: v.component,
        handler: v.handler,
        phase: v.phase,
        effect: v.effect,
        via: v.via
      })}`;
    } else {
      line = (v.blocked ? '' : '[report-only, not blocked] ') + describeViolation(v);
    }
    this.log(line, v);
  }
}

let defaultRuntime: EffectRuntime | undefined;
/** Runtime for components not attached to a server (e.g. ComponentRenderer). */
export function defaultEffectRuntime(): EffectRuntime {
  defaultRuntime ??= new EffectRuntime();
  return defaultRuntime;
}

// ===== Messages =====

function shortMessage(v: EffectViolation): string {
  return `${v.code} effect blocked: ${v.effect} in ${v.component}.${v.handler}`;
}

function fixHint(v: EffectViolation): string {
  const e = `'${v.effect}'`;
  switch (v.phase) {
    case 'render':
      return 'render() must not have effects; load the data in mount() or an event handler and keep it in state';
    case 'event':
      return `declare it, e.g. @Event({ effects: [${e}] }) on ${v.handler}(), or add it to static effects`;
    case 'mount':
    case 'unmount':
      return `add @Effects([${e}]) to ${v.phase}(), or add it to static effects`;
    case 'upload':
      return `add @Effects([${e}]) to handleUpload(), or add it to static effects`;
    case 'timer':
      return `pass { effects: [${e}] } as the 3rd argument of this.setTimeout/this.setInterval, or add it to static effects`;
    case 'pubsub':
      return `pass { effects: [${e}] } as the 3rd argument of this.subscribe, or add it to static effects`;
    default:
      return `add it to static effects`;
  }
}

function preferCapability(via: string): string {
  if (/^(fetch|http|net|tls)/.test(via))
    return ' Prefer this.fx.fetch, which can be stubbed in tests.';
  if (via.startsWith('fs')) return ' Prefer this.fx.fs.';
  if (via.startsWith('process.env')) return ' Prefer this.fx.env(name).';
  return '';
}

/** The development error text for a violation. */
export function describeViolation(v: EffectViolation): string {
  const where = v.phase === 'render' ? `${v.component}.render()` : `${v.component}.${v.handler}`;
  const prefer = v.source === 'ambient' ? preferCapability(v.via) : '';
  const declared = v.declared.length > 0 ? v.declared.join(', ') : '(nothing)';
  return (
    `${v.code}: ${where} used ${v.effect} (via ${v.via}) without declaring it.\n` +
    `Fix: ${fixHint(v)}.${prefer} Declared for ${v.handler}: ${declared}.`
  );
}

// ===== Effect names for concrete targets =====

/** Effect request for connecting to `host` (and `port`). */
export function netRequest(
  host: string,
  port: string | number | undefined,
  via: string,
  source: EffectSource
): EffectRequest {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  const effect = `net:${h}`;
  const candidates = port === undefined || port === '' ? [effect] : [effect, `${effect}:${port}`];
  return { effect, candidates, via, source };
}

const DEFAULT_PORTS: Record<string, string> = {
  'https:': '443',
  'wss:': '443',
  'http:': '80',
  'ws:': '80'
};

/** Host and port of a fetch() input. Throws on a URL fetch would reject too. */
export function fetchTarget(input: unknown): { host: string; port: string } {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (input instanceof URL) raw = input.href;
  else if (input && typeof (input as { url?: unknown }).url === 'string') {
    raw = (input as { url: string }).url;
  } else raw = String(input);
  const url = new URL(raw);
  const port = url.port || DEFAULT_PORTS[url.protocol] || '';
  return { host: url.hostname, port };
}

/** Absolute path of an fs path argument, or undefined for a file descriptor. */
export function fsPath(p: unknown): string | undefined {
  if (typeof p === 'number') return undefined;
  if (p instanceof URL) return fileURLToPath(p);
  if (Buffer.isBuffer(p)) return path.resolve(p.toString());
  return path.resolve(String(p));
}

export function fsRequest(
  p: string,
  action: 'read' | 'write',
  via: string,
  source: EffectSource
): EffectRequest {
  return { effect: `fs:${p}.${action}`, via, source };
}

// ===== Capabilities (this.fx) =====

/** What `this.fx` needs from its component (internal). */
export interface CapabilityOwner {
  runtime(): EffectRuntime;
  /** The scope to check against: the running one, or the component default. */
  scope(): EffectScope | undefined;
  readonly componentName: string;
}

/** Any object whose methods are a resource's operations. */
export type ResourceClient = Record<string, (...args: any[]) => any>;

export interface EffectFs {
  readFile(file: string): Promise<Buffer>;
  readFile(file: string, encoding: BufferEncoding): Promise<string>;
  writeFile(file: string, data: string | Uint8Array): Promise<void>;
  appendFile(file: string, data: string | Uint8Array): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  stat(file: string): Promise<fs.Stats>;
  unlink(file: string): Promise<void>;
  mkdir(dir: string, options?: { recursive?: boolean }): Promise<string | undefined>;
}

/**
 * Effect-scoped clients of a component (`this.fx`). Each call checks the
 * running handler's declarations before any I/O and throws (or rejects
 * with) EffectViolationError if the effect is undeclared.
 */
export interface EffectCapabilities {
  /** `fetch`, gated by `net:<host>`. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** A resource of the `db` adapter; each operation is gated by `db:<name>.<action>`. */
  db<C extends object = ResourceClient>(name: string): C;
  /** A resource of any registered adapter, gated by `<kind>:<name>.<action>`. */
  resource<C extends object = ResourceClient>(kind: string, name: string): C;
  /** One environment variable, gated by `env:<name>`. */
  env(name: string): string | undefined;
  /** File access, gated by `fs:<absolute path>.<read|write>`. */
  readonly fs: EffectFs;
  /** Checks a custom effect (e.g. 'mail:send'), then calls `fn`. */
  run<T>(effect: string, fn: () => T): T;
  /** True if the running scope may use `effect` (no side effect, nothing recorded). */
  has(effect: string): boolean;
}

export function createCapabilities(owner: CapabilityOwner): EffectCapabilities {
  const clients = new Map<string, object>();

  const gate = (request: EffectRequest): EffectScope | undefined => {
    const scope = owner.scope();
    owner.runtime().enforce(scope, request, { component: owner.componentName });
    return scope;
  };

  const invoke = <T>(
    scope: EffectScope | undefined,
    call: Omit<EffectCall, 'component' | 'handler' | 'phase'>,
    proceed: () => T
  ): T => {
    const runtime = owner.runtime();
    const trustedProceed = () => runTrusted(scope, proceed);
    if (!runtime.around) return trustedProceed();
    return runtime.around(
      {
        ...call,
        component: scope?.component ?? owner.componentName,
        handler: scope?.handler ?? '?',
        phase: scope?.phase ?? 'none'
      },
      trustedProceed
    ) as T;
  };

  const fsOp = <T>(
    action: 'read' | 'write',
    op: string,
    file: string,
    run: (abs: string) => Promise<T>
  ): Promise<T> => {
    try {
      const abs = fsPath(file)!;
      const scope = gate(fsRequest(abs, action, `this.fx.fs.${op}`, 'capability'));
      return Promise.resolve(
        invoke(scope, { effect: `fs:${abs}.${action}`, via: 'fs', args: [op, abs] }, () => run(abs))
      );
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const effectFs: EffectFs = {
    readFile: ((file: string, encoding?: BufferEncoding) =>
      fsOp('read', 'readFile', file, abs =>
        ORIGINAL_FSP.readFile(abs, encoding)
      )) as EffectFs['readFile'],
    writeFile: (file, data) =>
      fsOp('write', 'writeFile', file, abs => ORIGINAL_FSP.writeFile(abs, data)),
    appendFile: (file, data) =>
      fsOp('write', 'appendFile', file, abs => ORIGINAL_FSP.appendFile(abs, data)),
    readdir: dir => fsOp('read', 'readdir', dir, abs => ORIGINAL_FSP.readdir(abs)),
    stat: file => fsOp('read', 'stat', file, abs => ORIGINAL_FSP.stat(abs)),
    unlink: file => fsOp('write', 'unlink', file, abs => ORIGINAL_FSP.unlink(abs)),
    mkdir: (dir, options) => fsOp('write', 'mkdir', dir, abs => ORIGINAL_FSP.mkdir(abs, options))
  };

  const resource = (kind: string, name: string): object => {
    const key = `${kind}\n${name}`;
    const existing = clients.get(key);
    if (existing) return existing;
    if (typeof name !== 'string' || name.length === 0 || /\s/.test(name)) {
      throw new EffectConfigError(
        'LTS0603',
        `this.fx.resource('${kind}', ...): invalid resource name ${JSON.stringify(name)}`
      );
    }
    const adapter = owner.runtime().resource(kind);
    let client: Record<string, unknown> | undefined;
    const wrapper: Record<string, (...args: unknown[]) => unknown> = Object.create(null);
    for (const [op, action] of Object.entries(adapter.operations)) {
      wrapper[op] = (...args: unknown[]) => {
        const effect = `${kind}:${name}.${action}`;
        const scope = gate({
          effect,
          via: `this.fx.${kind === 'db' ? 'db' : `resource('${kind}')`}('${name}').${op}`,
          source: 'capability'
        });
        // Callbacks (e.g. a transaction body) run in the caller's scope, not the trusted one
        const bound = args.map(a =>
          typeof a === 'function' ? AsyncResource.bind(a as (...x: unknown[]) => unknown) : a
        );
        return invoke(scope, { effect, via: 'resource', args: [op, ...args] }, () => {
          client ??= adapter.open(name) as Record<string, unknown>;
          const fn = client[op];
          if (typeof fn !== 'function') {
            throw new EffectConfigError(
              'LTS0604',
              `the '${kind}' adapter's client has no method '${op}'`
            );
          }
          return (fn as (...x: unknown[]) => unknown).apply(client, bound);
        });
      };
    }
    const frozen = Object.freeze(wrapper);
    clients.set(key, frozen);
    return frozen;
  };

  return Object.freeze({
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      try {
        const { host, port } = fetchTarget(input);
        const request = netRequest(host, port, 'this.fx.fetch', 'capability');
        const scope = gate(request);
        const impl = owner.runtime().fetch();
        return Promise.resolve(
          invoke(scope, { effect: request.effect, via: 'fetch', args: [input, init] }, () =>
            impl(input, init)
          )
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    db<C extends object = ResourceClient>(name: string): C {
      return resource('db', name) as C;
    },
    resource<C extends object = ResourceClient>(kind: string, name: string): C {
      return resource(kind, name) as C;
    },
    env(name: string): string | undefined {
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new EffectConfigError(
          'LTS0603',
          `this.fx.env: invalid variable name ${JSON.stringify(name)}`
        );
      }
      const effect = `env:${name}`;
      const scope = gate({ effect, via: 'this.fx.env', source: 'capability' });
      return invoke(scope, { effect, via: 'env', args: [name] }, () => ORIGINAL_ENV[name]);
    },
    fs: Object.freeze(effectFs),
    run<T>(effect: string, fn: () => T): T {
      const canonical = validateEffect(effect, 'this.fx.run');
      const scope = gate({ effect: canonical, via: 'this.fx.run', source: 'capability' });
      // Not trusted: whatever fn does (network, files) is still checked
      if (!owner.runtime().around) return fn();
      return owner.runtime().around!(
        {
          effect: canonical,
          via: 'run',
          args: [],
          component: scope?.component ?? owner.componentName,
          handler: scope?.handler ?? '?',
          phase: scope?.phase ?? 'none'
        },
        fn
      ) as T;
    },
    has(effect: string): boolean {
      const scope = owner.scope();
      if (!scope) return true;
      return scope.matcher.allows([validateEffect(effect, 'this.fx.has')]);
    }
  });
}

// ===== An in-memory resource adapter (example and tests) =====

/** A row of a MemoryDb table. */
export type MemoryRow = { id: string } & Record<string, unknown>;

/** Client of one MemoryDb table, as `this.fx.db<MemoryTable<Todo>>('todos')` returns it. */
export interface MemoryTable<T extends { id: string } = MemoryRow> {
  list(): Promise<T[]>;
  get(id: string): Promise<T | undefined>;
  insert(row: Omit<T, 'id'> & { id?: string }): Promise<T>;
  update(id: string, patch: Partial<Omit<T, 'id'>>): Promise<T | undefined>;
  delete(id: string): Promise<boolean>;
}

/**
 * A process-local database for examples and tests. Rows are copied in and
 * out (structuredClone), so callers never share references with the store.
 * `seed()` and `rows()` bypass effect checks: use them in set-up code only.
 */
export class MemoryDb implements ResourceAdapter<MemoryTable<any>> {
  readonly operations = {
    list: 'read',
    get: 'read',
    insert: 'write',
    update: 'write',
    delete: 'write'
  } as const;
  private tables = new Map<string, Map<string, MemoryRow>>();
  private nextId = 1;

  open(name: string): MemoryTable<any> {
    const table = this.table(name);
    return {
      list: async () => [...table.values()].map(r => structuredClone(r)),
      get: async id => {
        const row = table.get(id);
        return row && structuredClone(row);
      },
      insert: async row => {
        const id = row.id ?? String(this.nextId++);
        const stored = { ...structuredClone(row), id } as MemoryRow;
        table.set(id, stored);
        return structuredClone(stored);
      },
      update: async (id, patch) => {
        const row = table.get(id);
        if (!row) return undefined;
        const updated = { ...row, ...structuredClone(patch), id };
        table.set(id, updated);
        return structuredClone(updated);
      },
      delete: async id => table.delete(id)
    };
  }

  /** Inserts rows directly (not checked; for set-up code). */
  seed(name: string, rows: Array<Record<string, unknown>>): void {
    const table = this.table(name);
    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : String(this.nextId++);
      table.set(id, { ...structuredClone(row), id });
    }
  }

  /** Current rows of a table (not checked; for assertions). */
  rows(name: string): MemoryRow[] {
    return [...this.table(name).values()].map(r => structuredClone(r));
  }

  private table(name: string): Map<string, MemoryRow> {
    let table = this.tables.get(name);
    if (!table) {
      table = new Map();
      this.tables.set(name, table);
    }
    return table;
  }
}
