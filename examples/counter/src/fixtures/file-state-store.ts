/**
 * A tiny file-backed StateStore for the restart e2e fixture server: unlike
 * MemoryStateStore it survives the process being killed and started again.
 * Not meant for production (no locking, rewrites the whole file per write);
 * see the Redis sketch in @magnusbag/livets-core's state-store.ts.
 */

import { readFileSync, writeFileSync, renameSync } from 'fs';
import type { StateStore } from '@magnusbag/livets-core';

type Entries = Record<string, { value: string; expiresAt: number | null }>;

export class FileStateStore implements StateStore {
  constructor(private readonly file: string) {}

  private read(): Entries {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Entries;
    } catch {
      return {};
    }
  }

  private write(entries: Entries): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries));
    renameSync(tmp, this.file);
  }

  async get(key: string): Promise<string | undefined> {
    const entry = this.read()[key];
    if (!entry || (entry.expiresAt !== null && entry.expiresAt <= Date.now())) return undefined;
    return entry.value;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    const entries = this.read();
    entries[key] = { value, expiresAt: ttlMs ? Date.now() + ttlMs : null };
    this.write(entries);
  }

  async delete(key: string): Promise<void> {
    const entries = this.read();
    delete entries[key];
    this.write(entries);
  }
}
