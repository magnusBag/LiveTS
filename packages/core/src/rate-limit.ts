/**
 * Rate limiting: rules, the pluggable store and the in-memory default.
 *
 * Three layers (see README "Rate limiting"):
 *  - per connection: frames/s with a burst, enforced in the Rust broker before
 *    frames reach JS (configured here, applied by the broker);
 *  - per handler: `@Event({ rateLimit: { max: 5, per: '1s' } })`, checked on the
 *    component's queue before the handler runs;
 *  - per client IP: joins (WebSocket) and uploads (HTTP).
 */

/** A duration: milliseconds as a number, or `'500ms'`, `'1s'`, `'5m'`, `'1h'`. */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h'}`;

/** What a per-handler limit is counted per. */
export type RateLimitKey = 'component' | 'connection' | 'ip' | 'global';

/**
 * At most `max` calls `per` duration, with bursts up to `burst` (default
 * `max`). A token bucket: `burst` tokens, refilled at `max / per`.
 */
export interface RateLimitRule {
  max: number;
  per: Duration;
  burst?: number;
  /**
   * Per-handler rules only. What the limit is counted per: the component
   * instance (default), the WebSocket connection, the client IP, or all
   * clients of this handler together (`global`).
   */
  key?: RateLimitKey;
}

/** A rule with its duration resolved; what a RateLimitStore receives. */
export interface ResolvedRateLimit {
  max: number;
  windowMs: number;
  burst: number;
  key: RateLimitKey;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** When the next call would be allowed (0 when allowed). */
  retryAfterMs: number;
}

/**
 * Where rate-limit counters live. The default, MemoryRateLimitStore, counts
 * per process. With several nodes, back it with a shared store (e.g. Redis)
 * so per-IP limits hold across nodes. May answer synchronously or with a
 * promise; a store that throws or rejects lets the call through (fail open).
 */
export interface RateLimitStore {
  consume(key: string, limit: ResolvedRateLimit): RateLimitDecision | Promise<RateLimitDecision>;
}

/** Per-connection limit, enforced by the Rust broker. */
export interface ConnectionRateLimit {
  /** Sustained frames per second. Default 100. */
  perSecond?: number;
  /** Frames accepted in a burst. Default 200. */
  burst?: number;
  /** Close (1008) after this many dropped frames within `floodWindowMs`. Default 500; 0 never closes. */
  closeAfter?: number;
  /** Default 10000 ms. */
  floodWindowMs?: number;
}

export interface RateLimitOptions {
  /** Inbound frames per WebSocket connection, in the Rust broker. `false` disables. */
  connection?: ConnectionRateLimit | false;
  /** Joins per client IP. Default `{ max: 30, per: '1s', burst: 100 }`. `false` disables. */
  join?: RateLimitRule | false;
  /** Uploads per client IP. Default `{ max: 30, per: '1m' }`. `false` disables. */
  upload?: RateLimitRule | false;
  /**
   * Default rule for every handler without its own `rateLimit`. Default none
   * (the connection limit still applies).
   */
  event?: RateLimitRule | false;
  /**
   * Close a connection (1008) once it had this many joins or events refused
   * by a limit within `per`. Default `{ violations: 100, per: '10s' }`.
   */
  closeAfter?: { violations: number; per: Duration } | false;
  /** Counter store for join, upload and handler limits. Default: in memory. */
  store?: RateLimitStore;
  /**
   * Take the client IP from the first `X-Forwarded-For` entry. Only enable
   * behind a proxy that sets it; otherwise clients can pick their own IP.
   */
  trustProxy?: boolean;
  /** Tell clients they were limited with a `["t", info]` frame. Default true. */
  notifyClient?: boolean;
}

export const DEFAULT_CONNECTION_RATE_LIMIT: Required<ConnectionRateLimit> = {
  perSecond: 100,
  burst: 200,
  closeAfter: 500,
  floodWindowMs: 10_000
};
export const DEFAULT_JOIN_RATE_LIMIT: RateLimitRule = { max: 30, per: '1s', burst: 100 };
export const DEFAULT_UPLOAD_RATE_LIMIT: RateLimitRule = { max: 30, per: '1m' };
export const DEFAULT_CLOSE_AFTER = { violations: 100, per: '10s' as Duration };

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** Parses a Duration into milliseconds. Throws on anything else. */
export function parseDuration(value: Duration): number {
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value > 0) return value;
  } else if (typeof value === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)\s*$/.exec(value);
    if (m) {
      const ms = Number(m[1]) * UNITS[m[2]!]!;
      if (ms > 0) return ms;
    }
  }
  throw new Error(
    `Invalid duration '${String(value)}' (use ms as a number, or '500ms', '1s', '5m', '1h')`
  );
}

/** Validates a rule and resolves its duration. Throws on invalid input. */
export function resolveRateLimit(rule: RateLimitRule): ResolvedRateLimit {
  if (!rule || typeof rule !== 'object') {
    throw new Error('rateLimit must be an object like { max: 5, per: "1s" }');
  }
  const { max, burst, key = 'component' } = rule;
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) {
    throw new Error(`rateLimit.max must be a positive number, got ${String(max)}`);
  }
  if (burst !== undefined && (typeof burst !== 'number' || !Number.isFinite(burst) || burst < 1)) {
    throw new Error(`rateLimit.burst must be a number >= 1, got ${String(burst)}`);
  }
  if (!['component', 'connection', 'ip', 'global'].includes(key)) {
    throw new Error(
      `rateLimit.key must be component, connection, ip or global, got ${String(key)}`
    );
  }
  return { max, windowMs: parseDuration(rule.per), burst: burst ?? Math.max(1, max), key };
}

interface Bucket {
  tokens: number;
  last: number;
  capacity: number;
  ratePerMs: number;
}

/**
 * In-process token buckets. Buckets that have refilled completely are
 * forgotten, so memory stays proportional to recently active keys.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, Bucket>();
  private ops = 0;

  constructor(private readonly now: () => number = Date.now) {}

  consume(key: string, limit: ResolvedRateLimit): RateLimitDecision {
    const now = this.now();
    const ratePerMs = limit.max / limit.windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: limit.burst, last: now, capacity: limit.burst, ratePerMs };
      this.buckets.set(key, bucket);
    } else {
      bucket.tokens = Math.min(
        limit.burst,
        bucket.tokens + Math.max(0, now - bucket.last) * ratePerMs
      );
      bucket.last = now;
      bucket.capacity = limit.burst;
      bucket.ratePerMs = ratePerMs;
    }
    if (++this.ops >= 10_000) this.sweep(now);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: 0 };
    }
    return {
      allowed: false,
      retryAfterMs: Math.max(1, Math.ceil((1 - bucket.tokens) / ratePerMs))
    };
  }

  /** Number of keys currently tracked (for tests and stats). */
  get size(): number {
    return this.buckets.size;
  }

  /** Drops buckets that would be full by now. */
  sweep(now = this.now()): void {
    this.ops = 0;
    for (const [key, b] of this.buckets) {
      if (b.tokens + (now - b.last) * b.ratePerMs >= b.capacity) this.buckets.delete(key);
    }
  }
}

/** Fixed-window counter of refusals per connection, for closing floods. */
export class ViolationCounter {
  private counts = new Map<string, { start: number; n: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** Records one refusal; returns true when the connection should be closed. */
  hit(id: string): boolean {
    const now = this.now();
    let c = this.counts.get(id);
    if (!c || now - c.start >= this.windowMs) {
      c = { start: now, n: 0 };
      this.counts.set(id, c);
    }
    c.n++;
    if (c.n >= this.limit) {
      this.counts.delete(id);
      return true;
    }
    return false;
  }

  forget(id: string): void {
    this.counts.delete(id);
  }
}
