/**
 * Ambient effect interception (layer b of declared effects; see
 * docs/design/effects.md).
 *
 * Patches, once per process, the global `fetch`, `http`/`https`
 * `request`/`get`, `net`/`tls` connections, common `fs` and `fs.promises`
 * functions, `process.env`, `child_process` and `worker_threads.Worker`. Outside an effect scope (app
 * start-up, HTTP routes, unchecked components) the patched functions only
 * cost an AsyncLocalStorage lookup and do nothing else. Inside a scope they check the
 * effect against the scope's declarations, like `this.fx` does.
 *
 * This is defense in depth, not a sandbox. It does not see references
 * captured before the patch, work handed to code running outside the scope,
 * child processes and workers once started, native addons, or functions not
 * on the list below.
 */

// `import x = require()`: the patches must land on the real module objects,
// not on the copies `import * as` makes under esModuleInterop.
import childProcess = require('child_process');
import fs = require('fs');
import http = require('http');
import https = require('https');
import nodeModule = require('module');
import net = require('net');
import tls = require('tls');
import workerThreads = require('worker_threads');
import {
  ORIGINAL_ENV,
  EffectViolationError,
  ambientScope,
  fetchTarget,
  fsPath,
  fsRequest,
  netRequest,
  runSyncTrusted,
  type EffectRequest,
  type EffectScope
} from './effects';

let installed = false;

/** True once installAmbientInterception() has run in this process. */
export function isAmbientInterceptionInstalled(): boolean {
  return installed;
}

/** Checks `request` in the current scope; throws EffectViolationError if blocked. */
function check(scope: EffectScope, request: EffectRequest): void {
  const violation = scope.runtime.check(scope, request);
  if (violation) throw new EffectViolationError(violation, scope.runtime.production);
}

/** Copies symbol-keyed properties (e.g. util.promisify.custom) onto a wrapper. */
function copySymbols(from: object, to: object): void {
  for (const sym of Object.getOwnPropertySymbols(from)) {
    const desc = Object.getOwnPropertyDescriptor(from, sym);
    if (desc) Object.defineProperty(to, sym, desc);
  }
}

type AnyFn = (...args: any[]) => any;

function wrap(
  target: Record<string, unknown>,
  name: string,
  checkArgs: (scope: EffectScope, args: unknown[]) => void,
  returnsPromise = false
): void {
  const original = target[name];
  if (typeof original !== 'function') return;
  const wrapper = function (this: unknown, ...args: unknown[]): unknown {
    const scope = ambientScope();
    if (!scope) return (original as AnyFn).apply(this, args);
    if (returnsPromise) {
      try {
        checkArgs(scope, args);
      } catch (error) {
        return Promise.reject(error);
      }
    } else {
      checkArgs(scope, args);
    }
    // The original's own synchronous internals (sockets, env reads) are not re-checked
    return runSyncTrusted(() => (original as AnyFn).apply(this, args));
  };
  Object.defineProperty(wrapper, 'name', { value: (original as AnyFn).name });
  copySymbols(original as object, wrapper);
  target[name] = wrapper;
}

// ----- network -----

function stripPort(host: string): string {
  return /^[^:]+:\d+$/.test(host) ? host.slice(0, host.lastIndexOf(':')) : host;
}

function httpTarget(args: unknown[], defaultPort: number): { host: string; port: string } {
  const [a0, a1] = args;
  let host = 'localhost';
  let port = String(defaultPort);
  let opts: Record<string, unknown> | undefined;
  if (typeof a0 === 'string' || a0 instanceof URL) {
    const url = new URL(String(a0));
    host = url.hostname;
    port = url.port || port;
    if (a1 && typeof a1 === 'object') opts = a1 as Record<string, unknown>;
  } else if (a0 && typeof a0 === 'object') {
    opts = a0 as Record<string, unknown>;
  }
  if (opts) {
    if (typeof opts.socketPath === 'string') return { host: `unix:${opts.socketPath}`, port: '' };
    if (typeof opts.hostname === 'string') host = opts.hostname;
    else if (typeof opts.host === 'string') host = stripPort(opts.host);
    if (opts.port !== undefined && opts.port !== null) port = String(opts.port);
    else if (opts.defaultPort !== undefined) port = String(opts.defaultPort);
  }
  return { host, port };
}

function socketTarget(args: unknown[]): { host: string; port: string } | undefined {
  // net.connect() calls socket.connect([options, cb]) with normalized args
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const first = list[0];
  if (first && typeof first === 'object') {
    const o = first as Record<string, unknown>;
    if (typeof o.path === 'string') return { host: `unix:${o.path}`, port: '' };
    return {
      host: typeof o.host === 'string' ? o.host : 'localhost',
      port: o.port === undefined ? '' : String(o.port)
    };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return { host: typeof list[1] === 'string' ? list[1] : 'localhost', port: String(first) };
  }
  if (typeof first === 'string') return { host: `unix:${first}`, port: '' };
  return undefined;
}

function installNetwork(): void {
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === 'function') {
    const wrapped = function fetch(
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> {
      const scope = ambientScope();
      if (!scope) return originalFetch(input, init);
      let target: { host: string; port: string };
      try {
        target = fetchTarget(input);
      } catch {
        return originalFetch(input, init); // an invalid URL: let fetch reject it
      }
      try {
        check(scope, netRequest(target.host, target.port, 'fetch', 'ambient'));
      } catch (error) {
        return Promise.reject(error);
      }
      return originalFetch(input, init);
    };
    globalThis.fetch = wrapped as typeof globalThis.fetch;
  }

  for (const [mod, label, defaultPort] of [
    [http, 'http', 80],
    [https, 'https', 443]
  ] as const) {
    for (const name of ['request', 'get']) {
      wrap(mod as unknown as Record<string, unknown>, name, (scope, args) => {
        const t = httpTarget(args, defaultPort);
        check(scope, netRequest(t.host, t.port, `${label}.${name}`, 'ambient'));
      });
    }
  }

  for (const name of ['connect', 'createConnection']) {
    wrap(net as unknown as Record<string, unknown>, name, (scope, args) => {
      const t = socketTarget(args);
      if (t) check(scope, netRequest(t.host, t.port, `net.${name}`, 'ambient'));
    });
  }
  wrap(tls as unknown as Record<string, unknown>, 'connect', (scope, args) => {
    const t = socketTarget(args);
    if (t) check(scope, netRequest(t.host, t.port, 'tls.connect', 'ambient'));
  });
  // Catch-all: every TCP socket (HTTP agents, tls, net) ends in Socket#connect
  wrap(net.Socket.prototype as unknown as Record<string, unknown>, 'connect', (scope, args) => {
    const t = socketTarget(args);
    if (t) check(scope, netRequest(t.host, t.port, 'net.Socket#connect', 'ambient'));
  });
}

// ----- file system -----

const FS_READ = ['readFile', 'readdir', 'stat', 'access', 'opendir'];
const FS_WRITE = [
  'writeFile',
  'appendFile',
  'mkdir',
  'rm',
  'rmdir',
  'unlink',
  'truncate',
  'mkdtemp'
];

function openIsRead(flags: unknown): boolean {
  if (flags === undefined || flags === null) return true;
  if (typeof flags === 'number') return (flags & 3) === 0; // O_RDONLY
  return /^(r|rs|sr)$/.test(String(flags));
}

function checkPath(scope: EffectScope, p: unknown, action: 'read' | 'write', via: string): void {
  const abs = fsPath(p);
  if (abs !== undefined) check(scope, fsRequest(abs, action, via, 'ambient'));
}

function installFsOn(target: Record<string, unknown>, prefix: string, sync: boolean): void {
  const variants = (name: string) => (sync ? [name, `${name}Sync`] : [name]);
  for (const base of FS_READ) {
    for (const name of variants(base)) {
      wrap(
        target,
        name,
        (scope, args) => checkPath(scope, args[0], 'read', `${prefix}${name}`),
        !sync
      );
    }
  }
  for (const base of FS_WRITE) {
    for (const name of variants(base)) {
      wrap(
        target,
        name,
        (scope, args) => checkPath(scope, args[0], 'write', `${prefix}${name}`),
        !sync
      );
    }
  }
  for (const base of ['rename', 'copyFile', 'cp']) {
    for (const name of variants(base)) {
      wrap(
        target,
        name,
        (scope, args) => {
          checkPath(scope, args[0], base === 'rename' ? 'write' : 'read', `${prefix}${name}`);
          checkPath(scope, args[1], 'write', `${prefix}${name}`);
        },
        !sync
      );
    }
  }
  for (const name of variants('open')) {
    wrap(
      target,
      name,
      (scope, args) =>
        checkPath(scope, args[0], openIsRead(args[1]) ? 'read' : 'write', `${prefix}${name}`),
      !sync
    );
  }
  if (sync) {
    wrap(target, 'existsSync', (scope, args) =>
      checkPath(scope, args[0], 'read', `${prefix}existsSync`)
    );
    wrap(target, 'exists', (scope, args) => checkPath(scope, args[0], 'read', `${prefix}exists`));
    wrap(target, 'createReadStream', (scope, args) =>
      checkPath(scope, args[0], 'read', `${prefix}createReadStream`)
    );
    wrap(target, 'createWriteStream', (scope, args) =>
      checkPath(scope, args[0], 'write', `${prefix}createWriteStream`)
    );
  }
}

function installFs(): void {
  installFsOn(fs as unknown as Record<string, unknown>, 'fs.', true);
  installFsOn(fs.promises as unknown as Record<string, unknown>, 'fs.promises.', false);
}

// ----- process.env -----

/**
 * Variables Node itself reads at run time, also asynchronously on behalf of
 * a handler (e.g. worker message dispatch reads WATCH_REPORT_DEPENDENCIES).
 * They configure Node, hold no secrets, and are not checked.
 */
const NODE_INTERNAL_ENV = new Set([
  'WATCH_REPORT_DEPENDENCIES',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_V8_COVERAGE',
  'NODE_UNIQUE_ID',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE'
]);

function installEnv(): void {
  const target = ORIGINAL_ENV;
  // Blocked reads: throw in development, behave as unset in production
  const blockedRead = (scope: EffectScope, request: EffectRequest): boolean => {
    try {
      check(scope, request);
      return false;
    } catch (error) {
      if (scope.runtime.production) return true;
      throw error;
    }
  };
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'string' && !NODE_INTERNAL_ENV.has(prop)) {
        const scope = ambientScope();
        if (
          scope &&
          blockedRead(scope, { effect: `env:${prop}`, via: 'process.env', source: 'ambient' })
        ) {
          return undefined;
        }
      }
      return Reflect.get(t, prop);
    },
    has(t, prop) {
      if (typeof prop === 'string' && !NODE_INTERNAL_ENV.has(prop)) {
        const scope = ambientScope();
        if (
          scope &&
          blockedRead(scope, { effect: `env:${prop}`, via: 'process.env (in)', source: 'ambient' })
        ) {
          return false;
        }
      }
      return Reflect.has(t, prop);
    },
    set(t, prop, value) {
      if (typeof prop === 'string') {
        const scope = ambientScope();
        if (scope)
          check(scope, { effect: `env:${prop}`, via: 'process.env (write)', source: 'ambient' });
      }
      return Reflect.set(t, prop, value);
    },
    deleteProperty(t, prop) {
      if (typeof prop === 'string') {
        const scope = ambientScope();
        if (scope)
          check(scope, { effect: `env:${prop}`, via: 'process.env (delete)', source: 'ambient' });
      }
      return Reflect.deleteProperty(t, prop);
    },
    ownKeys(t) {
      const scope = ambientScope();
      // Listing every variable needs env:*
      if (scope) check(scope, { effect: 'env:*', via: 'process.env (keys)', source: 'ambient' });
      return Reflect.ownKeys(t);
    }
  });
  process.env = proxy;
}

// ----- child processes -----

function installChildProcess(): void {
  for (const name of [
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
    'fork'
  ]) {
    wrap(childProcess as unknown as Record<string, unknown>, name, (scope, args) => {
      const raw = String(args[0] ?? '');
      // exec takes a shell command line: its first word is the program
      const program =
        name.startsWith('exec') && !name.startsWith('execFile')
          ? (raw.trim().split(/\s+/)[0] ?? '')
          : raw;
      const command = name === 'fork' ? 'node' : program.split('/').pop() || program;
      check(scope, { effect: `proc:${command}`, via: `child_process.${name}`, source: 'ambient' });
    });
  }
}

function installWorkers(): void {
  const Original = workerThreads.Worker;
  // A subclass, so `instanceof Worker` and static members keep working
  class Worker extends Original {
    constructor(...args: ConstructorParameters<typeof Original>) {
      const scope = ambientScope();
      if (!scope) {
        super(...args);
        return;
      }
      check(scope, { effect: 'proc:worker', via: 'new Worker', source: 'ambient' });
      // The constructor copies process.env; that read is not the handler's
      return runSyncTrusted(() => Reflect.construct(Original, args, new.target) as Worker);
    }
  }
  (workerThreads as { Worker: typeof Original }).Worker = Worker;
}

/**
 * Installs ambient interception for this process (idempotent). LiveTS calls
 * it when the first checked component runs; call it yourself at start-up to
 * also cover modules that capture `fs`/`fetch` references at import time.
 */
export function installAmbientInterception(): void {
  if (installed) return;
  installed = true;
  installNetwork();
  installFs();
  installEnv();
  installChildProcess();
  installWorkers();
  // ESM named imports of builtins (import { readFile } from 'node:fs') follow the patch
  nodeModule.syncBuiltinESMExports();
}
