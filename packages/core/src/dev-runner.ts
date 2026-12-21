/**
 * `livets dev`: runs the app in a child process, watches the project and
 * applies each change in the cheapest way that works (CSS reload, in-process
 * component swap, or drain + restart). Prints one machine-readable line per
 * reload:
 *
 *   [livets] start ok 840ms
 *   [livets] reload ok 18ms hot src/counter.ts
 *   [livets] reload failed src/counter.ts:14 Expected ";" but found "count"
 *
 * See docs/design/dev-reload.md.
 */

import { spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { watch, type FSWatcher } from 'fs';
import { createServer, type Server } from 'http';
import { isAbsolute, relative, resolve, sep } from 'path';
import { formatLocation, locateReloadError } from './dev-errors';
import {
  DEV_STATUS_PATH,
  type AppToRunner,
  type DevChangeResult,
  type DevStatus,
  type RunnerToApp
} from './dev';

export interface DevRunnerOptions {
  /** App entry file, e.g. src/index.ts. */
  entry: string;
  cwd?: string;
  /** Directories to watch. Default: the working directory. */
  watch?: string[];
  /** Extra arguments for node, before the entry. */
  nodeArgs?: string[];
  /** Arguments for the app, after the entry. */
  appArgs?: string[];
  /** Port used for the fallback status server until the app reports its own. Default: PORT or 3000. */
  port?: number;
  /** Where status lines go. Default: stdout. */
  log?: (line: string) => void;
}

const WATCHED = /\.(?:[cm]?[jt]s|[jt]sx|json|css|html)$/;
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'test-results',
  'playwright-report'
]);
const DEBOUNCE_MS = 60;
const READY_TIMEOUT_MS = 60_000;
const CHANGE_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const STDERR_CAP = 64 * 1024;

export const USAGE = `Usage: livets dev [options] <entry> [-- app args]

Runs <entry> (e.g. src/index.ts) with tsx, watches the project and reloads on
change, keeping component state. Prints one line per reload:
  [livets] reload ok <ms>ms <hot|css|restart> <files>
  [livets] reload failed <file>[:<line>] <message>

Options:
  --watch <dir>      directory to watch (repeatable; default: the current directory)
  --port <n>         app port, for the status endpoint while the app is down
                     (default: $PORT or 3000)
  --node-arg <arg>   extra argument for node (repeatable)
  -h, --help         show this help`;

export class DevRunner {
  private readonly cwd: string;
  private readonly entry: string;
  private readonly watchDirs: string[];
  private readonly nodeArgs: string[];
  private readonly appArgs: string[];
  private readonly log: (line: string) => void;
  private readonly secret: string;
  private port: number;
  private host = 'localhost';

  private child?: ChildProcess;
  private childReady = false;
  private stderr = '';
  private watchers: FSWatcher[] = [];
  private fallback?: Server;
  private status: DevStatus;
  private queue: Promise<void> = Promise.resolve();
  private pending = new Set<string>();
  private debounce?: ReturnType<typeof setTimeout>;
  private nextRequestId = 0;
  private requests = new Map<number, (result: DevChangeResult) => void>();
  private stopping = false;
  private reported = false;

  constructor(options: DevRunnerOptions) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.entry = options.entry;
    this.watchDirs = (options.watch?.length ? options.watch : ['.']).map(d => resolve(this.cwd, d));
    this.nodeArgs = options.nodeArgs ?? [];
    this.appArgs = options.appArgs ?? [];
    this.port = options.port ?? (Number(process.env.PORT) || 3000);
    this.log = options.log ?? (line => console.log(line));
    // One secret for the runner's lifetime: tokens survive every restart
    this.secret = process.env.LIVETS_SECRET || randomBytes(32).toString('base64url');
    this.status = { seq: 0, status: 'ok', mode: 'start', files: [], at: new Date().toISOString() };
  }

  /** Starts the app and the watcher. Resolves once the first start finished (ok or failed). */
  start(): Promise<void> {
    for (const dir of this.watchDirs) {
      let watcher: FSWatcher;
      try {
        watcher = watch(dir, { recursive: true }, (_event, name) => {
          if (name) this.onFileEvent(resolve(dir, name.toString()));
        });
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
          throw new Error('livets dev needs Node 20 or later (recursive file watching)');
        }
        throw e;
      }
      watcher.on('error', e => console.error('[livets] watcher error:', e));
      this.watchers.push(watcher);
    }
    return this.enqueue(() => this.startChild('start', [], Date.now()));
  }

  /** Stops the app (draining it) and the watcher. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    if (this.debounce) clearTimeout(this.debounce);
    await this.queue.catch(() => {});
    await this.stopChild();
    await this.closeFallback();
  }

  getStatus(): DevStatus {
    return this.status;
  }

  // ----- Watching -----

  private onFileEvent(file: string): void {
    if (this.stopping || !this.isWatched(file)) return;
    this.pending.add(file);
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      const files = [...this.pending];
      this.pending.clear();
      void this.enqueue(() => this.applyChanges(files));
    }, DEBOUNCE_MS);
  }

  private isWatched(file: string): boolean {
    if (!WATCHED.test(file)) return false;
    const rel = relative(this.cwd, file);
    const parts = (rel.startsWith('..') || isAbsolute(rel) ? file : rel).split(sep);
    const base = parts[parts.length - 1] ?? '';
    if (base.endsWith('~') || base.startsWith('.#')) return false;
    return !parts.slice(0, -1).some(p => IGNORED_DIRS.has(p) || p.startsWith('.'));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task).catch(e => console.error('[livets] dev runner error:', e));
    this.queue = run;
    return run;
  }

  private rel(file: string): string {
    const r = relative(this.cwd, file);
    return (r && !r.startsWith('..') ? r : file).split(sep).join('/');
  }

  // ----- Applying changes -----

  private async applyChanges(files: string[]): Promise<void> {
    if (this.stopping || files.length === 0) return;
    const t0 = Date.now();
    const names = files.map(f => this.rel(f));
    if (!this.child || !this.childReady) {
      // App is down (failed start or crash): try again with the new code
      await this.stopChild();
      await this.startChild('restart', names, t0);
      return;
    }
    const result = await this.request(files);
    if (result.action === 'done') {
      for (const note of result.fresh) this.log(`[livets] note ${note}`);
      this.report({ status: 'ok', mode: result.mode, files: names, ms: Date.now() - t0 });
      return;
    }
    if (result.action === 'failed') {
      this.report({
        status: 'failed',
        mode: 'hot',
        files: names,
        ms: Date.now() - t0,
        file: result.file,
        line: result.line,
        message: result.message
      });
      return;
    }
    await this.stopChild();
    await this.startChild('restart', names, t0);
  }

  /** Asks the app to apply changes in place; a timeout or a dead app means restart. */
  private request(files: string[]): Promise<DevChangeResult> {
    const child = this.child;
    return new Promise(resolvePromise => {
      const id = ++this.nextRequestId;
      const done = (result: DevChangeResult) => {
        clearTimeout(timer);
        child?.off('exit', onExit);
        this.requests.delete(id);
        resolvePromise(result);
      };
      const timer = setTimeout(
        () => done({ action: 'restart', reason: 'no answer from the app' }),
        CHANGE_TIMEOUT_MS
      );
      const onExit = () => done({ action: 'restart', reason: 'app exited' });
      child?.once('exit', onExit);
      this.requests.set(id, done);
      const message: RunnerToApp = { type: 'livets:change', id, files };
      try {
        child?.send(message);
      } catch {
        done({ action: 'restart', reason: 'app not reachable' });
      }
    });
  }

  private report(update: Omit<DevStatus, 'seq' | 'at'>): void {
    // The first start is seq 0; every later reload adds one
    this.status = {
      ...update,
      seq: this.reported ? this.status.seq + 1 : 0,
      at: new Date().toISOString()
    };
    this.reported = true;
    const verb = update.mode === 'start' ? 'start' : 'reload';
    if (update.status === 'ok') {
      const detail = update.mode === 'start' ? '' : ` ${update.mode} ${update.files.join(' ')}`;
      this.log(`[livets] ${verb} ok ${update.ms ?? 0}ms${detail}`);
    } else {
      const where = formatLocation(
        { file: update.file, line: update.line, message: update.message ?? '' },
        update.files[0] ?? this.entry
      );
      this.log(`[livets] ${verb} failed ${where} ${update.message ?? 'unknown error'}`);
    }
    this.pushStatus();
  }

  private pushStatus(): void {
    if (!this.child?.connected) return;
    const message: RunnerToApp = { type: 'livets:status', status: this.status };
    try {
      this.child.send(message);
    } catch {
      // app gone; it will get the status after its next start
    }
  }

  // ----- Child process -----

  private async startChild(mode: 'start' | 'restart', files: string[], t0: number): Promise<void> {
    if (this.stopping) return;
    await this.closeFallback();
    this.stderr = '';
    this.childReady = false;
    let hello = false;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', ...this.nodeArgs, this.entry, ...this.appArgs],
      {
        cwd: this.cwd,
        env: {
          ...process.env,
          LIVETS_DEV: '1',
          LIVETS_DEV_RUNNER: '1',
          LIVETS_SECRET: this.secret
        },
        stdio: ['inherit', 'inherit', 'pipe', 'ipc']
      }
    );
    this.child = child;
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_CAP);
    });
    child.on('message', (raw: unknown) => {
      const message = raw as AppToRunner;
      if (message?.type === 'livets:hello') {
        this.port = message.port;
        this.host = message.host;
        hello = true;
      } else if (message?.type === 'livets:result') {
        const { type: _type, id, ...result } = message;
        this.requests.get(id)?.(result as DevChangeResult);
      }
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      const wasReady = this.childReady;
      this.child = undefined;
      this.childReady = false;
      if (wasReady && !this.stopping) {
        // Crashed (or exited) on its own, outside a reload we started
        const loc = locateReloadError(this.stderr, this.cwd);
        this.log(`[livets] exited ${code ?? signal}`);
        this.status = {
          seq: this.status.seq + 1,
          status: 'failed',
          mode: 'restart',
          files: [],
          file: loc.file,
          line: loc.line,
          message: loc.message || `app exited (${code ?? signal})`,
          at: new Date().toISOString()
        };
        void this.startFallback();
      }
    });

    const outcome = await this.waitReady(child, () => hello);
    const ms = Date.now() - t0;
    if (outcome === 'ready') {
      this.childReady = true;
      this.report({ status: 'ok', mode, files, ms });
      return;
    }
    if (outcome === 'timeout') {
      await this.stopChild();
    }
    const loc =
      outcome === 'timeout'
        ? { message: `app did not answer ${DEV_STATUS_PATH} within ${READY_TIMEOUT_MS}ms` }
        : locateReloadError(this.stderr || 'app exited during startup', this.cwd);
    this.report({
      status: 'failed',
      mode,
      files,
      ms,
      file: 'file' in loc ? loc.file : undefined,
      line: 'line' in loc ? loc.line : undefined,
      message: loc.message
    });
    await this.startFallback();
  }

  /** Waits until the app answers its dev status endpoint, or exits. */
  private async waitReady(
    child: ChildProcess,
    helloReceived: () => boolean
  ): Promise<'ready' | 'exited' | 'timeout'> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) return 'exited';
      if (this.stopping) return 'exited';
      if (helloReceived()) {
        try {
          const res = await fetch(`${this.baseUrl()}${DEV_STATUS_PATH}`);
          if (res.ok) return 'ready';
        } catch {
          // not listening yet
        }
      }
      await new Promise(r => setTimeout(r, 50));
    }
    return 'timeout';
  }

  private baseUrl(): string {
    if (['0.0.0.0', '::', '[::]', ''].includes(this.host)) return `http://localhost:${this.port}`;
    const host = this.host.includes(':') ? `[${this.host}]` : this.host;
    return `http://${host}:${this.port}`;
  }

  /** Drains the app over IPC, then falls back to SIGTERM and SIGKILL. */
  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.childReady = false;
    if (child.exitCode !== null || child.signalCode !== null) {
      this.child = undefined;
      return;
    }
    const exited = new Promise<void>(r => child.once('exit', () => r()));
    const within = (ms: number) =>
      Promise.race([exited.then(() => true), new Promise<boolean>(r => setTimeout(r, ms, false))]);
    try {
      const message: RunnerToApp = { type: 'livets:shutdown' };
      child.send(message);
    } catch {
      child.kill('SIGTERM');
    }
    if (!(await within(SHUTDOWN_TIMEOUT_MS))) {
      child.kill('SIGTERM');
      if (!(await within(2000))) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    if (this.child === child) this.child = undefined;
  }

  // ----- Fallback status server (while the app is down) -----

  private async startFallback(): Promise<void> {
    if (this.fallback || this.stopping) return;
    const server = createServer((req, res) => {
      if (req.url?.split('?')[0] === DEV_STATUS_PATH) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(this.status));
        return;
      }
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '1' });
      const where = this.status.file
        ? `${this.status.file}${this.status.line ? `:${this.status.line}` : ''}\n`
        : '';
      res.end(`LiveTS dev: the app is not running.\n${where}${this.status.message ?? ''}\n`);
    });
    this.fallback = server;
    await new Promise<void>(r => {
      server.once('error', e => {
        console.error(`[livets] status server on port ${this.port} failed:`, e.message);
        if (this.fallback === server) this.fallback = undefined;
        r();
      });
      server.listen(this.port, this.host === 'localhost' ? undefined : this.host, () => r());
    });
  }

  private async closeFallback(): Promise<void> {
    const server = this.fallback;
    if (!server) return;
    this.fallback = undefined;
    server.closeAllConnections?.();
    await new Promise<void>(r => server.close(() => r()));
  }
}

/** Parses `livets dev` arguments. Returns null for --help. */
export function parseDevArgs(argv: string[]): DevRunnerOptions | null {
  const options: DevRunnerOptions = { entry: '', watch: [], nodeArgs: [], appArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '-h' || arg === '--help') return null;
    else if (arg === '--watch') options.watch!.push(value());
    else if (arg === '--port') options.port = Number(value());
    else if (arg === '--node-arg') options.nodeArgs!.push(value());
    else if (arg === '--') {
      options.appArgs = argv.slice(i + 1);
      break;
    } else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else if (!options.entry) options.entry = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.entry) throw new Error('missing <entry>');
  return options;
}

/** CLI entry: `livets dev …`. */
export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command !== 'dev') {
    console.log(USAGE);
    process.exitCode = command === undefined || command === '-h' || command === '--help' ? 0 : 1;
    return;
  }
  let options: DevRunnerOptions | null;
  try {
    options = parseDevArgs(rest);
  } catch (e) {
    console.error(`livets dev: ${e instanceof Error ? e.message : e}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (!options) {
    console.log(USAGE);
    return;
  }
  const runner = new DevRunner(options);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void runner.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await runner.start();
}
