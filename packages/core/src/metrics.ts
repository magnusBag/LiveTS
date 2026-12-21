/**
 * Metrics hooks. Pass `metrics` to LiveTSServer to receive one MetricsEvent
 * per thing that happened. Without it the server does no timing or
 * bookkeeping for metrics at all.
 *
 * Labels are bounded: `component` is the component class name, `event` is
 * only ever a declared handler name (anything else is reported as
 * `UNKNOWN_EVENT`), and error codes are a fixed set.
 */

/** Label used for an event name that is not a declared handler. */
export const UNKNOWN_EVENT = '<unknown>';

export type JoinOutcome =
  | 'ok'
  | 'reconnect'
  | 'recovered'
  | 'rejected'
  | 'reload'
  | 'draining'
  | 'rate_limited';

export type EventOutcome = 'ok' | 'error' | 'rejected' | 'rate_limited';

export type RenderTrigger = 'event' | 'server' | 'join' | 'reconnect' | 'recover' | 'upload';

export type RateLimitScope = 'connection' | 'event' | 'join' | 'upload';

export type MetricsErrorCode =
  | 'handler_error'
  | 'render_error'
  | 'mount_error'
  | 'recovery_error'
  | 'upload_error'
  | 'invalid_frame'
  | 'invalid_token'
  | 'not_joined'
  | 'unknown_handler'
  | 'send_failed'
  | 'store_error';

export type MetricsEvent =
  | { type: 'connection_open'; connectionId: string; ip?: string }
  | { type: 'connection_close'; connectionId: string; durationMs: number }
  | { type: 'join'; component: string; outcome: JoinOutcome; durationMs: number }
  | {
      type: 'event';
      component: string;
      /** Declared handler name, or UNKNOWN_EVENT. */
      event: string;
      /** `hook` for `["h"]` frames from client hooks. */
      source: 'dom' | 'hook';
      outcome: EventOutcome;
      /** Wall-clock start (ms since epoch), for spans. */
      startTime: number;
      /** Arrival to done, including time waiting in the component's queue. */
      durationMs: number;
      queueMs: number;
      handlerMs: number;
      renderMs: number;
      diffMs: number;
      /** Bytes of the patch frame sent (0 when nothing changed). */
      patchBytes: number;
    }
  | {
      type: 'render';
      component: string;
      trigger: RenderTrigger;
      renderMs: number;
      diffMs: number;
      patchBytes: number;
    }
  | {
      type: 'error';
      code: MetricsErrorCode;
      component?: string;
      event?: string;
      error?: unknown;
    }
  | {
      type: 'rate_limit';
      scope: RateLimitScope;
      /** `dropped`: frames/calls refused; `closed`: the connection was closed for flooding. */
      action: 'dropped' | 'closed';
      count: number;
      component?: string;
      event?: string;
    }
  | {
      type: 'queue';
      component: string;
      /** Tasks in the component's queue right after one was added (incl. the running one). */
      depth: number;
    }
  | {
      type: 'upload';
      component: string;
      status: number;
      durationMs: number;
      bytes: number;
    };

export type MetricsEventType = MetricsEvent['type'];

/** A function, or an object with `onMetric` (what the adapters return). */
export type MetricsSink = ((event: MetricsEvent) => void) | { onMetric(event: MetricsEvent): void };

/**
 * Combines sinks into one function. A sink that throws is logged (once per
 * sink) and never breaks request handling. Returns undefined for no sinks.
 */
export function toMetricsHook(
  sinks: MetricsSink | MetricsSink[] | undefined
): ((event: MetricsEvent) => void) | undefined {
  if (!sinks) return undefined;
  const list = (Array.isArray(sinks) ? sinks : [sinks]).filter(Boolean);
  if (list.length === 0) return undefined;
  const fns = list.map(s => {
    if (typeof s === 'function') return s;
    if (s && typeof s.onMetric === 'function') return s.onMetric.bind(s);
    throw new Error('metrics: expected a function or an object with onMetric(event)');
  });
  const warned = new Set<number>();
  const call = (i: number, event: MetricsEvent) => {
    try {
      fns[i]!(event);
    } catch (e) {
      if (!warned.has(i)) {
        warned.add(i);
        console.error('LiveTS metrics sink threw (further errors from it are not logged):', e);
      }
    }
  };
  if (fns.length === 1) return event => call(0, event);
  return event => {
    for (let i = 0; i < fns.length; i++) call(i, event);
  };
}
