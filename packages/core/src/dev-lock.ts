/**
 * Dev-server lock: `.livets/dev.json` in the project root records the running
 * dev server (pid, port, URL, log file), so a second `npm run dev` in the same
 * project says where the first one is instead of failing with EADDRINUSE.
 * Coding agents in particular tend to start a server that is already running.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

export interface DevLockInfo {
  pid: number;
  /** HTTP port of the app. */
  port: number;
  /** Port of the WebSocket broker. */
  wsPort: number;
  url: string;
  /** File stdout is redirected to, if any (Linux only), else null. */
  logPath: string | null;
  /** ISO 8601 */
  startedAt: string;
  cwd: string;
  /** Identifies the lock owner within its process. */
  token: string;
}

export interface DevLockHandle {
  path: string;
  info: DevLockInfo;
  /** Removes the lock file if it is still ours. Idempotent. */
  release(): void;
}

export class DevServerRunningError extends Error {
  constructor(public readonly running: DevLockInfo) {
    super(
      `LiveTS dev server already running at ${running.url} (pid ${running.pid}). ` +
        `Stop it with: kill ${running.pid}`
    );
    this.name = 'DevServerRunningError';
  }
}

export const DEV_LOCK_DIR = '.livets';
export const DEV_LOCK_FILE = 'dev.json';

/**
 * Exit code of an app under `livets dev` that found another dev server
 * running: the runner stops instead of waiting for a change.
 */
export const DEV_LOCKED_EXIT_CODE = 75;

/** The nearest directory at or above `start` that has a package.json; else `start`. */
export function findProjectRoot(start: string = process.cwd()): string {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

export function devLockPath(root: string): string {
  return path.join(root, DEV_LOCK_DIR, DEV_LOCK_FILE);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM: it exists but belongs to another user
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  // An exited child its parent has not reaped yet still answers signal 0
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true; // no /proc (macOS, Windows): trust kill(0)
  }
}

/** Reads a lock file; undefined if it is missing or unreadable. */
export function readDevLock(file: string): DevLockInfo | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DevLockInfo>;
    if (typeof value.pid !== 'number' || typeof value.port !== 'number') return undefined;
    return value as DevLockInfo;
  } catch {
    return undefined;
  }
}

/** Where stdout goes, when it is a regular file (Linux /proc only). */
export function detectLogPath(): string | null {
  try {
    const target = fs.readlinkSync('/proc/self/fd/1');
    if (!target.startsWith('/') || target.startsWith('/dev/')) return null;
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface AcquireDevLockOptions {
  root: string;
  port: number;
  wsPort: number;
  url: string;
  /**
   * How long to wait for a live owner on the same port to exit before giving
   * up (covers watch-mode restarts, where the old process is still stopping).
   * Default 2000 ms.
   */
  waitMs?: number;
  /**
   * Process that owns the lock. Default: this one. Under `livets dev` it is
   * the runner, which outlives restarts of the app.
   */
  pid?: number;
}

export type AcquireDevLockResult =
  | { status: 'acquired'; handle: DevLockHandle }
  /** A live server on another port holds the lock; this one is not recorded. */
  | { status: 'other-port'; running: DevLockInfo };

/**
 * Takes the project's dev lock. A lock whose pid is dead (or is the new owner's)
 * is stale and replaced. Throws DevServerRunningError when a live server on the
 * same port holds it.
 */
export function acquireDevLock(options: AcquireDevLockOptions): AcquireDevLockResult {
  const file = devLockPath(options.root);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const gitignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(gitignore)) fs.writeFileSync(gitignore, '*\n');

  const info: DevLockInfo = {
    pid: options.pid ?? process.pid,
    port: options.port,
    wsPort: options.wsPort,
    url: options.url,
    logPath: detectLogPath(),
    startedAt: new Date().toISOString(),
    cwd: process.cwd(),
    token: randomBytes(8).toString('hex')
  };
  const deadline = Date.now() + (options.waitMs ?? 2000);

  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(info, null, 2) + '\n', { flag: 'wx' });
      return { status: 'acquired', handle: createHandle(file, info) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const existing = readDevLock(file);
    if (!existing || existing.pid === info.pid || !isProcessAlive(existing.pid)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // someone else removed it first
      }
      continue;
    }
    if (existing.port !== options.port) {
      return { status: 'other-port', running: existing };
    }
    if (Date.now() >= deadline) throw new DevServerRunningError(existing);
    sleepSync(100);
  }
}

/** Removes the lock file at `file` if it belongs to `pid`. */
export function removeDevLock(file: string, pid: number): void {
  if (readDevLock(file)?.pid !== pid) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

function createHandle(file: string, info: DevLockInfo): DevLockHandle {
  let released = false;
  return {
    path: file,
    info,
    release() {
      if (released) return;
      released = true;
      const current = readDevLock(file);
      if (current?.pid === info.pid && current.token === info.token) {
        try {
          fs.unlinkSync(file);
        } catch {
          // already gone
        }
      }
    }
  };
}

/**
 * Whether LiveTSServer takes the lock by default: not in production, not under
 * `node --test`, and not with LIVETS_DEV_LOCK=0.
 */
export function devLockEnabledByDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === 'production' || env.NODE_ENV === 'test') return false;
  if (env.NODE_TEST_CONTEXT) return false;
  return env.LIVETS_DEV_LOCK !== '0' && env.LIVETS_DEV_LOCK !== 'false';
}
