/**
 * OpenTelemetry adapter: metrics, and a span per client event.
 *
 *   import { openTelemetryMetrics } from '@magnusbag/livets-core';
 *   new LiveTSServer({ app, metrics: openTelemetryMetrics() });
 *
 * `@opentelemetry/api` is an optional peer dependency: it is loaded only when
 * this function is called without an explicit `meter` and `tracer`. The types
 * below are the small structural subset of the API that LiveTS uses, so
 * passing a real Meter / Tracer type-checks without importing OpenTelemetry.
 */

import type { MetricsEvent } from './metrics';

type Attributes = Record<string, string | number | boolean>;

export interface OtelCounter {
  add(value: number, attributes?: Attributes): void;
}
export interface OtelHistogram {
  record(value: number, attributes?: Attributes): void;
}
export interface OtelMeter {
  createCounter(name: string, options?: { description?: string; unit?: string }): OtelCounter;
  createUpDownCounter(name: string, options?: { description?: string; unit?: string }): OtelCounter;
  createHistogram(name: string, options?: { description?: string; unit?: string }): OtelHistogram;
}
export interface OtelSpan {
  setStatus(status: { code: number; message?: string }): unknown;
  recordException?(exception: unknown): unknown;
  end(endTime?: number): void;
}
export interface OtelTracer {
  startSpan(
    name: string,
    options?: { startTime?: number; attributes?: Attributes; kind?: number }
  ): OtelSpan;
}

export interface OpenTelemetryMetricsOptions {
  /** Default: `metrics.getMeter('livets')` from `@opentelemetry/api`. */
  meter?: OtelMeter;
  /** Default: `trace.getTracer('livets')` from `@opentelemetry/api`. */
  tracer?: OtelTracer;
  /** Emit a span per client event. Default true. */
  spans?: boolean;
}

/** SpanStatusCode.ERROR / SpanKind.SERVER in @opentelemetry/api. */
const STATUS_ERROR = 2;
const KIND_SERVER = 1;

function loadApi(): any {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@opentelemetry/api');
  } catch {
    throw new Error(
      'openTelemetryMetrics: install @opentelemetry/api, or pass { meter, tracer } explicitly'
    );
  }
}

export interface OpenTelemetryMetrics {
  onMetric(event: MetricsEvent): void;
}

/** Records LiveTS metrics through OpenTelemetry instruments, plus spans per event. */
export function openTelemetryMetrics(
  options: OpenTelemetryMetricsOptions = {}
): OpenTelemetryMetrics {
  const wantSpans = options.spans !== false;
  let { meter, tracer } = options;
  if (!meter || (wantSpans && !tracer)) {
    const api = loadApi();
    meter ??= api.metrics.getMeter('livets') as OtelMeter;
    if (wantSpans) tracer ??= api.trace.getTracer('livets') as OtelTracer;
  }
  const m = meter;
  const ms = { unit: 'ms' };

  const connectionsOpened = m.createCounter('livets.connections.opened', {
    description: 'WebSocket connections opened'
  });
  const connectionsActive = m.createUpDownCounter('livets.connections.active', {
    description: 'Open WebSocket connections'
  });
  const joins = m.createCounter('livets.joins', { description: 'Component joins by outcome' });
  const joinDuration = m.createHistogram('livets.join.duration', {
    ...ms,
    description: 'Time to handle a join'
  });
  const events = m.createCounter('livets.events', { description: 'Client events by outcome' });
  const eventDuration = m.createHistogram('livets.event.duration', {
    ...ms,
    description: 'Client event arrival to done'
  });
  const eventQueue = m.createHistogram('livets.event.queue_time', {
    ...ms,
    description: "Time a client event waited in its component's queue"
  });
  const renderDuration = m.createHistogram('livets.render.duration', {
    ...ms,
    description: 'Time in render()'
  });
  const diffDuration = m.createHistogram('livets.diff.duration', {
    ...ms,
    description: 'Time diffing two renders'
  });
  const patchSize = m.createHistogram('livets.patch.size', {
    unit: 'By',
    description: 'Size of patch frames sent'
  });
  const errors = m.createCounter('livets.errors', { description: 'Errors by code' });
  const rateLimit = m.createCounter('livets.rate_limit.hits', {
    description: 'Rate-limit hits by scope and action'
  });
  const queueDepth = m.createHistogram('livets.queue.depth', {
    description: 'Component queue depth when a task is added'
  });
  const uploads = m.createCounter('livets.uploads', { description: 'Upload requests by status' });
  const uploadDuration = m.createHistogram('livets.upload.duration', {
    ...ms,
    description: 'Upload request duration'
  });

  return {
    onMetric(e: MetricsEvent): void {
      switch (e.type) {
        case 'connection_open':
          connectionsOpened.add(1);
          connectionsActive.add(1);
          break;
        case 'connection_close':
          connectionsActive.add(-1);
          break;
        case 'join':
          joins.add(1, { component: e.component, outcome: e.outcome });
          joinDuration.record(e.durationMs, { component: e.component });
          break;
        case 'event': {
          const attrs = { component: e.component, event: e.event };
          events.add(1, { ...attrs, outcome: e.outcome });
          eventDuration.record(e.durationMs, attrs);
          eventQueue.record(e.queueMs, { component: e.component });
          if (tracer) {
            const span = tracer.startSpan(`livets.event ${e.component}.${e.event}`, {
              startTime: e.startTime,
              kind: KIND_SERVER,
              attributes: {
                'livets.component': e.component,
                'livets.event': e.event,
                'livets.event.source': e.source,
                'livets.outcome': e.outcome,
                'livets.queue_ms': e.queueMs,
                'livets.handler_ms': e.handlerMs,
                'livets.render_ms': e.renderMs,
                'livets.diff_ms': e.diffMs,
                'livets.patch_bytes': e.patchBytes
              }
            });
            if (e.outcome === 'error')
              span.setStatus({ code: STATUS_ERROR, message: 'handler error' });
            span.end(e.startTime + e.durationMs);
          }
          break;
        }
        case 'render': {
          const attrs = { component: e.component, trigger: e.trigger };
          renderDuration.record(e.renderMs, attrs);
          diffDuration.record(e.diffMs, attrs);
          if (e.patchBytes > 0) patchSize.record(e.patchBytes, attrs);
          break;
        }
        case 'error':
          errors.add(1, { code: e.code });
          break;
        case 'rate_limit':
          rateLimit.add(e.count, { scope: e.scope, action: e.action });
          break;
        case 'queue':
          queueDepth.record(e.depth, { component: e.component });
          break;
        case 'upload':
          uploads.add(1, { component: e.component, status: e.status });
          uploadDuration.record(e.durationMs, { component: e.component });
          break;
      }
    }
  };
}
