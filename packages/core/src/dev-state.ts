/**
 * Dev-mode state handling: a file-backed StateStore that survives a process
 * restart, and the rule that decides whether saved state still fits a
 * component after its code changed. See docs/design/dev-reload.md.
 */

import { createHash } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { StateStore } from './state-store';

type Kind = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null' | 'other';

function kindOf(value: unknown): Kind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'object') return t;
  return 'other';
}

/**
 * Compares a saved state snapshot with the snapshot of a freshly mounted
 * instance. Returns null when the saved state fits (same keys, and the same
 * kind of value per key; null/undefined matches anything), else a short
 * description such as `added: label; removed: total; changed: count`.
 */
export function stateShapeMismatch(saved: unknown, fresh: unknown): string | null {
  const savedKind = kindOf(saved);
  const freshKind = kindOf(fresh);
  if (savedKind !== 'object' || freshKind !== 'object') {
    if (savedKind === freshKind || savedKind === 'null' || freshKind === 'null') return null;
    return `changed: state is ${freshKind}, saved ${savedKind}`;
  }
  const a = saved as Record<string, unknown>;
  const b = fresh as Record<string, unknown>;
  const added = Object.keys(b).filter(k => !(k in a));
  const removed = Object.keys(a).filter(k => !(k in b));
  const changed = Object.keys(b).filter(k => {
    if (!(k in a)) return false;
    const ka = kindOf(a[k]);
    const kb = kindOf(b[k]);
    return ka !== kb && ka !== 'null' && kb !== 'null';
  });
  const parts: string[] = [];
  if (added.length) parts.push(`added: ${added.join(', ')}`);
  if (removed.length) parts.push(`removed: ${removed.join(', ')}`);
  if (changed.length) parts.push(`changed: ${changed.join(', ')}`);
  return parts.length ? parts.join('; ') : null;
}

type Entries = Record<string, { value: string; expiresAt: number | null }>;

/** Default dev state file: one per working directory and port, in the OS temp dir. */
export function defaultDevStateFile(port: number, cwd = process.cwd()): string {
  const hash = createHash('sha256').update(`${cwd}:${port}`).digest('hex').slice(0, 16);
  return join(tmpdir(), `livets-dev-${hash}.json`);
}

/**
 * StateStore for development: entries live in memory and are written to one
 * JSON file on a short debounce, on `flush()` (the server calls it while
 * draining) and on process exit. A restarted process reads the file back.
 * Not for production: no locking, the whole file is rewritten per flush.
 */
export class DevFileStateStore implements StateStore {
  private entries: Entries;
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private readonly onExit = () => this.flushSync();

  constructor(
    readonly file: string,
    private readonly debounceMs = 100
  ) {
    this.entries = DevFileStateStore.load(file);
    process.once('exit', this.onExit);
  }

  private static load(file: string): Entries {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Entries) : {};
    } catch {
      return {};
    }
  }

  async get(key: string): Promise<string | undefined> {
    const entry = this.entries[key];
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      delete this.entries[key];
      this.schedule();
      return undefined;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    this.entries[key] = { value, expiresAt: ttlMs && ttlMs > 0 ? Date.now() + ttlMs : null };
    this.schedule();
  }

  async delete(key: string): Promise<void> {
    if (!(key in this.entries)) return;
    delete this.entries[key];
    this.schedule();
  }

  /** Writes pending changes now. */
  async flush(): Promise<void> {
    this.flushSync();
  }

  /** Stops the debounce timer and the exit hook, after a final flush. */
  close(): void {
    this.flushSync();
    process.removeListener('exit', this.onExit);
  }

  private schedule(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flushSync(), this.debounceMs);
    this.timer.unref?.();
  }

  private flushSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    const now = Date.now();
    for (const [key, entry] of Object.entries(this.entries)) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) delete this.entries[key];
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries));
      renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[livets] dev: cannot write state file ${this.file}:`, e);
    }
  }
}
