import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import { UNKNOWN_EVENT, toMetricsHook, type MetricsEvent } from '../metrics';
import { prometheusMetrics, PrometheusMetrics } from '../metrics-prometheus';
import { openTelemetryMetrics } from '../metrics-otel';

class Gauge extends LiveView {
  mount() {
    this.setState({ n: 0 });
  }
  render() {
    return `<div><b>${this.state.n}</b></div>`;
  }
  @Event()
  inc() {
    this.setState({ n: this.state.n + 1 });
  }
  @Event()
  noop() {}
  @Event()
  boom() {
    throw new Error('handler failed (expected by test)');
  }
  @Event({ rateLimit: { max: 1, per: '1m' } })
  once() {}
}

const servers: LiveTSServer[] = [];
let nextPort = 49500 + Math.floor(Math.random() * 1500) * 2;
after(async () => {
  for (const s of servers) await s.close();
});

function makeServer(metrics: any) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, metrics });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Gauge);
  (server as any).send = () => {};
  (server as any).closeConnection = () => {};
  return { app, server };
}

async function render(app: Hono) {
  const html = await (await app.request('/')).text();
  return {
    id: /data-livets-id="([^"]+)"/.exec(html)![1]!,
    token: /data-livets-token="([^"]+)"/.exec(html)![1]!
  };
}

const quiet = async (fn: () => Promise<void>) => {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try {
    await fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
};

function byType<T extends MetricsEvent['type']>(events: MetricsEvent[], type: T) {
  return events.filter(e => e.type === type) as Extract<MetricsEvent, { type: T }>[];
}

test('no metrics option: no hook and no bookkeeping', async () => {
  const { app, server } = makeServer(undefined);
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'inc', {}, 1);
  assert.equal((server as any).metrics, undefined);
  assert.equal((server as any).queueDepths.size, 0);
  assert.equal((server as any).connectionOpenedAt.size, 0);
});

test('connection, join, event, render and queue metrics carry the right labels', async () => {
  const events: MetricsEvent[] = [];
  const { app, server } = makeServer((e: MetricsEvent) => events.push(e));
  const { id, token } = await render(app);
  const broker = (evt: object) => (server as any).handleBrokerEvent(JSON.stringify(evt));

  await broker({ type: 'Connected', connection_id: 'c1', remote_addr: '127.0.0.1' });
  assert.equal(await server.handleJoin('c1', id, token), true);
  await server.handleClientEvent('c1', id, 'inc', {}, 1);
  await server.handleHookEvent('c1', id, 'noop', {});
  await broker({ type: 'Closed', connection_id: 'c1' });

  assert.deepEqual(byType(events, 'connection_open'), [
    { type: 'connection_open', connectionId: 'c1', ip: '127.0.0.1' }
  ]);
  const [close] = byType(events, 'connection_close');
  assert.equal(close!.connectionId, 'c1');
  assert.ok(close!.durationMs >= 0);

  const joins = byType(events, 'join');
  assert.equal(joins.length, 1);
  assert.equal(joins[0]!.component, 'Gauge');
  assert.equal(joins[0]!.outcome, 'ok');

  const evts = byType(events, 'event');
  assert.deepEqual(
    evts.map(e => [e.component, e.event, e.source, e.outcome]),
    [
      ['Gauge', 'inc', 'dom', 'ok'],
      ['Gauge', 'noop', 'hook', 'ok']
    ]
  );
  const inc = evts[0]!;
  assert.ok(inc.patchBytes > 0, 'patch bytes of the frame sent');
  assert.equal(evts[1]!.patchBytes, 0, 'nothing changed');
  for (const k of ['durationMs', 'queueMs', 'handlerMs', 'renderMs', 'diffMs'] as const) {
    assert.ok(inc[k] >= 0 && Number.isFinite(inc[k]), k);
  }
  assert.ok(inc.durationMs >= inc.handlerMs + inc.renderMs + inc.diffMs - 0.001);
  assert.ok(Math.abs(inc.startTime - Date.now()) < 5000);

  // noop changes no state, so render skipping (#28) renders nothing for it
  const renders = byType(events, 'render');
  assert.deepEqual(
    renders.map(r => [r.component, r.trigger]),
    [
      ['Gauge', 'join'],
      ['Gauge', 'event']
    ]
  );
  assert.equal(renders[1]!.patchBytes, inc.patchBytes);

  const queue = byType(events, 'queue');
  assert.ok(queue.length >= 3);
  assert.ok(queue.every(q => q.component === 'Gauge' && q.depth >= 1));
});

test('queue depth counts tasks waiting behind a running one', async () => {
  const events: MetricsEvent[] = [];
  const { app, server } = makeServer((e: MetricsEvent) => events.push(e));
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  events.length = 0;
  await Promise.all([1, 2, 3].map(ref => server.handleClientEvent('c1', id, 'inc', {}, ref)));
  assert.deepEqual(
    byType(events, 'queue').map(q => q.depth),
    [1, 2, 3]
  );
  assert.equal((server as any).queueDepths.size, 0, 'drained');
});

test('errors, rejections and rate-limit hits are labelled with bounded values', async () => {
  const events: MetricsEvent[] = [];
  const { app, server } = makeServer((e: MetricsEvent) => events.push(e));
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  events.length = 0;
  await quiet(async () => {
    await server.handleClientEvent('c1', id, 'boom', {}, 1);
    await server.handleClientEvent('c1', id, 'attacker-chosen-name', {}, 2);
    await server.handleClientEvent('c2', id, 'inc', {}, 3); // not joined on c2
    await server.handleClientEvent('c1', id, 'once', {}, 4);
    await server.handleClientEvent('c1', id, 'once', {}, 5);
    await (server as any).handleClientFrame('c1', 'not json');
    await server.handleJoin('c1', id, 'forged');
  });

  assert.deepEqual(
    byType(events, 'event').map(e => [e.event, e.outcome]),
    [
      ['boom', 'error'],
      [UNKNOWN_EVENT, 'rejected'],
      ['inc', 'rejected'],
      ['once', 'ok'],
      ['once', 'rate_limited']
    ]
  );
  assert.deepEqual(
    byType(events, 'error').map(e => [e.code, e.component, e.event]),
    [
      ['handler_error', 'Gauge', 'boom'],
      ['unknown_handler', 'Gauge', undefined],
      ['not_joined', 'Gauge', undefined],
      ['invalid_frame', undefined, undefined],
      ['invalid_token', 'Gauge', undefined]
    ]
  );
  assert.deepEqual(byType(events, 'rate_limit'), [
    {
      type: 'rate_limit',
      scope: 'event',
      action: 'dropped',
      count: 1,
      component: 'Gauge',
      event: 'once'
    }
  ]);
  assert.deepEqual(
    byType(events, 'join').map(j => j.outcome),
    ['rejected']
  );
});

test('broker rate-limit reports become connection-scope metrics', async () => {
  const events: MetricsEvent[] = [];
  const { server } = makeServer((e: MetricsEvent) => events.push(e));
  const broker = (evt: object) => (server as any).handleBrokerEvent(JSON.stringify(evt));
  await broker({ type: 'RateLimited', connection_id: 'c1', dropped: 7, closed: false });
  await broker({ type: 'RateLimited', connection_id: 'c1', dropped: 3, closed: true });
  assert.deepEqual(
    byType(events, 'rate_limit').map(e => [e.scope, e.action, e.count]),
    [
      ['connection', 'dropped', 7],
      ['connection', 'dropped', 3],
      ['connection', 'closed', 1]
    ]
  );
});

test('upload metrics report status and bytes', async () => {
  const events: MetricsEvent[] = [];
  const { app, server } = makeServer((e: MetricsEvent) => events.push(e));
  const { id } = await render(app);
  const res = await server.handleUploadRequest(
    new Request(`http://x/livets/upload/${id}/f`, { method: 'POST', body: 'x' }),
    id,
    'f',
    '192.0.2.1'
  );
  assert.equal(res.status, 403);
  const [upload] = byType(events, 'upload');
  assert.equal(upload!.component, 'Gauge');
  assert.equal(upload!.status, 403);
  assert.equal(upload!.bytes, 0);
});

test('a throwing sink is isolated; several sinks all receive events', async () => {
  const got: string[] = [];
  const hook = toMetricsHook([
    () => {
      throw new Error('sink failed (expected by test)');
    },
    { onMetric: e => got.push(e.type) }
  ])!;
  await quiet(async () => {
    hook({ type: 'error', code: 'send_failed' });
    hook({ type: 'error', code: 'send_failed' });
  });
  assert.deepEqual(got, ['error', 'error']);
  assert.equal(toMetricsHook([]), undefined);
});

// ----- Prometheus -----

test('prometheusMetrics renders counters, gauges and histograms', async () => {
  const prom = prometheusMetrics();
  const { app, server } = makeServer(prom);
  app.get('/metrics', prom.handler);
  const { id, token } = await render(app);
  const broker = (evt: object) => (server as any).handleBrokerEvent(JSON.stringify(evt));
  await broker({ type: 'Connected', connection_id: 'c1', remote_addr: '127.0.0.1' });
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'inc', {}, 1);
  await server.handleClientEvent('c1', id, 'once', {}, 2);
  await server.handleClientEvent('c1', id, 'once', {}, 3);

  const res = await app.request('/metrics');
  assert.equal(res.headers.get('content-type'), PrometheusMetrics.CONTENT_TYPE);
  const text = await res.text();
  assert.match(text, /^# TYPE livets_events_total counter$/m);
  assert.match(text, /^livets_connections_opened_total 1$/m);
  assert.match(text, /^livets_connections_active 1$/m);
  assert.match(text, /^livets_joins_total\{component="Gauge",outcome="ok"\} 1$/m);
  assert.match(text, /^livets_events_total\{component="Gauge",event="inc",outcome="ok"\} 1$/m);
  assert.match(
    text,
    /^livets_events_total\{component="Gauge",event="once",outcome="rate_limited"\} 1$/m
  );
  assert.match(text, /^livets_rate_limit_total\{scope="event",action="dropped"\} 1$/m);
  assert.match(
    text,
    /^livets_event_duration_seconds_bucket\{component="Gauge",event="inc",le="\+Inf"\} 1$/m
  );
  assert.match(text, /^livets_event_duration_seconds_count\{component="Gauge",event="inc"\} 1$/m);
  assert.match(
    text,
    /^livets_patch_bytes_bucket\{component="Gauge",trigger="event",le="256"\} 1$/m
  );
  // Buckets are cumulative
  const buckets = [
    ...text.matchAll(
      /^livets_render_duration_seconds_bucket\{component="Gauge",trigger="event",le="[^"]+"\} (\d+)$/gm
    )
  ].map(m => Number(m[1]));
  assert.deepEqual(
    [...buckets].sort((a, b) => a - b),
    buckets
  );
  // once changes no state, so render skipping (#28) renders only inc
  assert.equal(buckets.at(-1), 1, 'inc only; once is a no-op and the limited call never renders');
});

test('prometheus label values are escaped', () => {
  const prom = prometheusMetrics({ prefix: 'x_' });
  prom.onMetric({ type: 'error', code: 'a"b\\c\nd' as any });
  assert.match(prom.render(), /^x_errors_total\{code="a\\"b\\\\c\\nd"\} 1$/m);
  prom.reset();
  assert.doesNotMatch(prom.render(), /x_errors_total\{/);
});

// ----- OpenTelemetry -----

test('openTelemetryMetrics records instruments and one span per event', async () => {
  const records: Array<[string, number, Record<string, unknown> | undefined]> = [];
  const instrument = (name: string) => ({
    add: (v: number, a?: Record<string, unknown>) => records.push([name, v, a]),
    record: (v: number, a?: Record<string, unknown>) => records.push([name, v, a])
  });
  const meter = {
    createCounter: instrument,
    createUpDownCounter: instrument,
    createHistogram: instrument
  };
  const spans: any[] = [];
  const tracer = {
    startSpan(name: string, options: any) {
      const span = {
        name,
        options,
        status: undefined as any,
        endTime: undefined as number | undefined,
        setStatus(s: any) {
          span.status = s;
        },
        end(t?: number) {
          span.endTime = t;
        }
      };
      spans.push(span);
      return span;
    }
  };
  const { app, server } = makeServer(openTelemetryMetrics({ meter, tracer }));
  const { id, token } = await render(app);
  await server.handleJoin('c1', id, token);
  await server.handleClientEvent('c1', id, 'inc', {}, 1);
  await quiet(() => server.handleClientEvent('c1', id, 'boom', {}, 2));

  const named = (n: string) => records.filter(r => r[0] === n);
  assert.deepEqual(
    named('livets.events').map(r => r[2]),
    [
      { component: 'Gauge', event: 'inc', outcome: 'ok' },
      { component: 'Gauge', event: 'boom', outcome: 'error' }
    ]
  );
  assert.deepEqual(named('livets.joins')[0]![2], { component: 'Gauge', outcome: 'ok' });
  assert.deepEqual(named('livets.errors')[0]![2], { code: 'handler_error' });
  assert.ok(named('livets.patch.size')[0]![1] > 0);

  assert.equal(spans.length, 2);
  assert.equal(spans[0].name, 'livets.event Gauge.inc');
  assert.equal(spans[0].options.attributes['livets.event'], 'inc');
  assert.equal(spans[0].status, undefined);
  assert.ok(spans[0].endTime >= spans[0].options.startTime);
  assert.equal(spans[1].status.code, 2, 'error status');

  // spans: false needs no tracer
  assert.doesNotThrow(() => openTelemetryMetrics({ meter, spans: false }));
});
