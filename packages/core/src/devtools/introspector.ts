/**
 * Dev introspection core: a bounded record of what each live component did
 * recently (events with payloads, render/diff timings, patches, pushes,
 * navigation, errors), plus metadata the live queries need (class, route,
 * props). One instance per LiveTSServer, created only when dev tools are on;
 * in production the server never constructs it, so nothing is recorded.
 *
 * Front ends: the MCP endpoint for agents (`mcp.ts`) and the in-page panel for
 * humans (`routes.ts` + `@magnusbag/livets-client/dist/devtools.js`) both read
 * through `DevtoolsApi` (`api.ts`), which combines this record with the
 * server's live maps.
 */

export type ActivityKind =
  | 'mount'
  | 'join'
  | 'event'
  | 'render'
  | 'upload'
  | 'push'
  | 'navigate'
  | 'leave'
  | 'unmount'
  | 'error';

export interface ActivityEntry {
  /** Monotonic sequence number, unique per server (use it as a cursor). */
  seq: number;
  /** Epoch milliseconds. */
  ts: number;
  componentId: string;
  kind: ActivityKind;
  /** Event, hook-push or upload name; route for mount; target for navigate. */
  name?: string;
  /** Where the work came from: client DOM event, hook, server push, dev dispatch... */
  source?: string;
  /** Event / push payload, made JSON-safe and size-capped. */
  payload?: unknown;
  handlerMs?: number;
  renderMs?: number;
  diffMs?: number;
  /** Number of patch ops sent (0 = render produced no change). */
  patchCount?: number;
  /** Bytes of the patch frame sent to the browser. */
  patchBytes?: number;
  /** The patch ops (capped); [op, target, ...args]. */
  patches?: unknown;
  /** Error message (kind 'error', or a failed step). */
  error?: string;
  stack?: string;
  /** Human-readable extra detail, e.g. the list of valid handlers. */
  message?: string;
}

export interface ComponentMeta {
  componentId: string;
  className: string;
  route?: string;
  props: Record<string, unknown>;
  mountedAt: number;
  unmountedAt?: number;
  eventCount: number;
  errorCount: number;
  lastActivityAt: number;
}

export interface RouteMeta {
  path: string;
  className: string;
  title?: string;
}

export interface IntrospectorOptions {
  /** Activity entries kept per component (default 100). */
  perComponentLimit?: number;
  /** Errors kept server-wide (default 200). */
  errorLimit?: number;
  /** Components (live or recently unmounted) tracked at most (default 200). */
  maxComponents?: number;
  /** Max serialized size of a payload / patch list / state value in characters (default 2048). */
  maxValueChars?: number;
}

/** Fixed-capacity FIFO: pushing past capacity drops the oldest entry. */
export class RingBuffer<T> {
  private items: (T | undefined)[];
  private start = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('RingBuffer capacity must be a positive integer');
    }
    this.items = new Array(capacity);
  }

  push(item: T): void {
    const index = (this.start + this.count) % this.capacity;
    this.items[index] = item;
    if (this.count < this.capacity) {
      this.count++;
    } else {
      this.start = (this.start + 1) % this.capacity;
    }
  }

  get size(): number {
    return this.count;
  }

  /** Oldest first. */
  toArray(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i++) {
      out.push(this.items[(this.start + i) % this.capacity] as T);
    }
    return out;
  }

  clear(): void {
    this.items = new Array(this.capacity);
    this.start = 0;
    this.count = 0;
  }
}

const DEFERRED = Symbol('livets.devtools.deferred');
type DeferredEntry = ActivityEntry & {
  [DEFERRED]?: { payload?: unknown; frame?: string | null };
};

interface Tracked {
  meta: ComponentMeta;
  activity: RingBuffer<ActivityEntry>;
}

export class DevIntrospector {
  private seq = 0;
  private readonly tracked = new Map<string, Tracked>();
  private readonly errors: RingBuffer<ActivityEntry>;
  private readonly routes = new Map<string, RouteMeta>();

  private readonly perComponentLimit: number;
  private readonly maxComponents: number;
  readonly maxValueChars: number;

  constructor(options: IntrospectorOptions = {}) {
    this.perComponentLimit = options.perComponentLimit ?? 100;
    this.maxComponents = options.maxComponents ?? 200;
    this.maxValueChars = options.maxValueChars ?? 2048;
    this.errors = new RingBuffer(options.errorLimit ?? 200);
  }

  // ----- recording (called by the server) -----

  routeRegistered(path: string, className: string, title?: string): void {
    this.routes.set(path, { path, className, title });
  }

  componentMounted(
    componentId: string,
    className: string,
    route: string | undefined,
    props: Record<string, unknown>,
    renderMs: number,
    source: 'http' | 'recovery' | 'hot swap'
  ): void {
    const existing = this.tracked.get(componentId);
    const now = Date.now();
    const meta: ComponentMeta = {
      componentId,
      className,
      route,
      props: this.safe(props) as Record<string, unknown>,
      mountedAt: now,
      eventCount: existing?.meta.eventCount ?? 0,
      errorCount: existing?.meta.errorCount ?? 0,
      lastActivityAt: now
    };
    if (existing) {
      existing.meta = meta;
    } else {
      this.evictIfFull();
      this.tracked.set(componentId, {
        meta,
        activity: new RingBuffer(this.perComponentLimit)
      });
    }
    this.record({ componentId, kind: 'mount', name: route, source, renderMs });
  }

  componentUnmounted(componentId: string): void {
    const t = this.tracked.get(componentId);
    if (!t || t.meta.unmountedAt !== undefined) return;
    t.meta.unmountedAt = Date.now();
    this.record({ componentId, kind: 'unmount' });
  }

  /**
   * Adds an activity entry (seq and ts are filled in). Payload/patches given
   * in `entry` are made JSON-safe now. `deferred` values are kept as-is and
   * converted only when the entry is first read, which keeps the per-event
   * cost on the hot path to a few property writes: `payload` (use it only for
   * objects nobody mutates later, like a decoded client frame) and `frame`
   * (a patch frame string: patchCount, patchBytes and patches are derived
   * from it; null means the render changed nothing).
   */
  record(
    entry: Omit<ActivityEntry, 'seq' | 'ts'>,
    deferred?: { payload?: unknown; frame?: string | null }
  ): ActivityEntry {
    const full: ActivityEntry = { seq: ++this.seq, ts: Date.now(), ...entry };
    if ('payload' in entry) full.payload = this.safe(entry.payload);
    if ('patches' in entry) full.patches = this.safe(entry.patches);
    // Symbol key: invisible to JSON.stringify and Object.keys
    if (deferred) (full as DeferredEntry)[DEFERRED] = deferred;
    let t = this.tracked.get(entry.componentId);
    if (!t && entry.componentId !== '') {
      // Activity for a component we never saw mount (e.g. created before dev tools)
      this.evictIfFull();
      t = {
        meta: {
          componentId: entry.componentId,
          className: 'unknown',
          props: {},
          mountedAt: full.ts,
          eventCount: 0,
          errorCount: 0,
          lastActivityAt: full.ts
        },
        activity: new RingBuffer(this.perComponentLimit)
      };
      this.tracked.set(entry.componentId, t);
    }
    if (t) {
      t.activity.push(full);
      t.meta.lastActivityAt = full.ts;
      if (entry.kind === 'event') t.meta.eventCount++;
      if (entry.kind === 'error' || entry.error !== undefined) t.meta.errorCount++;
    }
    if (entry.kind === 'error' || entry.error !== undefined) this.errors.push(full);
    return full;
  }

  /** Records an error; `componentId` may be '' for errors outside any component. */
  recordError(
    componentId: string,
    what: string,
    error: unknown,
    extra: Partial<ActivityEntry> = {}
  ): ActivityEntry {
    const e = error instanceof Error ? error : undefined;
    return this.record({
      componentId,
      kind: 'error',
      name: what,
      error: e ? `${e.name}: ${e.message}` : String(error),
      stack: e?.stack?.split('\n').slice(0, 8).join('\n'),
      ...extra
    });
  }

  // ----- queries -----

  get lastSeq(): number {
    return this.seq;
  }

  getMeta(componentId: string): ComponentMeta | undefined {
    return this.tracked.get(componentId)?.meta;
  }

  /** Tracked component ids, most recently active first. */
  componentIds(): string[] {
    return [...this.tracked.values()]
      .sort((a, b) => b.meta.lastActivityAt - a.meta.lastActivityAt)
      .map(t => t.meta.componentId);
  }

  listRoutes(): RouteMeta[] {
    return [...this.routes.values()];
  }

  /**
   * Recent activity, oldest first. With `componentId` only that component's
   * entries; otherwise all components merged by seq. `sinceSeq` returns only
   * newer entries (for polling); `limit` keeps the newest N.
   */
  activity(
    opts: { componentId?: string; sinceSeq?: number; limit?: number; kinds?: string[] } = {}
  ): ActivityEntry[] {
    let entries: ActivityEntry[];
    if (opts.componentId !== undefined) {
      entries = this.tracked.get(opts.componentId)?.activity.toArray() ?? [];
    } else {
      entries = [];
      for (const t of this.tracked.values()) entries.push(...t.activity.toArray());
      entries.sort((a, b) => a.seq - b.seq);
    }
    return this.filter(entries, opts);
  }

  errorList(
    opts: { componentId?: string; sinceSeq?: number; limit?: number } = {}
  ): ActivityEntry[] {
    let entries = this.errors.toArray();
    if (opts.componentId !== undefined) {
      entries = entries.filter(e => e.componentId === opts.componentId);
    }
    return this.filter(entries, opts);
  }

  clear(): void {
    this.tracked.clear();
    this.errors.clear();
  }

  /** JSON-safe, size-capped copy of a value (see `toJsonSafe`). */
  safe(value: unknown): unknown {
    return toJsonSafe(value, this.maxValueChars);
  }

  private filter(
    entries: ActivityEntry[],
    opts: { sinceSeq?: number; limit?: number; kinds?: string[] }
  ): ActivityEntry[] {
    let out = entries;
    if (opts.sinceSeq !== undefined) {
      const since = opts.sinceSeq;
      out = out.filter(e => e.seq > since);
    }
    if (opts.kinds && opts.kinds.length > 0) {
      const kinds = new Set(opts.kinds);
      out = out.filter(e => kinds.has(e.kind));
    }
    if (opts.limit !== undefined && opts.limit >= 0 && out.length > opts.limit) {
      out = out.slice(out.length - opts.limit);
    }
    for (const entry of out) this.materialize(entry);
    return out;
  }

  private materialize(entry: ActivityEntry): void {
    const raw = (entry as DeferredEntry)[DEFERRED];
    if (!raw) return;
    delete (entry as DeferredEntry)[DEFERRED];
    if (raw.payload !== undefined) entry.payload = this.safe(raw.payload);
    if (raw.frame !== undefined) {
      const info = patchInfo(raw.frame);
      entry.patchCount = info.patchCount;
      entry.patchBytes = info.patchBytes;
      if (info.patches !== undefined) entry.patches = this.safe(info.patches);
    }
  }

  /** Drops the oldest unmounted component (else the oldest overall) when full. */
  private evictIfFull(): void {
    if (this.tracked.size < this.maxComponents) return;
    let victim: Tracked | undefined;
    for (const t of this.tracked.values()) {
      const unmounted = t.meta.unmountedAt !== undefined;
      if (
        !victim ||
        (unmounted && victim.meta.unmountedAt === undefined) ||
        (unmounted === (victim.meta.unmountedAt !== undefined) &&
          t.meta.lastActivityAt < victim.meta.lastActivityAt)
      ) {
        victim = t;
      }
    }
    if (victim) this.tracked.delete(victim.meta.componentId);
  }
}

/** Patch count, frame bytes and the ops of a `["p", id, [ops], ref?]` frame. */
export function patchInfo(frame: string | null): {
  patchCount: number;
  patchBytes: number;
  patches?: unknown[];
} {
  if (!frame) return { patchCount: 0, patchBytes: 0 };
  const patchBytes = Buffer.byteLength(frame);
  try {
    const parsed = JSON.parse(frame) as unknown[];
    const patches = Array.isArray(parsed[2]) ? (parsed[2] as unknown[]) : [];
    return { patchCount: patches.length, patchBytes, patches };
  } catch {
    return { patchCount: 0, patchBytes };
  }
}

/**
 * Converts any value to something `JSON.stringify` handles and an agent can
 * read: cycles become "[Circular]", functions "[Function name]", Maps/Sets
 * plain objects/arrays, Dates ISO strings, bigints strings, Errors
 * {name, message}. Depth is capped at 8. If the JSON is longer than
 * `maxChars`, a `{ truncated: true, preview }` object is returned instead.
 */
export function toJsonSafe(value: unknown, maxChars = 4096): unknown {
  const seen = new WeakSet<object>();
  const convert = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (v === undefined) return undefined;
    if (typeof v === 'bigint') return `${v}n`;
    if (typeof v === 'symbol') return v.toString();
    if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`;
    if (typeof v !== 'object') return String(v);
    if (seen.has(v)) return '[Circular]';
    if (depth >= 8) return '[MaxDepth]';
    seen.add(v);
    try {
      if (v instanceof Date) return isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (v instanceof Map) {
        const o: Record<string, unknown> = {};
        for (const [k, val] of v) o[String(k)] = convert(val, depth + 1);
        return { '[Map]': o };
      }
      if (v instanceof Set) return { '[Set]': [...v].map(x => convert(x, depth + 1)) };
      if (ArrayBuffer.isView(v)) return `[${v.constructor.name} ${v.byteLength} bytes]`;
      if (Array.isArray(v)) return v.map(x => (x === undefined ? null : convert(x, depth + 1)));
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v)) {
        const converted = convert((v as Record<string, unknown>)[k], depth + 1);
        if (converted !== undefined) o[k] = converted;
      }
      return o;
    } catch (e) {
      return `[Unserializable: ${e instanceof Error ? e.message : String(e)}]`;
    } finally {
      seen.delete(v);
    }
  };
  const converted = convert(value, 0);
  if (maxChars > 0 && converted !== undefined) {
    const json = JSON.stringify(converted);
    if (json !== undefined && json.length > maxChars) {
      return { truncated: true, totalChars: json.length, preview: json.slice(0, maxChars) };
    }
  }
  return converted;
}
