#!/usr/bin/env node
// Benchmark server: a LiveTSServer + @hono/node-server in its own process.
// Started by the load generators with child_process.fork(); talks over IPC:
//   parent → {cmd:'stats'}  child → {type:'stats', rss, heapUsed, activeComponents, wsConnections, cpu}
//   parent → {cmd:'gc'}     child → {type:'gc'}            (needs --expose-gc)
//   parent → {cmd:'lagReset'} child → {type:'lagReset'}  (restart event-loop delay/ELU recording)
//   parent → {cmd:'lag'}    child → {type:'lag', p50Ms, p99Ms, maxMs, meanMs, elu}
//   parent → {cmd:'stop'}   child exits
//   parent → {cmd:'publish', mode, rate, burst, durationMs}  child → {type:'publish', count}
//            (v2 only: publishes chat messages to 'bench:room', see push.mjs)
// Config comes from env BENCH_SERVER = JSON {root, port, joinTimeoutMs?, renderBatchMs?, devtools?}.
// BENCH_RECORD=<dir> turns on session recording (traces written to <dir>).
// asyncDiffThreshold?: a number or "Infinity". Routes: `/` BenchCounter, `/list?rows=N` BenchList,
// `/page` BenchPage, `/chat` BenchChat (v2).
// limits?, metrics?: see serverFeatures() in common.mjs.

import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { loadLiveTS } from './common.mjs';
import { makeComponents } from './components.mjs';

const cfg = JSON.parse(process.env.BENCH_SERVER || '{}');
const L = loadLiveTS(cfg.root);
const { BenchCounter, BenchList, BenchPage, BenchChat } = makeComponents(L.core);
const { Hono } = L.hono;
const { serve } = L.nodeServer;

// Keep framework debug logging out of the IPC channel but still pay its cost
// (stdout is 'ignore'd by the parent, i.e. /dev/null).
const app = new Hono();
const opts = { app, port: cfg.port, host: 'localhost' };
if (L.version === 'v2') {
  opts.wsPort = cfg.port + 1;
  if (cfg.joinTimeoutMs) opts.joinTimeoutMs = cfg.joinTimeoutMs;
  // Ignored by checkouts that do not have the option
  if (cfg.renderBatchMs !== undefined) opts.renderBatchMs = cfg.renderBatchMs;
  // Older checkouts ignore this option
  opts.devtools = cfg.devtools ?? false;
  // Session recording (docs/design/session-replay.md) is on by default outside
  // production; benchmarks run without it unless BENCH_RECORD=<dir> is set,
  // which records every component's trace to <dir> to measure the overhead.
  opts.record = process.env.BENCH_RECORD ? { dir: process.env.BENCH_RECORD } : false;
  if (cfg.asyncDiffThreshold != null) opts.asyncDiffThreshold = Number(cfg.asyncDiffThreshold);
  // The load generators send thousands of events/s on one socket, far over the
  // default per-connection limit, so limits are either off or set out of reach.
  const huge = 1e9;
  opts.rateLimit =
    cfg.limits === 'on'
      ? {
          connection: { perSecond: huge, burst: huge, closeAfter: 0 },
          join: { max: huge, per: '1s' },
          upload: { max: huge, per: '1s' },
          event: { max: huge, per: '1s' }
        }
      : false;
  if (cfg.metrics === 'noop') opts.metrics = () => {};
  else if (cfg.metrics === 'prom' && L.core.prometheusMetrics) {
    opts.metrics = L.core.prometheusMetrics();
  }
}
const server = new L.core.LiveTSServer(opts);
server.registerComponent('/', BenchCounter, { title: 'bench' });
server.registerComponent('/list', BenchList, { title: 'bench list' });
server.registerComponent('/page', BenchPage, { title: 'bench page' });
if (L.version === 'v2') server.registerComponent('/chat', BenchChat, { title: 'chat' });

const lag = monitorEventLoopDelay({ resolution: 1 });
lag.enable();
let eluStart = performance.eventLoopUtilization();

const now = () => performance.timeOrigin + performance.now();

/**
 * Publishes chat messages for `durationMs`. mode 'steady': `rate` messages/s,
 * one per timer callback. mode 'burst': every second, `burst` messages, each
 * from its own setImmediate callback (like a broker adapter delivering one
 * message per I/O callback).
 */
async function publish({ mode = 'steady', rate = 100, burst = 100, durationMs = 5000 }) {
  let seq = 0;
  const send = () => server.broadcast('bench:room', { seq: ++seq, t: now() });
  const end = performance.now() + durationMs;
  if (mode === 'steady') {
    const interval = 1000 / rate;
    let next = performance.now();
    while (performance.now() < end) {
      next += interval;
      const wait = next - performance.now();
      await new Promise(r => setTimeout(r, Math.max(0, wait)));
      void send();
    }
  } else {
    while (performance.now() < end) {
      for (let i = 0; i < burst; i++) setImmediate(() => void send());
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  return seq;
}

const http = serve({ fetch: app.fetch, port: cfg.port, hostname: 'localhost' }, () => {
  process.send({ type: 'ready', version: L.version, pid: process.pid });
});

let cpuStart = process.cpuUsage();
process.on('message', async msg => {
  if (msg.cmd === 'stats') {
    const m = process.memoryUsage();
    const cpu = process.cpuUsage(cpuStart);
    process.send({
      type: 'stats',
      rss: m.rss,
      heapUsed: m.heapUsed,
      external: m.external,
      ...server.getStats(),
      devtools: typeof server.getDevtools === 'function' && server.getDevtools() !== undefined,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000
    });
  } else if (msg.cmd === 'lagReset') {
    lag.reset();
    eluStart = performance.eventLoopUtilization();
    process.send({ type: 'lagReset' });
  } else if (msg.cmd === 'lag') {
    const ms = ns => ns / 1e6;
    process.send({
      type: 'lag',
      p50Ms: ms(lag.percentile(50)),
      p99Ms: ms(lag.percentile(99)),
      maxMs: ms(lag.max),
      meanMs: ms(lag.mean),
      elu: performance.eventLoopUtilization(eluStart).utilization
    });
  } else if (msg.cmd === 'resetCpu') {
    cpuStart = process.cpuUsage();
    process.send({ type: 'resetCpu' });
  } else if (msg.cmd === 'publish') {
    const count = await publish(msg);
    process.send({ type: 'publish', count });
  } else if (msg.cmd === 'gc') {
    if (global.gc) {
      global.gc();
      global.gc();
    }
    process.send({ type: 'gc' });
  } else if (msg.cmd === 'stop') {
    // The original server's close() does not await broker shutdown; just exit.
    http.close();
    setTimeout(() => process.exit(0), 50).unref();
    try {
      await Promise.race([server.close(), new Promise(r => setTimeout(r, 1000))]);
    } catch {}
    process.exit(0);
  }
});
