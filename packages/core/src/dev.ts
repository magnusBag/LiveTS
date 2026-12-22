/**
 * Dev reload, inside the app process: the `/livets/dev/status` endpoint, the
 * IPC link to the `livets dev` runner, and the module reloader behind hot
 * swaps. See docs/design/dev-reload.md.
 */

import type { Hono } from 'hono';
import { readFile } from 'fs/promises';
import { relative } from 'path';
import { pathToFileURL } from 'url';
import { LiveComponent, LiveView } from './live-view';
import { locateReloadError } from './dev-errors';
import { devRunnerPid } from './dev-state';
import type { DevFrame } from './protocol';
import { definedStoreCount } from './store';
import type { ComponentProps } from './types';

type ComponentClass = (new (props?: ComponentProps) => LiveView<any, any>) & { persist?: boolean };
type ModuleExports = Record<string, unknown>;

export const DEV_STATUS_PATH = '/livets/dev/status';

/** Last reload, as printed by the runner and served at `/livets/dev/status`. */
export interface DevStatus {
  /** Increases by one per reload (0 = the first start). */
  seq: number;
  status: 'ok' | 'failed';
  mode: 'start' | 'restart' | 'hot' | 'css';
  /** Changed files that caused it, relative to the working directory. */
  files: string[];
  /** Where it failed, when known. */
  file?: string;
  line?: number;
  message?: string;
  ms?: number;
  at: string;
}

export interface DevSwapResult {
  /** Live components replaced. */
  components: number;
  /** Notes for components whose state no longer fit and were mounted fresh. */
  fresh: string[];
  errors: unknown[];
}

/** What the controller needs from the server. */
export interface DevHost {
  /** Classes registered on a route or used by a live component. */
  classesInUse(): Iterable<unknown>;
  swapClasses(pairs: Map<unknown, ComponentClass>): Promise<DevSwapResult>;
  broadcastDev(frame: DevFrame): void;
  shutdown(): Promise<void>;
}

/** Result of handling a batch of changed files, sent back to the runner. */
export type DevChangeResult =
  | { action: 'done'; mode: 'hot' | 'css'; components: number; fresh: string[] }
  | { action: 'restart'; reason: string }
  | { action: 'failed'; file?: string; line?: number; message: string };

type Prepared =
  | { action: 'swap'; file: string; pairs: Map<unknown, ComponentClass>; fresh: ModuleExports }
  | Exclude<DevChangeResult, { action: 'done' }>;

// Messages between the runner (parent) and the app (child)
export type RunnerToApp =
  | { type: 'livets:change'; id: number; files: string[] }
  | { type: 'livets:shutdown' }
  | { type: 'livets:status'; status: DevStatus };
export type AppToRunner =
  | { type: 'livets:hello'; port: number; host: string; lockPath?: string }
  | ({ type: 'livets:result'; id: number } & DevChangeResult);

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const CSS_FILE = /\.css$/;

// tsc compiles `import()` to `require()` under CommonJS; keep a real dynamic import
const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<ModuleExports>;

function isLiveViewClass(value: unknown): value is ComponentClass {
  return typeof value === 'function' && value.prototype instanceof LiveView;
}

function isChildClass(value: unknown): boolean {
  return typeof value === 'function' && value.prototype instanceof LiveComponent;
}

// Only one server per process talks to the runner
let ipcClaimed = false;

export class DevController {
  private status: DevStatus = {
    seq: 0,
    status: 'ok',
    mode: 'start',
    files: [],
    at: new Date().toISOString()
  };
  // file -> exports of its latest hot version
  private latest = new Map<string, ModuleExports>();
  // file -> every version of its classes by export name. Live components can
  // lag behind `latest`, when a version loaded but could not mount or render.
  private versions = new Map<string, Map<string, Set<unknown>>>();
  private hotVersion = 0;

  constructor(
    private readonly host: DevHost,
    app: Hono,
    info: { port: number; host: string; lockPath?: string },
    private readonly cwd = process.cwd()
  ) {
    app.get(DEV_STATUS_PATH, c => {
      c.header('Cache-Control', 'no-store');
      return c.json(this.status);
    });
    if (devRunnerPid() !== undefined && !ipcClaimed) {
      ipcClaimed = true;
      process.on('message', message => void this.onRunnerMessage(message as RunnerToApp));
      // The runner died without stopping us (kill -9): do not linger on the port
      process.once('disconnect', () => void this.shutdownAndExit());
      this.sendToRunner({ type: 'livets:hello', ...info });
      // The IPC channel alone must not keep the app alive
      (process.channel as { unref?: () => void } | undefined)?.unref?.();
    }
  }

  getStatus(): DevStatus {
    return this.status;
  }

  private sendToRunner(message: AppToRunner): void {
    try {
      process.send?.(message);
    } catch {
      // runner gone; nothing to report to
    }
  }

  private async onRunnerMessage(message: RunnerToApp): Promise<void> {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'livets:change': {
        let result: DevChangeResult;
        try {
          result = await this.handleChanges(message.files);
        } catch (e) {
          result = { action: 'restart', reason: e instanceof Error ? e.message : String(e) };
        }
        this.sendToRunner({ type: 'livets:result', id: message.id, ...result });
        return;
      }
      case 'livets:status':
        this.status = message.status;
        return;
      case 'livets:shutdown':
        await this.shutdownAndExit();
    }
  }

  private async shutdownAndExit(): Promise<void> {
    try {
      await this.host.shutdown();
    } finally {
      process.exit(0);
    }
  }

  /**
   * Applies a batch of changed files (absolute paths) without a restart, if
   * possible: CSS is reloaded in the browsers, component-only modules are
   * swapped in place. Anything else asks the runner to restart.
   */
  async handleChanges(files: string[]): Promise<DevChangeResult> {
    const css = files.filter(f => CSS_FILE.test(f));
    const code = files.filter(f => !CSS_FILE.test(f));

    let components = 0;
    let fresh: string[] = [];
    if (code.length > 0) {
      const prepared: Array<Extract<Prepared, { action: 'swap' }>> = [];
      for (const file of code) {
        const p = await this.prepareSwap(file);
        if (p.action !== 'swap') return p;
        prepared.push(p);
      }
      const pairs = new Map<unknown, ComponentClass>();
      for (const p of prepared) {
        for (const [oldClass, newClass] of p.pairs) pairs.set(oldClass, newClass);
        this.latest.set(p.file, p.fresh);
      }
      const result = await this.host.swapClasses(pairs);
      if (result.errors.length > 0) {
        const loc = locateReloadError(result.errors[0], this.cwd);
        return {
          action: 'failed',
          file: loc.file ?? this.rel(code[0]!),
          line: loc.file ? loc.line : undefined,
          message: loc.message
        };
      }
      components = result.components;
      fresh = result.fresh;
    }
    if (css.length > 0) this.host.broadcastDev({ type: 'css' });
    return { action: 'done', mode: code.length > 0 ? 'hot' : 'css', components, fresh };
  }

  private rel(file: string): string {
    return relative(this.cwd, file) || file;
  }

  /** Loads the new version of a component-only module and pairs old/new classes by name. */
  private async prepareSwap(file: string): Promise<Prepared> {
    const name = this.rel(file);
    if (!CODE_FILE.test(file)) return { action: 'restart', reason: `${name} is not a module` };

    const cjs = require.cache[file];
    if (!cjs && !this.latest.has(file) && !(await this.definesClassInUse(file))) {
      // Importing it to look at its exports could run code the app never
      // loaded (a seed script, a test)
      return { action: 'restart', reason: `${name} has no component in use` };
    }
    let previous = this.latest.get(file) ?? (cjs?.exports as ModuleExports | undefined);
    if (!previous) {
      try {
        // The instance the app already loaded (same URL, so from the ESM cache)
        previous = await dynamicImport(pathToFileURL(file).href);
      } catch {
        return { action: 'restart', reason: `${name} could not be loaded in place` };
      }
    }

    const entries = Object.entries(previous).filter(([key]) => key !== '__esModule');
    if (entries.length === 0 || !entries.every(([, value]) => isLiveViewClass(value))) {
      return { action: 'restart', reason: `${name} exports more than LiveView components` };
    }
    if (entries.some(([, value]) => isChildClass(value))) {
      // Parents in other modules import the class directly and would keep the old one
      return { action: 'restart', reason: `${name} exports a LiveComponent` };
    }
    const versions = this.versionsOf(file, entries);
    const inUse = new Set(this.host.classesInUse());
    if (![...versions.values()].some(classes => [...classes].some(cls => inUse.has(cls)))) {
      return { action: 'restart', reason: `${name} has no component in use` };
    }

    let next: ModuleExports;
    const storesBefore = definedStoreCount();
    try {
      if (cjs) {
        delete require.cache[file];
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          next = require(file) as ModuleExports;
        } catch (e) {
          require.cache[file] = cjs; // keep the running version
          throw e;
        }
      } else {
        next = await dynamicImport(`${pathToFileURL(file).href}?livets-hot=${++this.hotVersion}`);
      }
    } catch (e) {
      const loc = locateReloadError(e, this.cwd);
      return {
        action: 'failed',
        file: loc.file ?? name,
        line: loc.file ? loc.line : undefined,
        message: loc.message
      };
    }

    if (definedStoreCount() !== storesBefore) {
      // A second definition of a store cannot share the first one's value
      return { action: 'restart', reason: `${name} defines a store` };
    }

    const nextEntries = Object.entries(next).filter(([key]) => key !== '__esModule');
    if (!nextEntries.every(([, value]) => isLiveViewClass(value))) {
      return { action: 'restart', reason: `${name} now exports more than LiveView components` };
    }
    if (nextEntries.some(([, value]) => isChildClass(value))) {
      return { action: 'restart', reason: `${name} now exports a LiveComponent` };
    }
    const pairs = new Map<unknown, ComponentClass>();
    for (const [key] of entries) {
      const newClass = next[key];
      if (!isLiveViewClass(newClass)) {
        return { action: 'restart', reason: `${name}: export ${key} was removed or renamed` };
      }
      for (const oldClass of versions.get(key)!) pairs.set(oldClass, newClass);
    }
    return { action: 'swap', file, pairs, fresh: next };
  }

  /** Adds the classes to the file's known versions and returns all of them. */
  private versionsOf(file: string, entries: [string, unknown][]): Map<string, Set<unknown>> {
    let versions = this.versions.get(file);
    if (!versions) this.versions.set(file, (versions = new Map()));
    for (const [key, cls] of entries) {
      let classes = versions.get(key);
      if (!classes) versions.set(key, (classes = new Set()));
      classes.add(cls);
    }
    return versions;
  }

  /** Whether the file's source declares a class with the name of one in use. */
  private async definesClassInUse(file: string): Promise<boolean> {
    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch {
      return false; // deleted
    }
    const names = new Set<string>();
    for (const cls of this.host.classesInUse()) names.add((cls as { name: string }).name);
    return [...source.matchAll(/\bclass\s+([\w$]+)/g)].some(m => names.has(m[1]!));
  }
}
