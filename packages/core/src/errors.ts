/**
 * Coded errors: every error and warning LiveTS reports has a code (`LTS0001`
 * ...), a title, what happened (component, event, attribute, file where
 * known), how to fix it, the valid options where there is a finite set, and
 * a link to its section in packages/core/docs/errors.md.
 *
 * The same record goes to the server log, to the browser overlay (dev only),
 * to the JSON-lines error log (dev only, see ServerOptions.errorLog) and into
 * the message of thrown `LiveTSError`s.
 */

import { appendFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';

/** Base URL of the error reference; each code is a heading there (`#lts0001`). */
export const ERRORS_DOC_URL =
  'https://github.com/magnusbag/livets/blob/main/packages/core/docs/errors.md';

export type ErrorLevel = 'error' | 'warn';

export interface ErrorCodeInfo {
  title: string;
  level: ErrorLevel;
  /** The fix, used when the report gives no more specific one. */
  fix: string;
}

/**
 * The registry. Ranges: 00xx components and events, 01xx templates, 02xx
 * connections and joins, 03xx server setup, 04xx state and uploads.
 * LTS0101 is reserved for a multi-root render() check.
 * Every code has a section in packages/core/docs/errors.md (a test checks it).
 */
export const ERROR_CODES = {
  // ----- Components and events -----
  LTS0001: {
    title: 'Event has no handler',
    level: 'warn',
    fix: 'Decorate the method with @Event(), add its name to static events, or register it with this.on(name, handler) in mount().'
  },
  LTS0002: {
    title: 'Error in event handler',
    level: 'error',
    fix: 'Fix the exception in the handler (see the stack). The event was acknowledged and the component keeps its previous HTML.'
  },
  LTS0003: {
    title: 'Error in render()',
    level: 'error',
    fix: 'Fix the exception in render() (see the stack). Check for state that is undefined before mount() or after the last setState().'
  },
  LTS0004: {
    title: 'Page failed to render',
    level: 'error',
    fix: 'Fix the exception in the constructor, mount() or the first render() of the component (see the stack).'
  },
  LTS0005: {
    title: 'Error in mount()',
    level: 'error',
    fix: 'Fix the exception in mount() (see the stack). Timers and subscriptions started before it were cleared.'
  },
  LTS0006: {
    title: 'Error in upload handler',
    level: 'error',
    fix: 'Fix the exception in handleUpload(name, files) (see the stack). The client got HTTP 500.'
  },
  LTS0007: {
    title: 'Error in unmount()',
    level: 'error',
    fix: 'Fix the exception in unmount(). Managed timers and subscriptions were cleared anyway.'
  },
  LTS0008: {
    title: 'Error in updated()',
    level: 'error',
    fix: 'Fix the exception in updated() (see the stack). It runs after every setState() once mounted.'
  },
  LTS0009: {
    title: 'Error in timer callback',
    level: 'error',
    fix: 'Fix the exception in the this.setTimeout/this.setInterval callback. An interval keeps running.'
  },
  LTS0010: {
    title: 'Error in pub/sub handler',
    level: 'error',
    fix: 'Fix the exception in the subscribe() handler (see the stack). Other subscribers still got the message.'
  },
  LTS0011: {
    title: 'Subscribe failed',
    level: 'error',
    fix: "The PubSubAdapter's subscribe() threw or rejected. Check the adapter's connection (e.g. Redis) and the topic name."
  },
  LTS0012: {
    title: 'Broadcast failed',
    level: 'error',
    fix: "The PubSubAdapter's publish() threw or rejected. Check the adapter's connection and that the payload is JSON-serializable."
  },
  LTS0013: {
    title: 'Unsubscribe failed',
    level: 'error',
    fix: 'The unsubscribe function returned by the PubSubAdapter threw or rejected. Check the adapter.'
  },
  LTS0014: {
    title: 'Call on an unmounted component',
    level: 'warn',
    fix: 'Do not start timers or subscriptions after unmount, e.g. from a promise that resolves late. Check this.isMounted() first, or cancel the work in unmount().'
  },
  LTS0015: {
    title: 'Server feature used outside a LiveTSServer',
    level: 'error',
    fix: 'Call subscribe()/broadcast() from mount() or later, on a component rendered by a LiveTSServer (not from the constructor or a component created with new).'
  },
  LTS0016: {
    title: 'Invalid navigation target',
    level: 'error',
    fix: "navigate() takes a same-origin path starting with '/'; redirect() also takes an absolute http(s) URL. No control characters, at most 2048 characters."
  },
  LTS0017: {
    title: 'Invalid pushEvent name',
    level: 'error',
    fix: 'Pass a non-empty string as the first argument of this.pushEvent(name, payload).'
  },
  LTS0018: {
    title: 'Invalid @Event usage',
    level: 'error',
    fix: "Use @Event() on public instance methods only. Event and method names must be non-empty and must not start with '_'."
  },
  LTS0019: {
    title: 'Invalid upload config',
    level: 'error',
    fix: "Call this.allowUpload(name, { accept: ['.png', 'image/*'], maxFileSize, maxEntries }) with a name of [A-Za-z0-9_-], a non-empty accept list, a positive integer maxFileSize and maxEntries in 1..100."
  },
  LTS0020: {
    title: 'Rendered an unmounted component',
    level: 'error',
    fix: 'Render only components that are mounted. This usually means a timer or callback outlived its component; use this.setTimeout/this.setInterval so they are cleared on unmount.'
  },
  LTS0021: {
    title: 'Error in component queue',
    level: 'error',
    fix: 'An unexpected error escaped a queued task. Please report it with the stack; the queue keeps running.'
  },

  // ----- Templates (dev-only checks at render time) -----
  LTS0102: {
    title: 'Attribute from another framework',
    level: 'warn',
    fix: 'LiveTS ignores this attribute. Use the LiveTS equivalent named in the message.'
  },
  LTS0103: {
    title: 'Unknown ts-on event type',
    level: 'warn',
    fix: 'ts-on: supports click, input, change and submit. Use one of those, or a client hook (ts-hook) for other DOM events.'
  },
  LTS0104: {
    title: 'Unknown ts-on modifier',
    level: 'warn',
    fix: 'ts-on: supports the modifiers .prevent, .stop and .once. Remove or fix the unknown modifier.'
  },
  LTS0105: {
    title: 'ts-on names no handler',
    level: 'warn',
    fix: 'Clicking this element will be ignored. Fix the name in the template, or declare the handler with @Event(), static events or this.on().'
  },
  LTS0106: {
    title: 'Inline on* attribute is not a LiveTS binding',
    level: 'warn',
    fix: 'Attributes like onclick are plain browser JavaScript, not server handlers. Use ts-on:click="handlerName" to call a handler on the server.'
  },

  // ----- Connections and joins -----
  LTS0201: {
    title: 'Join rejected: invalid token',
    level: 'warn',
    fix: 'The join token does not match the component id. Serve the page and the WebSocket from servers that share the same `secret`, and do not edit data-livets-token.'
  },
  LTS0202: {
    title: 'Join rejected: already joined',
    level: 'warn',
    fix: 'Each component is driven by one WebSocket. This usually means the page was duplicated or cached; render a fresh page per tab (no shared HTTP cache for LiveTS pages).'
  },
  LTS0203: {
    title: 'Unknown component: token not valid here',
    level: 'warn',
    fix: 'Give every node (and every restart) the same `secret` option or LIVETS_SECRET, so components can be recovered instead of reloaded.'
  },
  LTS0204: {
    title: 'Unknown component: route not registered',
    level: 'warn',
    fix: 'Call server.registerComponent(route, ComponentClass) for the route on every node.'
  },
  LTS0205: {
    title: 'Unknown component: token too old',
    level: 'warn',
    fix: 'Raise recoveryMaxAgeMs (0 disables the limit) if tabs stay open longer than it.'
  },
  LTS0206: {
    title: 'Component recovery failed',
    level: 'error',
    fix: 'Re-mounting the component from its token threw (see the stack); the client was told to reload. Check mount(), restoreState() and render() with the props from the URL.'
  },
  LTS0207: {
    title: 'Event for a component not joined on this connection',
    level: 'warn',
    fix: 'The client sent an event before joining or after leaving. Usually harmless (a race during reconnect); if it repeats, check that the page loads the LiveTS connector once.'
  },
  LTS0208: {
    title: 'Malformed client frame',
    level: 'warn',
    fix: 'A WebSocket message did not match the wire protocol (see packages/core/src/protocol.ts). Use the matching @magnusbag/livets-client version.'
  },
  LTS0209: {
    title: 'Malformed broker event',
    level: 'warn',
    fix: 'The Rust broker sent an event without a type. Rebuild @magnusbag/livets-rust-core so it matches @magnusbag/livets-core.'
  },
  LTS0210: {
    title: 'Error in broker event handler',
    level: 'error',
    fix: 'An unexpected error escaped the WebSocket event handler. Please report it with the stack.'
  },
  LTS0211: {
    title: 'Send failed',
    level: 'error',
    fix: 'The broker could not send a frame (usually the connection just closed). If it repeats for open connections, check the broker logs.'
  },
  LTS0212: {
    title: 'Component cannot be recovered',
    level: 'warn',
    fix: 'Keep the route props JSON-serializable and small (they come from the query string), so the join token can carry them.'
  },

  // ----- Server setup -----
  LTS0301: {
    title: 'Rust core not available',
    level: 'warn',
    fix: 'Install and build @magnusbag/livets-rust-core (npm run build:rust). Without it there is no WebSocket broker and diffs are full replaces.'
  },
  LTS0302: {
    title: 'Rust broker failed to start',
    level: 'error',
    fix: 'Usually the WebSocket port (wsPort, default port + 1) is in use. Stop the other process or set wsPort.'
  },
  LTS0303: {
    title: 'Rust broker failed to stop',
    level: 'error',
    fix: 'Stopping the WebSocket broker threw. Usually harmless during shutdown; if the port stays busy, restart the process.'
  },
  LTS0304: {
    title: 'No secret in production',
    level: 'warn',
    fix: 'Set the `secret` option or LIVETS_SECRET to the same long random value on every node.'
  },
  LTS0305: {
    title: 'Secret too short',
    level: 'warn',
    fix: 'Use a random secret of at least 32 bytes, e.g. `openssl rand -base64 48`.'
  },
  LTS0306: {
    title: 'Connector script missing',
    level: 'error',
    fix: 'Install @magnusbag/livets-client and build it (npm run build:client).'
  },
  LTS0307: {
    title: 'Rust diff failed',
    level: 'warn',
    fix: 'The differ could not diff the two renders and replaced the whole component instead. Check render() for malformed HTML (unclosed tags, stray <, nested forms).'
  },

  // ----- State and uploads -----
  LTS0401: {
    title: 'StateStore.get failed',
    level: 'error',
    fix: 'The state store threw on read; the component starts from mount(). Check the store connection.'
  },
  LTS0402: {
    title: 'Persisted state unreadable',
    level: 'warn',
    fix: 'The saved state could not be restored and was discarded. Check that restoreState() accepts what serializeState() returns, also from older deploys.'
  },
  LTS0403: {
    title: 'State not serializable',
    level: 'error',
    fix: 'serializeState() must return JSON-serializable data (no cycles, no BigInt). Override it to persist only plain fields.'
  },
  LTS0404: {
    title: 'StateStore.set failed',
    level: 'error',
    fix: 'The state store threw on write; this render was not persisted. Check the store connection.'
  },
  LTS0405: {
    title: 'Upload failed',
    level: 'error',
    fix: 'Receiving the upload failed unexpectedly (not a size or type limit). Check free space in the temp directory and the stack.'
  },
  LTS0406: {
    title: 'Upload temp dir not removed',
    level: 'warn',
    fix: 'Removing an upload temp directory failed. Check permissions on the OS temp directory.'
  }
} as const satisfies Record<string, ErrorCodeInfo>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** Docs URL of a code, e.g. `.../errors.md#lts0001`. */
export function errorDocsUrl(code: ErrorCode): string {
  return `${ERRORS_DOC_URL}#${code.toLowerCase()}`;
}

/** What a call site knows about one error. Only `code` and `message` are required. */
export interface ErrorReport {
  code: ErrorCode;
  /** What happened, in one sentence, naming the component and event. */
  message: string;
  component?: string;
  componentId?: string;
  event?: string;
  attribute?: string;
  route?: string;
  /** Source file, when known (else taken from the error's stack). */
  file?: string;
  /** A fix more specific than the registry's. */
  fix?: string;
  /** The valid choices, e.g. the allowlisted handlers. */
  options?: readonly string[];
  /** What the options are, e.g. "Valid handlers on Counter". */
  optionsLabel?: string;
  /** The closest valid option. */
  didYouMean?: string;
  /** The caught error, if any (its stack goes to the log and overlay). */
  error?: unknown;
}

/** The serialized form: one line of the JSONL log, and the body of a dev error frame. */
export interface ErrorRecord {
  time: string;
  level: ErrorLevel;
  code: ErrorCode;
  title: string;
  message: string;
  fix: string;
  docs: string;
  component?: string;
  componentId?: string;
  event?: string;
  attribute?: string;
  route?: string;
  file?: string;
  options?: string[];
  optionsLabel?: string;
  didYouMean?: string;
  /** Message of the caught error. */
  cause?: string;
  stack?: string;
}

/** Builds the record for a report (adds title, level, fix, docs, stack and file). */
export function toErrorRecord(report: ErrorReport): ErrorRecord {
  const info: ErrorCodeInfo = ERROR_CODES[report.code];
  const record: ErrorRecord = {
    time: new Date().toISOString(),
    level: info.level,
    code: report.code,
    title: info.title,
    message: report.message,
    fix: report.fix ?? info.fix,
    docs: errorDocsUrl(report.code)
  };
  if (report.component !== undefined) record.component = report.component;
  if (report.componentId !== undefined) record.componentId = report.componentId;
  if (report.event !== undefined) record.event = report.event;
  if (report.attribute !== undefined) record.attribute = report.attribute;
  if (report.route !== undefined) record.route = report.route;
  if (report.options !== undefined) record.options = [...report.options];
  if (report.optionsLabel !== undefined) record.optionsLabel = report.optionsLabel;
  if (report.didYouMean !== undefined) record.didYouMean = report.didYouMean;
  if (report.error !== undefined) {
    const err = report.error instanceof Error ? report.error : undefined;
    record.cause = err ? err.message : String(report.error);
    if (err?.stack) record.stack = err.stack;
  }
  const file = report.file ?? (record.stack ? userFileFromStack(record.stack) : undefined);
  if (file !== undefined) record.file = file;
  return record;
}

/**
 * Multi-line, human- and agent-readable form for the server log:
 *
 *   [LTS0001] Counter has no event handler 'incremnt'; the event was ignored.
 *     Fix: Decorate the method with @Event(), ...
 *     Valid handlers on Counter: increment, decrement. Did you mean 'increment'?
 *     Docs: https://.../errors.md#lts0001
 */
export function formatErrorRecord(record: ErrorRecord): string {
  const lines = [`[${record.code}] ${record.message}`];
  if (record.cause !== undefined && !record.message.includes(record.cause)) {
    lines.push(`  Cause: ${record.cause}`);
  }
  if (record.file !== undefined) lines.push(`  File: ${record.file}`);
  lines.push(`  Fix: ${record.fix}`);
  const options = formatOptions(record);
  if (options) lines.push(`  ${options}`);
  lines.push(`  Docs: ${record.docs}`);
  return lines.join('\n');
}

/** "Valid handlers on X: a, b. Did you mean 'a'?" (or just the did-you-mean). */
export function formatOptions(
  record: Pick<ErrorRecord, 'options' | 'optionsLabel' | 'didYouMean'>
): string {
  const parts: string[] = [];
  if (record.options !== undefined) {
    const list = record.options.length > 0 ? record.options.join(', ') : '(none)';
    parts.push(`${record.optionsLabel ?? 'Valid options'}: ${list}.`);
  }
  if (record.didYouMean !== undefined) parts.push(`Did you mean '${record.didYouMean}'?`);
  return parts.join(' ');
}

/** An error thrown by LiveTS, with its code and the full record. */
export class LiveTSError extends Error {
  readonly code: ErrorCode;
  readonly record: ErrorRecord;

  constructor(report: Omit<ErrorReport, 'error'>) {
    const record = toErrorRecord(report);
    super(formatErrorRecord(record));
    this.name = 'LiveTSError';
    this.code = report.code;
    this.record = record;
  }
}

// ===== Reporters: server log, plus the JSONL file in dev =====

export interface ErrorReporter {
  /** Logs the report (console, and the JSONL file if configured); returns the record. */
  report(report: ErrorReport): ErrorRecord;
}

export interface ErrorReporterOptions {
  /** Append each record as one JSON line to this file (created with its directory). */
  jsonlPath?: string;
}

/** Default location of the development error log, relative to the working directory. */
export const DEFAULT_ERROR_LOG = '.livets/errors.jsonl';

/** Errors already logged by a reporter, so callers up the stack don't log them twice. */
const reportedErrors = new WeakSet<object>();

/** True if `error` (an object) was already logged by an ErrorReporter. */
export function isReported(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reportedErrors.has(error);
}

export function createErrorReporter(options: ErrorReporterOptions = {}): ErrorReporter {
  const jsonlPath = options.jsonlPath ? resolve(options.jsonlPath) : undefined;
  let dirReady = false;
  let fileFailed = false;
  return {
    report(report) {
      const record = toErrorRecord(report);
      if (typeof report.error === 'object' && report.error !== null) {
        reportedErrors.add(report.error);
      }
      const line = formatErrorRecord(record);
      const log = record.level === 'warn' ? console.warn : console.error;
      // The stack goes with the error object, so terminals show it as usual
      if (report.error !== undefined) log(line, report.error);
      else log(line);
      if (jsonlPath && !fileFailed) {
        try {
          if (!dirReady) {
            mkdirSync(dirname(jsonlPath), { recursive: true });
            dirReady = true;
          }
          appendFileSync(jsonlPath, JSON.stringify(record) + '\n');
        } catch (e) {
          fileFailed = true; // say it once, keep logging to the console
          console.warn(`LiveTS: cannot write the error log ${jsonlPath}:`, e);
        }
      }
      return record;
    }
  };
}

/** Console-only reporter, for code that runs without a server (and module load). */
export const defaultErrorReporter: ErrorReporter = createErrorReporter();

// ===== Did you mean =====

/** Levenshtein edit distance (insert, delete, substitute = 1). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * The candidate closest to `input`, if it is close enough to be a likely
 * typo: a case-insensitive match, or at most max(1, ⌊length/3⌋) edits away
 * (2 for "incremnet" → "increment"). Ties go to the earlier candidate.
 */
export function didYouMean(input: string, candidates: Iterable<string>): string | undefined {
  const lower = input.toLowerCase();
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    if (candidate === input) continue;
    const distance =
      candidate.toLowerCase() === lower ? 0 : editDistance(lower, candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  if (best === undefined) return undefined;
  const limit = Math.max(1, Math.floor(Math.max(input.length, best.length) / 3));
  return bestDistance <= limit ? best : undefined;
}

// ===== Source file from a stack =====

/** This package's own directory (src in tests, dist when installed). */
const OWN_DIR = __dirname;

/**
 * First stack frame in user code: skips node internals, node_modules and
 * LiveTS's own modules. Returns "path:line:column", or undefined.
 */
export function userFileFromStack(stack: string): string | undefined {
  for (const line of stack.split('\n').slice(1)) {
    const match = /\(?((?:file:\/\/)?[^\s()]+):(\d+):(\d+)\)?\s*$/.exec(line.trim());
    if (!match) continue;
    const file = match[1]!.replace(/^file:\/\//, '');
    if (file.startsWith('node:') || file.includes('/node_modules/')) continue;
    if (dirname(file) === OWN_DIR) continue;
    return `${file}:${match[2]}:${match[3]}`;
  }
  return undefined;
}
