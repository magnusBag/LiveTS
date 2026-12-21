/**
 * Pluggable persistence for LiveView state, used to restore components that opt
 * in (`static persist = true`) after a restart or on another node.
 *
 * Values are opaque strings (JSON produced by the server). Implementations
 * should expire entries after `ttlMs`; the server never relies on `delete` to
 * clean up, because another node may own the component by the time this one
 * forgets it.
 *
 * Redis sketch (no dependency is shipped; any client works):
 *
 * ```ts
 * import { createClient } from 'redis';
 * const redis = createClient({ url: process.env.REDIS_URL });
 * await redis.connect();
 * const stateStore: StateStore = {
 *   get: async key => (await redis.get(key)) ?? undefined,
 *   set: async (key, value, ttlMs) => {
 *     await redis.set(key, value, ttlMs ? { PX: ttlMs } : undefined);
 *   },
 *   delete: async key => {
 *     await redis.del(key);
 *   }
 * };
 * new LiveTSServer({ app, secret: process.env.LIVETS_SECRET, stateStore });
 * ```
 */
export interface StateStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Process-local StateStore with TTL. Useful for tests and for sharing state
 * between several LiveTSServer instances in one process; it does not survive
 * a process restart.
 */
export class MemoryStateStore implements StateStore {
  private entries = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    this.entries.set(key, {
      value,
      expiresAt: ttlMs && ttlMs > 0 ? Date.now() + ttlMs : Number.POSITIVE_INFINITY
    });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  /** Number of stored (possibly expired) entries. */
  get size(): number {
    return this.entries.size;
  }
}
