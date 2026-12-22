/**
 * Session traces: the record format shared by the recorder (LiveTSServer) and
 * replay (@magnusbag/livets-testing), checksums, redaction, and the recorder.
 * Format and semantics: docs/design/session-replay.md.
 */

import * as crypto from 'crypto';
import { createHash } from 'crypto';
import { appendFile, mkdir, readFile, unlink, writeFile } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { realNow, realRandom, type InputTap } from './event-context';

/** Buffered trace records are appended to their file this often. */
const FLUSH_INTERVAL_MS = 100;

/** Version of the trace format written by this LiveTS. */
export const TRACE_VERSION = 1;

/** LiveTS core version, written into every trace header. */
export const LIVETS_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

/** What `check` records hold besides checksums. */
export type TraceSnapshots = 'hash' | 'state' | 'full';

export interface TraceHeader {
  t: 'header';
  v: number;
  livets: string;
  component: string;
  route?: string;
  componentId: string;
  startedAt: string;
  snapshots: TraceSnapshots;
}

interface InputBase {
  seq: number;
  /** ms since the trace started (real clock). */
  ts: number;
  /** Set when redaction changed this record; replay cannot reproduce it as-is. */
  redacted?: true;
  /** Another input of this component was still running when this one started. */
  overlap?: true;
}

export interface MountRecord extends InputBase {
  t: 'mount';
  props: Record<string, unknown>;
  /**
   * Persisted state (JSON from the StateStore) applied after `mount()` and
   * before the first render, when the component was recovered after a restart.
   */
  restore?: string;
}
export interface EventRecord extends InputBase {
  t: 'event';
  name: string;
  payload: unknown;
}
export interface TimerRecord extends InputBase {
  t: 'timer';
  /** Creation index of the managed timer on this component (1-based). */
  timer: number;
}
export interface MessageRecord extends InputBase {
  t: 'message';
  topic: string;
  payload: unknown;
}
export interface UploadRecord extends InputBase {
  t: 'upload';
  name: string;
  files: { name: string; size: number; type: string }[];
}
export interface UnmountRecord extends InputBase {
  t: 'unmount';
}

/** A record that drives the component. */
export type TraceInput =
  | MountRecord
  | EventRecord
  | TimerRecord
  | MessageRecord
  | UploadRecord
  | UnmountRecord;

export interface NondeterministicRecord {
  t: 'nd';
  seq: number;
  k: string;
  v: unknown;
  redacted?: true;
}
export interface CheckRecord {
  t: 'check';
  seq: number;
  /** State checksum. */
  sh: string;
  /** HTML checksum, for steps that rendered. */
  hh?: string;
  state?: unknown;
  html?: string;
  redacted?: true;
}
export interface ErrorRecord {
  t: 'error';
  seq: number;
  message: string;
  stack?: string;
}
export interface MarkRecord {
  t: 'mark';
  ts: number;
  note: string;
  /** The last input seq before the mark. */
  after: number;
}
export interface TruncatedRecord {
  t: 'truncated';
  ts: number;
}

export type TraceRecord =
  | TraceHeader
  | TraceInput
  | NondeterministicRecord
  | CheckRecord
  | ErrorRecord
  | MarkRecord
  | TruncatedRecord;

/** Input record types, for type guards. */
const INPUT_TYPES = new Set(['mount', 'event', 'timer', 'message', 'upload', 'unmount']);

export function isTraceInput(record: TraceRecord): record is TraceInput {
  return INPUT_TYPES.has(record.t);
}

/** Parses JSONL trace text; throws on a malformed line or a missing header. */
export function parseTrace(text: string): TraceRecord[] {
  const records: TraceRecord[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    try {
      records.push(JSON.parse(line) as TraceRecord);
    } catch {
      throw new Error(`Trace line ${i + 1} is not valid JSON`);
    }
  }
  const header = records[0];
  if (!header || header.t !== 'header') {
    throw new Error('Not a LiveTS trace: the first record must be a header');
  }
  if (header.v > TRACE_VERSION) {
    throw new Error(
      `Trace format v${header.v} is newer than this LiveTS understands (v${TRACE_VERSION})`
    );
  }
  return records;
}

/** Serializes records as JSONL. */
export function stringifyTrace(records: TraceRecord[]): string {
  return records.map(r => JSON.stringify(r)).join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------

/** JSON with object keys sorted at every depth (stable across key order). */
export function stableStringify(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) => {
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        Object.getPrototypeOf(v) === Object.prototype
      ) {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(v as object).sort()) {
          sorted[k] = (v as Record<string, unknown>)[k];
        }
        return sorted;
      }
      return v;
    }) ?? 'undefined'
  );
}

// crypto.hash (Node >= 21.7) is a one-shot hash without a Hash object
const oneShotHash = (
  crypto as unknown as { hash?: (algorithm: string, data: string, encoding: 'hex') => string }
).hash;

function hash(text: string): string {
  const hex = oneShotHash
    ? oneShotHash('sha256', text, 'hex')
    : createHash('sha256').update(text).digest('hex');
  return hex.slice(0, 16);
}

/** Checksum of a component's state (key order does not matter). */
export function checksumState(state: unknown): string {
  return hash(stableStringify(state));
}

const TOKEN_ATTR = ' data-livets-token="';

/** HTML without the per-run join token (on the component root), as checksummed. */
export function normalizeHtml(html: string): string {
  const start = html.indexOf(TOKEN_ATTR);
  if (start < 0) return html;
  const end = html.indexOf('"', start + TOKEN_ATTR.length);
  return end < 0 ? html : html.slice(0, start) + html.slice(end + 1);
}

/** Checksum of rendered HTML (the join token is ignored). */
export function checksumHtml(html: string): string {
  return hash(normalizeHtml(html));
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export const REDACTED = '[REDACTED]';

export const DEFAULT_REDACT_KEYS = [
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'creditcard',
  'cardnumber',
  'cvv',
  'ssn'
];

export type TraceRedactor = (record: TraceRecord) => TraceRecord | null;

/**
 * Builds the redaction step: key names (matched case-insensitively as a
 * substring of the key, at any depth) and/or a function. Returns the record
 * unchanged (same object) when nothing was redacted.
 */
export function createRedactor(redact: string[] | TraceRedactor | undefined): TraceRedactor {
  const fn = typeof redact === 'function' ? redact : undefined;
  const keys = (Array.isArray(redact) ? redact : DEFAULT_REDACT_KEYS).map(k => k.toLowerCase());
  const sensitive = (key: string): boolean => {
    const lower = key.toLowerCase();
    return keys.some(k => lower.includes(k));
  };
  // First a read-only scan, so the common case (nothing to redact) allocates nothing
  const needsRedaction = (value: unknown, depth = 0): boolean => {
    if (!value || typeof value !== 'object' || depth > 32) return false;
    if (Array.isArray(value)) return value.some(v => needsRedaction(v, depth + 1));
    for (const k in value) {
      const v = (value as Record<string, unknown>)[k];
      if (sensitive(k) && v !== undefined && v !== null && v !== '') return true;
      if (needsRedaction(v, depth + 1)) return true;
    }
    return false;
  };
  const copyRedacted = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(copyRedacted);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] =
        sensitive(k) && v !== undefined && v !== null && v !== '' ? REDACTED : copyRedacted(v);
    }
    return out;
  };
  const scrub = (value: unknown): { value: unknown; changed: boolean } =>
    keys.length > 0 && needsRedaction(value)
      ? { value: copyRedacted(value), changed: true }
      : { value, changed: false };

  return record => {
    let out: TraceRecord = record;
    const field = (name: 'props' | 'payload' | 'state'): void => {
      const current = (out as unknown as Record<string, unknown>)[name];
      if (current === undefined) return;
      const r = scrub(current);
      if (r.changed) out = { ...out, [name]: r.value, redacted: true } as TraceRecord;
    };
    switch (record.t) {
      case 'mount':
        field('props');
        if (record.restore !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(record.restore);
          } catch {
            break;
          }
          const r = scrub(parsed);
          if (r.changed)
            out = { ...out, restore: JSON.stringify(r.value), redacted: true } as TraceRecord;
        }
        break;
      case 'event':
        if (keys.length > 0 && sensitive(record.name) && record.payload !== undefined) {
          out = { ...record, payload: REDACTED, redacted: true };
        } else {
          field('payload');
        }
        break;
      case 'message':
        field('payload');
        break;
      case 'check':
        field('state');
        break;
    }
    return fn ? fn(out) : out;
  };
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export interface RecordOptions {
  /** Directory for trace files. Default `.livets/traces` (relative to cwd). */
  dir?: string;
  /** Share of components recorded, 0..1, decided at mount. Default 1. */
  sample?: number;
  /**
   * Key names to redact (replaces the defaults, see DEFAULT_REDACT_KEYS), or a
   * function that returns each record changed, or null to drop it.
   */
  redact?: string[] | TraceRedactor;
  /** What check records hold besides checksums. Default 'state'. */
  snapshots?: TraceSnapshots;
  /** Max bytes per trace, then a `truncated` record. Default 5 MB. */
  maxBytes?: number;
  /** Trace files this process keeps in `dir`; older ones are deleted. Default 500. */
  maxFiles?: number;
  /** Serve GET /livets/trace/:componentId. Default: outside production. */
  http?: boolean;
}

export interface ResolvedRecordOptions {
  dir: string;
  sample: number;
  redact: TraceRedactor;
  snapshots: TraceSnapshots;
  maxBytes: number;
  maxFiles: number;
  http: boolean;
}

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Turns the `record` server option into settings, or undefined when
 * recording is off. Default: on outside production, off in production;
 * `LIVETS_RECORD=0|1` overrides the default (not an explicit option).
 */
export function resolveRecordOptions(
  record: false | RecordOptions | undefined
): ResolvedRecordOptions | undefined {
  if (record === false) return undefined;
  if (record === undefined) {
    const env = process.env.LIVETS_RECORD;
    let on = !isProduction();
    if (env === '1' || env === 'true') on = true;
    if (env === '0' || env === 'false') on = false;
    if (!on) return undefined;
  }
  const opts = record ?? {};
  return {
    dir: resolve(opts.dir ?? join('.livets', 'traces')),
    sample: Math.min(1, Math.max(0, opts.sample ?? 1)),
    redact: createRedactor(opts.redact),
    snapshots: opts.snapshots ?? 'state',
    maxBytes: opts.maxBytes ?? 5 * 1024 * 1024,
    maxFiles: opts.maxFiles ?? 500,
    http: opts.http ?? !isProduction()
  };
}

/** What the recorder needs to read from a component (a LiveView). */
export interface TracedComponent {
  getComponentId(): string;
  _getStateForTrace(): unknown;
}

/**
 * Writes the trace of one component. Implements InputTap so the component's
 * `this.ctx` values, timers and messages are recorded.
 */
export class ComponentTrace implements InputTap {
  readonly path: string;
  private readonly startedAt = realNow();
  private seq = 0;
  /** seq of the step nd values belong to (the last input started). */
  private currentSeq = 0;
  private running = 0;
  private buffer: string[] = [];
  private bytes = 0;
  private flushScheduled = false;
  private writing: Promise<void> = Promise.resolve();
  private stopped = false;
  private created: Promise<void>;

  constructor(
    private readonly recorder: TraceRecorder,
    private readonly component: TracedComponent,
    header: Omit<TraceHeader, 't' | 'v' | 'livets' | 'startedAt' | 'snapshots'>,
    path = join(recorder.options.dir, `${safeFileName(header.componentId)}.jsonl`)
  ) {
    this.path = path;
    this.created = recorder.prepareDir();
    this.write({
      t: 'header',
      v: TRACE_VERSION,
      livets: LIVETS_VERSION,
      component: header.component,
      ...(header.route !== undefined ? { route: header.route } : {}),
      componentId: header.componentId,
      startedAt: new Date(this.startedAt).toISOString(),
      snapshots: recorder.options.snapshots
    });
  }

  // ----- Inputs -----

  /**
   * Records an input and runs it (sync or async). The check record is written
   * by `check()` (the server calls it after rendering) or, when `autoCheck`
   * is set, once `run` has settled.
   */
  input<R>(input: DistributiveOmit<TraceInput, 'seq' | 'ts'>, run: () => R, autoCheck = false): R {
    const seq = ++this.seq;
    this.currentSeq = seq;
    const record = { ...input, seq, ts: realNow() - this.startedAt } as TraceInput;
    if (this.running > 0) record.overlap = true;
    this.write(record);
    this.running++;
    let result: R;
    try {
      result = run();
    } catch (error) {
      this.running--;
      this.error(seq, error);
      throw error;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        value => {
          this.running--;
          if (autoCheck) this.check(seq);
          return value;
        },
        error => {
          this.running--;
          this.error(seq, error);
          throw error;
        }
      ) as R;
    }
    this.running--;
    if (autoCheck) this.check(seq);
    return result;
  }

  /** Starts an input whose end the caller reports (check/error); returns its seq. */
  begin(input: DistributiveOmit<TraceInput, 'seq' | 'ts'>): number {
    const seq = ++this.seq;
    this.currentSeq = seq;
    const record = { ...input, seq, ts: realNow() - this.startedAt } as TraceInput;
    if (this.running > 0) record.overlap = true;
    this.write(record);
    this.running++;
    return seq;
  }

  /** Ends an input started with begin(). */
  end(): void {
    if (this.running > 0) this.running--;
  }

  /** Writes the check record for step `seq` (HTML checksum when `html` is given). */
  check(seq: number, html?: string): void {
    if (this.stopped) return;
    let state: unknown;
    try {
      state = this.component._getStateForTrace();
    } catch {
      return;
    }
    const record: CheckRecord = { t: 'check', seq, sh: checksumState(state) };
    if (html !== undefined) record.hh = checksumHtml(html);
    const snapshots = this.recorder.options.snapshots;
    if (snapshots !== 'hash') record.state = state;
    if (snapshots === 'full' && html !== undefined) record.html = normalizeHtml(html);
    this.write(record);
  }

  error(seq: number, error: unknown): void {
    const e = error instanceof Error ? error : new Error(String(error));
    this.write({ t: 'error', seq, message: e.message, ...(e.stack ? { stack: e.stack } : {}) });
  }

  mark(note: string): void {
    this.write({ t: 'mark', ts: realNow() - this.startedAt, note, after: this.seq });
  }

  // ----- InputTap -----

  value<T>(kind: string, produce: () => T): T {
    const v = produce();
    this.write({ t: 'nd', seq: this.currentSeq, k: kind, v });
    return v;
  }

  timer(index: number, run: () => void | Promise<void>): void | Promise<void> {
    return this.input({ t: 'timer', timer: index }, run, true);
  }

  message(topic: string, payload: unknown, run: () => void | Promise<void>): void | Promise<void> {
    return this.input({ t: 'message', topic, payload }, run, true);
  }

  // ----- Writing -----

  private write(record: TraceRecord): void {
    if (this.stopped) return;
    const redacted = this.recorder.options.redact(record);
    if (redacted === null) return;
    const line = JSON.stringify(redacted) + '\n';
    if (this.bytes + line.length > this.recorder.options.maxBytes) {
      this.stopped = true;
      this.buffer.push(JSON.stringify({ t: 'truncated', ts: realNow() - this.startedAt }) + '\n');
      this.scheduleFlush();
      return;
    }
    this.bytes += line.length;
    this.buffer.push(line);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    // Batch appends: at most one file write per trace per FLUSH_INTERVAL_MS
    const timer = setTimeout(() => {
      this.flushScheduled = false;
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    timer.unref?.();
  }

  /** Writes buffered records; resolves when everything so far is on disk. */
  flush(): Promise<void> {
    if (this.buffer.length > 0) {
      const chunk = this.buffer.join('');
      this.buffer = [];
      this.writing = this.writing
        .then(() => this.created)
        .then(() => appendFile(this.path, chunk))
        .catch(error => {
          if (!this.stopped) {
            this.stopped = true;
            console.error(`LiveTS: cannot write trace ${this.path}; recording stopped:`, error);
          }
        });
    }
    return this.writing;
  }
}

/** Manages the traces of one LiveTSServer. */
export class TraceRecorder {
  private readonly traces = new Map<string, ComponentTrace>();
  /** Files this process created, oldest first (for maxFiles rotation). */
  private readonly files: string[] = [];
  private dirReady?: Promise<void>;

  constructor(readonly options: ResolvedRecordOptions) {}

  /**
   * Starts a trace for a component, unless sampling skips it. Dev reload
   * re-creates components under the same id, possibly with other code:
   * `separateFile` gives each instance its own file (`<id>.2.jsonl`, …)
   * instead of appending a second session to the first one's.
   */
  start(
    component: TracedComponent,
    header: { component: string; route?: string; separateFile?: boolean }
  ): ComponentTrace | undefined {
    if (this.options.sample < 1 && realRandom() >= this.options.sample) return undefined;
    const componentId = component.getComponentId();
    const { separateFile, ...rest } = header;
    const trace = new ComponentTrace(
      this,
      component,
      { ...rest, componentId },
      separateFile ? this.unusedPath(componentId) : undefined
    );
    this.traces.set(componentId, trace);
    this.files.push(trace.path);
    this.rotate();
    return trace;
  }

  /** First of `<id>.jsonl`, `<id>.2.jsonl`, … that no trace was written to. */
  private unusedPath(componentId: string): string {
    for (let n = 1; ; n++) {
      const name = safeFileName(componentId) + (n === 1 ? '.jsonl' : `.${n}.jsonl`);
      const path = join(this.options.dir, name);
      if (!this.files.includes(path) && !existsSync(path)) return path;
    }
  }

  /** Makes `trace` the component's current one again (a hot swap that failed). */
  resume(componentId: string, trace: ComponentTrace | undefined): void {
    if (trace) this.traces.set(componentId, trace);
    else this.traces.delete(componentId);
  }

  get(componentId: string): ComponentTrace | undefined {
    return this.traces.get(componentId);
  }

  /** Path of a component's trace file (also after it unmounted). */
  pathOf(componentId: string): string | undefined {
    const trace = this.traces.get(componentId);
    if (trace) return trace.path;
    const path = join(this.options.dir, `${safeFileName(componentId)}.jsonl`);
    return this.files.includes(path) ? path : undefined;
  }

  /** Flushes and forgets a finished component's trace (its file stays). */
  async finish(componentId: string): Promise<void> {
    const trace = this.traces.get(componentId);
    if (!trace) return;
    this.traces.delete(componentId);
    await trace.flush();
    this.rotate();
  }

  /** Flushes every trace. */
  async flushAll(): Promise<void> {
    await Promise.all([...this.traces.values()].map(t => t.flush()));
  }

  /** The JSONL of a component's trace, flushed first; undefined if unknown. */
  async export(componentId: string): Promise<string | undefined> {
    const path = this.pathOf(componentId);
    if (!path) return undefined;
    await this.traces.get(componentId)?.flush();
    try {
      return await readFile(path, 'utf8');
    } catch {
      return undefined;
    }
  }

  /** @internal Creates the trace directory once. */
  prepareDir(): Promise<void> {
    if (!this.dirReady) {
      const dir = this.options.dir;
      this.dirReady = mkdir(dir, { recursive: true }).then(async () => {
        // Keep traces out of git by default
        await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {});
      });
    }
    return this.dirReady;
  }

  private rotate(): void {
    let excess = this.files.length - this.options.maxFiles;
    if (excess <= 0) return;
    const live = new Set([...this.traces.values()].map(t => t.path));
    const kept: string[] = [];
    for (const path of this.files) {
      if (excess > 0 && !live.has(path)) {
        excess--;
        void unlink(path).catch(() => {});
      } else {
        kept.push(path);
      }
    }
    this.files.splice(0, this.files.length, ...kept);
  }
}

// ---------------------------------------------------------------------------

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    !!value &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function safeFileName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
}
