#!/usr/bin/env node
// Benchmark server: a LiveTSServer + @hono/node-server in its own process.
// Started by the load generators with child_process.fork(); talks over IPC:
//   parent → {cmd:'stats'}  child → {type:'stats', rss, heapUsed, activeComponents, wsConnections, cpu}
//   parent → {cmd:'gc'}     child → {type:'gc'}            (needs --expose-gc)
//   parent → {cmd:'stop'}   child exits
// Config comes from env BENCH_SERVER = JSON {root, port, joinTimeoutMs?, limits?, metrics?}
// (see serverFeatures() in common.mjs).

import { loadLiveTS } from './common.mjs';
import { makeComponents } from './components.mjs';

const cfg = JSON.parse(process.env.BENCH_SERVER || '{}');
const L = loadLiveTS(cfg.root);
const { BenchCounter } = makeComponents(L.core);
const { Hono } = L.hono;
const { serve } = L.nodeServer;

// Keep framework debug logging out of the IPC channel but still pay its cost
// (stdout is 'ignore'd by the parent, i.e. /dev/null).
const app = new Hono();
const opts = { app, port: cfg.port, host: 'localhost' };
if (L.version === 'v2') {
  opts.wsPort = cfg.port + 1;
  if (cfg.joinTimeoutMs) opts.joinTimeoutMs = cfg.joinTimeoutMs;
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
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000
    });
  } else if (msg.cmd === 'resetCpu') {
    cpuStart = process.cpuUsage();
    process.send({ type: 'resetCpu' });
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
