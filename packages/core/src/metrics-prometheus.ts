/**
 * Prometheus text-format metrics for LiveTS, with no dependencies.
 *
 *   const prom = prometheusMetrics();
 *   const server = new LiveTSServer({ app, metrics: prom });
 *   app.get('/metrics', prom.handler);
 */

import type { MetricsEvent } from './metrics';

const DEFAULT_TIME_BUCKETS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5
];
const DEFAULT_SIZE_BUCKETS = [64, 256, 1024, 4096, 16384, 65536, 262144, 1048576];
const DEPTH_BUCKETS = [1, 2, 5, 10, 20, 50, 100, 500];

export interface PrometheusMetricsOptions {
  /** Metric name prefix. Default `livets_`. */
  prefix?: string;
  /** Histogram buckets for durations, in seconds. */
  timeBuckets?: number[];
  /** Histogram buckets for patch sizes, in bytes. */
  sizeBuckets?: number[];
}

type Labels = Record<string, string>;

interface Histogram {
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

interface Family {
  type: 'counter' | 'gauge' | 'histogram';
  help: string;
  buckets?: number[];
  series: Map<string, { labels: Labels; value: number; hist?: Histogram }>;
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labelKey(labels: Labels): string {
  const keys = Object.keys(labels);
  if (keys.length === 0) return '';
  return keys.map(k => `${k}="${escapeLabel(labels[k]!)}"`).join(',');
}

function fmt(n: number): string {
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
}

export class PrometheusMetrics {
  /** Content type of the text exposition format. */
  static readonly CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

  private families = new Map<string, Family>();
  private readonly prefix: string;
  private readonly timeBuckets: number[];
  private readonly sizeBuckets: number[];

  constructor(options: PrometheusMetricsOptions = {}) {
    this.prefix = options.prefix ?? 'livets_';
    this.timeBuckets = [...(options.timeBuckets ?? DEFAULT_TIME_BUCKETS)].sort((a, b) => a - b);
    this.sizeBuckets = [...(options.sizeBuckets ?? DEFAULT_SIZE_BUCKETS)].sort((a, b) => a - b);
    this.define('connections_opened_total', 'counter', 'WebSocket connections opened.');
    this.define('connections_active', 'gauge', 'Open WebSocket connections.');
    this.define('joins_total', 'counter', 'Component joins by outcome.');
    this.define('join_duration_seconds', 'histogram', 'Time to handle a join.', this.timeBuckets);
    this.define('events_total', 'counter', 'Client events by outcome.');
    this.define(
      'event_duration_seconds',
      'histogram',
      'Client event arrival to done, incl. queue wait, handler, render and diff.',
      this.timeBuckets
    );
    this.define(
      'event_queue_seconds',
      'histogram',
      "Time a client event waited in its component's queue.",
      this.timeBuckets
    );
    this.define('render_duration_seconds', 'histogram', 'Time in render().', this.timeBuckets);
    this.define(
      'diff_duration_seconds',
      'histogram',
      'Time diffing two renders.',
      this.timeBuckets
    );
    this.define('patch_bytes', 'histogram', 'Size of patch frames sent.', this.sizeBuckets);
    this.define('errors_total', 'counter', 'Errors by code.');
    this.define('rate_limit_total', 'counter', 'Rate-limit hits by scope and action.');
    this.define(
      'queue_depth',
      'histogram',
      'Component queue depth when a task is added.',
      DEPTH_BUCKETS
    );
    this.define('uploads_total', 'counter', 'Upload requests by HTTP status.');
    this.define(
      'upload_duration_seconds',
      'histogram',
      'Upload request duration.',
      this.timeBuckets
    );
  }

  /** The metrics hook; pass this object (or this method) as `metrics`. */
  onMetric = (e: MetricsEvent): void => {
    switch (e.type) {
      case 'connection_open':
        this.inc('connections_opened_total', {});
        this.inc('connections_active', {});
        break;
      case 'connection_close':
        this.inc('connections_active', {}, -1);
        break;
      case 'join':
        this.inc('joins_total', { component: e.component, outcome: e.outcome });
        this.observe('join_duration_seconds', { component: e.component }, e.durationMs / 1000);
        break;
      case 'event': {
        const labels = { component: e.component, event: e.event };
        this.inc('events_total', { ...labels, outcome: e.outcome });
        this.observe('event_duration_seconds', labels, e.durationMs / 1000);
        this.observe('event_queue_seconds', { component: e.component }, e.queueMs / 1000);
        break;
      }
      case 'render': {
        const labels = { component: e.component, trigger: e.trigger };
        this.observe('render_duration_seconds', labels, e.renderMs / 1000);
        this.observe('diff_duration_seconds', labels, e.diffMs / 1000);
        if (e.patchBytes > 0) this.observe('patch_bytes', labels, e.patchBytes);
        break;
      }
      case 'error':
        this.inc('errors_total', { code: e.code });
        break;
      case 'rate_limit':
        this.inc('rate_limit_total', { scope: e.scope, action: e.action }, e.count);
        break;
      case 'queue':
        this.observe('queue_depth', { component: e.component }, e.depth);
        break;
      case 'upload':
        this.inc('uploads_total', { component: e.component, status: String(e.status) });
        this.observe('upload_duration_seconds', { component: e.component }, e.durationMs / 1000);
        break;
    }
  };

  /** Hono handler for a scrape endpoint: `app.get('/metrics', prom.handler)`. */
  handler = (): Response =>
    new Response(this.render(), {
      headers: { 'Content-Type': PrometheusMetrics.CONTENT_TYPE, 'Cache-Control': 'no-store' }
    });

  /** The current values in Prometheus text exposition format (0.0.4). */
  render(): string {
    const out: string[] = [];
    for (const [short, fam] of this.families) {
      const name = this.prefix + short;
      out.push(`# HELP ${name} ${fam.help}`, `# TYPE ${name} ${fam.type}`);
      for (const [key, s] of fam.series) {
        if (fam.type !== 'histogram') {
          out.push(`${name}${key ? `{${key}}` : ''} ${fmt(s.value)}`);
          continue;
        }
        const h = s.hist!;
        const sep = key ? ',' : '';
        let cumulative = 0;
        for (let i = 0; i < h.buckets.length; i++) {
          cumulative += h.counts[i]!;
          out.push(`${name}_bucket{${key}${sep}le="${fmt(h.buckets[i]!)}"} ${cumulative}`);
        }
        out.push(`${name}_bucket{${key}${sep}le="+Inf"} ${h.count}`);
        out.push(`${name}_sum${key ? `{${key}}` : ''} ${fmt(h.sum)}`);
        out.push(`${name}_count${key ? `{${key}}` : ''} ${h.count}`);
      }
    }
    return out.join('\n') + '\n';
  }

  /** Clears every series (e.g. between tests). */
  reset(): void {
    for (const fam of this.families.values()) fam.series.clear();
  }

  private define(name: string, type: Family['type'], help: string, buckets?: number[]): void {
    this.families.set(name, { type, help, buckets, series: new Map() });
  }

  private series(name: string, labels: Labels) {
    const fam = this.families.get(name)!;
    const key = labelKey(labels);
    let s = fam.series.get(key);
    if (!s) {
      s = { labels, value: 0 };
      if (fam.type === 'histogram') {
        const buckets = fam.buckets!;
        s.hist = { buckets, counts: new Array(buckets.length).fill(0), sum: 0, count: 0 };
      }
      fam.series.set(key, s);
    }
    return s;
  }

  private inc(name: string, labels: Labels, by = 1): void {
    this.series(name, labels).value += by;
  }

  private observe(name: string, labels: Labels, value: number): void {
    const h = this.series(name, labels).hist!;
    h.sum += value;
    h.count++;
    for (let i = 0; i < h.buckets.length; i++) {
      if (value <= h.buckets[i]!) {
        h.counts[i] = h.counts[i]! + 1;
        return;
      }
    }
  }
}

/** Creates a Prometheus collector; see PrometheusMetrics. */
export function prometheusMetrics(options?: PrometheusMetricsOptions): PrometheusMetrics {
  return new PrometheusMetrics(options);
}
